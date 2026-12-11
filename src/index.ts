import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/**
 * dsh-auto-flip host plugin — embeds the `task-board-sync` behaviour rule for
 * DeepSeek Harness so each dialog session's real conversation activity is
 * reflected on the `@linxin666/dsh-client-ui-task-board` board.
 *
 * Four linked behaviours, mapping one-to-one onto the rule sections:
 *
 *  §2 AUTO-FLIP: when a message arrives in a card's execution session AND the
 *    card is settled (backlog / done), move the card back to running. "The
 *    dialog kept working a settled card" shows as "card is running again".
 *    Never moves a card that is already running / failed (the board refuses,
 *    and we never fabricate a move).
 *
 *  §4 SESSION-BIND: a `task_board_bind` tool lets the agent say "the card I'm
 *    about to work lives in THIS dialog session". The binding is persisted in
 *    the card's own `integration['auto-flip']` slot. The auto-flip matcher
 *    then treats that session as the card's session, so the card tracks the
 *    same dialog even when the card was never `task_board_run` from it.
 *
 *  §1 AUTO-PROVISION (watchdog, opt-in): when a *dialog* session that owns no
 *    card inserts a substantive task message, the watchdog dedups against the
 *    existing board, creates a card in `todo`, and immediately binds it to the
 *    dialog (§4). It NEVER calls task_board_run (creating ≠ executing, per the
 *    rule's "禁止自动 task_board_run"). Because minting a board card is a
 *    visible, persisted action, this is an opt-in `Config` (`autoProvision`),
 *    default OFF, so a default install never spams the board for chit-chat.
 *
 *  §3 HONEST BUDGET: every create / move / bind is wrapped so a refusal is
 *    caught and surfaced as a log (the board isolates extension callbacks);
 *    the plugin never returns `ok` for a change that did not happen and never
 *    claims an execution record it did not write (real execution records come
 *    from the runner).
 *
 * WHY a TaskBoardExtension instead of calling ctx.taskBoard directly:
 * the board owns the status gates (running lock, permission confirmation,
 * acceptance contract) and delivers the live host face to registered
 * extensions via start(host). Registering as an extension keeps this plugin
 * driving those same gates and degrades to a no-op when the board is absent
 * (`ctx.inject` leaves the fiber inert instead of crashing the boot).
 *
 * The host elaborates the cordis Events map with agent/session lifecycle
 * events that live outside @deepseek-ai/cordis (they come from
 * dsh-agent-loop). Declare the ones this plugin subscribes to so the strict
 * `ctx.on<K extends keyof Events>` overload typechecks against the host's
 * actual dispatch contract. `agent` is the session-bound Agent (`{ id,
 * inbox }`); `message` is the inserted `UserMessage`.
 */
declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent/inbox/inserted'(payload: {
      agent?: { id?: string }
      message?: { content?: readonly unknown[] }
    }): void
  }
}

/** The board extension registry keyed under this service name; kept as a
 * module constant so it cannot drift from the board's own core/extension. */
export const TASK_BOARD_SERVICE_NAME = 'taskBoard'

/* ------------------------------- config ----------------------------------- */

const DEFAULT_DEBOUNCE_MS = 5000
const DEFAULT_INITIATOR = 'auto-flip:session-resumed'
const DEFAULT_EXTENSION_ID = 'auto-flip'
const DEFAULT_PROVISION_INITIATOR = 'auto-flip:watchdog'
const DEFAULT_MIN_TASK_TEXT = 12

const configSchema = z.object({
  /**
   * Master switch for this plugin's board-sync behaviours.
   */
  enabled: z.boolean().default(true).volatile(),
  /**
   * Milliseconds to wait before flipping the same session again, to debounce
   * chat-streams that emit per-byte.
   */
  debounceMs: z.number().min(0).max(60_000).default(DEFAULT_DEBOUNCE_MS),
  /** InitiatedBy marker recorded on a session-resume flip. */
  initiator: z.string().default(DEFAULT_INITIATOR),
  /**
   * §1 watchdog: setting ON makes the plugin auto-create a card (in `todo`)
   * for a dialog session that owns no card and inserts a task-like message,
   * then binds that card to the dialog. No card is ever auto-run. Default OFF
   * so chit-chat never mints visible board cards without an explicit choice.
   */
  autoProvision: z.boolean().default(false),
  /** InitiatedBy marker recorded on a watchdog-created card. */
  provisionInitiator: z.string().default(DEFAULT_PROVISION_INITIATOR),
  /**
   * Minimum non-whitespace length of a message's user text for the watchdog to
   * consider it a candidate task (guards against chit-chat / one-liners).
   */
  minTaskText: z.number().min(2).max(2000).default(DEFAULT_MIN_TASK_TEXT),
})

/**
 * Plugin config, validated by the same-named schemastery schema. Declaring a
 * compliant `Config` is what lets the Cordis loader inject user-set values
 * instead of crashing on a plain object (see resolveConfig's
 * `~standard.validate`). Any field is optional to the caller; the schema
 * defaults make the defaults explicit.
 */
/** Plugin config, validated by the same-named schemastery schema. Declaring a
 * compliant `Config` is what lets the Cordis loader inject user-set values
 * instead of crashing on a plain object (see resolveConfig's
 * `~standard.validate`). Any field is optional to the caller; the schema
 * defaults make the defaults explicit.
 *
 * Deliberately kept on the narrow safe side: a deployment that never provides
 * config keeps the always-on auto-flip + bind behaviours and simply leaves the
 * §1 auto-provision watchdog off.
 */
export const Config = configSchema

/** Effective resolved options. Undefined fields fall back to these defaults. */
interface Options {
  enabled: boolean
  debounceMs: number
  initiator: string
  extensionId: string
  autoProvision: boolean
  provisionInitiator: string
  minTaskText: number
}

/* ------------------------- task-board host shapes ------------------------- */

/** Minimal slice of a task-board card used by this plugin. */
interface BoardTask {
  id: string
  status: 'backlog' | 'todo' | 'running' | 'done' | 'failed'
  title: string
  executions: Array<{ sessionId?: string }>
  integrations?: Record<string, unknown>
}

/** A card draft accepted by `host.tasks.create` (title/description/prompt). */
interface BoardTaskDraft {
  title: string
  description: string
  prompt: string
  status?: 'backlog' | 'todo' | 'running' | 'done' | 'failed'
}

/** The live host face delivered to registered extensions on start(host). */
interface BoardExtensionHost {
  tasks: {
    list(): BoardTask[]
    get(id: string): BoardTask | undefined
    create(draft: BoardTaskDraft, options?: { payload?: unknown }): BoardTask
    setStatus(id: string, status: string, initiator?: string): void
  }
  integration: {
    write(taskId: string, payload: unknown): void
  }
  registerTool?(tool: unknown): (() => void) | undefined
  publish?(summary: string): void
}

/** Shape of an extension registration accepted by the board. */
interface BoardExtensionRegistration {
  id: string
  apiVersion: number
  start(host: BoardExtensionHost): void
  stop(): void
}

/* ----------------------------- run-time state ----------------------------- */

/**
 * Effective options resolved from the loader-injected `config` (schema
 * defaults already applied by the loader) against the private defaults here.
 * The loader drives validation via the exported `Config` schema; this module
 * only reads fields through `readConfigField`.
 */
let DEFAULTS: Options = {
  enabled: true,
  debounceMs: DEFAULT_DEBOUNCE_MS,
  initiator: DEFAULT_INITIATOR,
  extensionId: DEFAULT_EXTENSION_ID,
  autoProvision: false,
  provisionInitiator: DEFAULT_PROVISION_INITIATOR,
  minTaskText: DEFAULT_MIN_TASK_TEXT,
}

/** Recent per-session flip time, to debounce chat-streams that emit per-byte. */
const lastFlipMap = new Map<string, number>()

/**
 * Sessions the watchdog has already auto-provisioned a card for, so a long
 * conversation never mints a second card for the same thread.
 */
const provisionedSessions = new Set<string>()

/* ------------------------------- matcher --------------------------------- */

/** Guard against missing optional integration data. */
function boundDialogSession(
  task: BoardTask,
  extensionId: string,
): string | undefined {
  const data = task.integrations?.[extensionId]
  const dialog =
    typeof data !== 'object' || data === null ? undefined : (data as Record<string, unknown>).dialogSession
  return typeof dialog === 'string' && dialog.length > 0 ? dialog : undefined
}

/** Does this session own any card on the board (by run history or binding)? */
function sessionOwnsAnyTask(
  host: BoardExtensionHost,
  sessionId: string,
  extensionId: string,
): boolean {
  const tasks = host.tasks.list()
  for (const task of tasks) {
    if (task.executions.some((execution) => execution.sessionId === sessionId)) return true
    if (boundDialogSession(task, extensionId) === sessionId) return true
  }
  return false
}

/**
 * Find a settled card (backlog / done) owned by `sessionId`. A card is owned
 * when either one of its runs executed in that session, OR the card was bound
 * to that dialog session via `task_board_bind`.
 */
function matchSettledCard(
  host: BoardExtensionHost,
  sessionId: string,
  extensionId: string,
): BoardTask | undefined {
  const tasks = host.tasks.list()
  for (const task of tasks) {
    // Only cards that are currently settled (not already running / failed).
    if (task.status !== 'backlog' && task.status !== 'done') continue
    if (task.executions.some((execution) => execution.sessionId === sessionId)) return task
    const bound = boundDialogSession(task, extensionId)
    if (bound === sessionId) return task
  }
  return undefined
}

/**
 * §1 dedup: does a card that already covers the incoming task already exist?
 * Compares normalized titles (lowercased, whitespace collapsed). The watchdog
 * uses this before minting a card so we never stack duplicate cards for the
 * same request on the board.
 */
function existingCardTitles(host: BoardExtensionHost): ReadonlySet<string> {
  const seen = new Set<string>()
  for (const task of host.tasks.list()) {
    const key = task.title.trim().toLowerCase().replace(/\s+/g, ' ')
    if (key.length > 0) seen.add(key)
  }
  return seen
}

function normalizeKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ')
}

/* ------------------------------ text helpers ------------------------------ */

/** The message's user-visible text: `text` blocks plus referenced file names. */
function messageText(payload: {
  agent?: { id?: string }
  message?: { content?: readonly unknown[] }
}): string {
  const blocks = payload.message?.content
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const raw of blocks) {
    const block = raw as { type?: string; text?: string; attachment?: { name?: string } }
    if (block?.type === 'text' && typeof block.text === 'string') {
      const t = block.text
      if (t.length > 0) parts.push(t)
    } else if (block?.type === 'file' && typeof block.attachment?.name === 'string') {
      parts.push(block.attachment.name)
    }
  }
  return parts.join(' ')
}

/** §1 heuristic: is this message plausibly the *start* of a concrete task? */
function isTaskStart(
  messageTextValue: string,
  options: Options,
): boolean {
  const body = messageTextValue.trim()
  if (body.length < options.minTaskText) return false
  // Drop pure question / chit-chat lines that lack a work verb. A lookup of
  // common "just asking / passive" openings is deliberately small and cheap.
  const trimmedStart = body.slice(0, 18).toLowerCase()
  for (const opener of [
    'hi', 'hello', 'hey', 'thanks', 'thank you for', 'can you explain',
    'what is', 'what are', 'why is', 'how does', 'tell me about', 'just asking',
  ]) {
    if (trimmedStart.startsWith(opener)) return false
  }
  return true
}

/**
 * Turn the actual user message into an honest, self-contained card title:
 * first non-whitespace line, truncated, never a fabricated summary.
 */
function titleFromMessage(messageTextValue: string): string {
  const firstLine = messageTextValue.split(/\n/)[0]?.trim() ?? ''
  const clean = firstLine.length > 0 ? firstLine : messageTextValue.trim()
  return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean
}

/* -------------------------------- handler -------------------------------- */

/**
 * §2 Handle one inserted user message: if it belongs to a settled card's
 * session (by run history or binding), move that card back to running.
 */
function handleInboxInserted(
  ctx: Context,
  host: BoardExtensionHost,
  payload: { agent?: { id?: string } },
  options: Options,
): void {
  if (!options.enabled) return
  const sessionId = payload.agent?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return

  const task = matchSettledCard(host, sessionId, options.extensionId)
  if (task === undefined) return

  const now = Date.now()
  const prev = lastFlipMap.get(sessionId)
  if (prev !== undefined && now - prev < options.debounceMs) return
  lastFlipMap.set(sessionId, now)

  try {
    // The board rejects "running task cannot be moved" for an already-running
    // card; a stale race is not an error here, so swallow it as a log line.
    host.tasks.setStatus(task.id, 'running', options.initiator)
    ctx.logger.info(
      `[dsh-auto-flip] flipped task ${task.id} -> running on resumed session ${sessionId}`,
    )
  } catch (error) {
    // The board isolates extension callbacks; still catch so one refusal can
    // never unregister a subscription or abort a teardown path.
    ctx.logger.warn(`[dsh-auto-flip] could not flip task ${task.id}: ${String(error)}`)
  }
}

/**
 * §1 watchdog: if this session owns no card on the board and the incoming
 * message looks like the start of a concrete task, dedup and create a card in
 * `todo`, then bind it to the dialog (§4). Never auto-runs.
 */
function provisionCardIfNeeded(
  ctx: Context,
  host: BoardExtensionHost,
  payload: { agent?: { id?: string }; message?: { content?: readonly unknown[] } },
  options: Options,
): void {
  if (!options.autoProvision || !options.enabled) return
  const sessionId = payload.agent?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  if (provisionedSessions.has(sessionId)) return

  // A session that already owns a card (run or bind) is already tracked.
  if (sessionOwnsAnyTask(host, sessionId, options.extensionId)) {
    provisionedSessions.add(sessionId)
    return
  }

  const text = messageText(payload).trim()
  if (!isTaskStart(text, options)) return

  // Dedup against existing cards so we never stack a duplicate for the same
  // request on the board.
  const existing = existingCardTitles(host)
  const title = titleFromMessage(text)
  const normTitle = normalizeKey(title)
  if (existing.has(normTitle)) {
    provisionedSessions.add(sessionId)
    ctx.logger.info(
      `[dsh-auto-flip] skip auto-provision: a card with an equivalent title already exists ("${title}")`,
    )
    return
  }

  const description =
    `Auto-created by the task-board-sync watchdog from dialog activity ` +
    `(session ${sessionId}). Source: "${title}".`
  // The prompt is the whole task message, self-contained, so a future run of
  // this card stands on its own.
  const prompt = text.length > 4000 ? `${text.slice(0, 3997)}…` : text

  try {
    const task = host.tasks.create(
      { title, description, prompt, status: 'todo' },
      // Persist provenance under this extension's integration slot: who made
      // the card, from which session and message, and that it must not be run
      // automatically.
      {
        payload: {
          createdBy: 'auto-flip:watchdog',
          dialogSession: sessionId,
          messageText: title,
          autoRun: false,
        },
      },
    )
    // §4 — bind immediately so the dialog keeps tracking the new card.
    host.integration.write(task.id, {
      dialogSession: sessionId,
      boundAt: Date.now(),
      provisionedBy: options.provisionInitiator,
    })
    provisionedSessions.add(sessionId)
    ctx.logger.info(
      `[dsh-auto-flip] auto-provisioned task ${task.id} (todo) for session ${sessionId}; ` +
        `bound + never auto-run`,
    )
    if (typeof host.publish === 'function') {
      host.publish(`Auto-provisioned board card "${task.title}" (#${task.id}) for dialog ${sessionId}.`)
    }
  } catch (error) {
    // §3 — honest: the card was not created; do not record it as provisioned.
    ctx.logger.warn(
      `[dsh-auto-flip] could not auto-provision card for session ${sessionId}: ${String(error)}`,
    )
  }
}

/* --------------------------------- tools --------------------------------- */

/**
 * Build the `task_board_bind` tool the agent calls to bind a card to its
 * current dialog session. Uses `exec.agent` (the session-bound agent) so the
 * binding is captured from the calling session without the agent having to
 * pass its own session id.
 */
function buildBindTool(
  ctx: Context,
  host: BoardExtensionHost,
  extensionId: string,
): unknown {
  return {
    name: 'task_board_bind',
    description:
      'Bind a task-board card to THIS dialog session, so the card is flipped ' +
      'back to running automatically whenever this dialog keeps working it ' +
      'after the card settled (done / backlog). Call this right after ' +
      'task_board_create for a card you intend to work directly in this ' +
      'conversation instead of via task_board_run. The binding is persisted ' +
      'in the card. Does not open a new execution session.',
    parameters: {
      taskId: {
        type: 'string',
        required: true,
        description: 'The task id to bind to the current dialog session.',
      },
    },
    output: {
      // Standard JSON Schema: dsh-tools `register()` calls
      // assertSupportedJsonSchema(output.schema), and `type:'json'` is not in
      // the allowed enum (object/array/string/number/integer/boolean/null).
      // task-board's own tools pass through `defineTool()` which normalizes the
      // schema; this extension declares a raw tool object, so the schema must
      // already be spec-compliant or registration throws UNSUPPORTED_SCHEMA.
      schema: { type: 'object' },
      render: (value: unknown) => JSON.stringify(value),
    },
    async execute(args: { taskId: string }, exec: { agent?: { id?: string } }) {
      const sessionId = exec?.agent?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('task_board_bind: cannot determine the current session')
      }
      const taskId = args.taskId
      const task = host.tasks.get(taskId)
      if (task === undefined) {
        throw new Error(`task_board_bind: task not found: ${taskId}`)
      }
      const existing = boundDialogSession(task, extensionId)
      if (existing === sessionId) {
        return { ok: true, taskId, sessionId, alreadyBound: true }
      }
      // Persist the binding in the card's integration slot for this extension.
      host.integration.write(taskId, { dialogSession: sessionId, boundAt: Date.now() })
      // Reflect the dialog activity immediately: a settled bound card becomes
      // running the moment it is bound.
      if (task.status === 'backlog' || task.status === 'done') {
        try {
          host.tasks.setStatus(taskId, 'running', DEFAULTS.initiator)
          ctx.logger.info(
            `[dsh-auto-flip] bound task ${taskId} to session ${sessionId}; flipped -> running`,
          )
        } catch (error) {
          ctx.logger.warn(`[dsh-auto-flip] could not flip bound task ${taskId}: ${String(error)}`)
        }
      } else {
        ctx.logger.info(
          `[dsh-auto-flip] bound task ${taskId} to session ${sessionId} (status ${task.status} untouched)`,
        )
      }
      return { ok: true, taskId, sessionId, alreadyBound: false }
    },
  }
}

/* --------------------------------- entry --------------------------------- */

/** A schemastery `.volatile()` field unwraps to a `{ get(): T }` box. */
type Volatile<T> = { get(): T }

/**
 * Resolve a possibly-undefined (or volatile-wrapped) resolved config field
 * against a default, mirroring the board's own `readConfigField`.
 */
function resolveField<T>(value: T | Volatile<T> | undefined, fallback: T): T {
  if (value === undefined) return fallback
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as Volatile<T>).get()
  }
  return value as T
}

/**
 * Cordis plugin entry. Mounts the event subscription and registers the board
 * extension once the taskBoard service becomes available. `config` is the
 * loader-resolved config (its defaults have already been applied by the
 * `Config` schema); underscore-prefixed so TS's unused-arg check is satisfied
 * when the deployment passes no config.
 */
export function apply(
  ctx: Context,
  config: Partial<Options> = {},
): void {
  DEFAULTS = {
    enabled: resolveField(config.enabled, true),
    debounceMs: resolveField(config.debounceMs, DEFAULT_DEBOUNCE_MS),
    initiator: resolveField(config.initiator, DEFAULT_INITIATOR),
    extensionId: DEFAULT_EXTENSION_ID,
    autoProvision: resolveField(config.autoProvision, false),
    provisionInitiator: resolveField(config.provisionInitiator, DEFAULT_PROVISION_INITIATOR),
    minTaskText: resolveField(config.minTaskText, DEFAULT_MIN_TASK_TEXT),
  }

  // Always register the agent listener: when the board is absent the handler
  // simply never finds a task and stays silent (graceful degradation).
  let hostRef: BoardExtensionHost | undefined = undefined
  ctx.on('agent/inbox/inserted', (payload: {
    agent?: { id?: string }
    message?: { content?: readonly unknown[] }
  }) => {
    if (hostRef === undefined) return
    try {
      handleInboxInserted(ctx, hostRef, payload, DEFAULTS)
    } catch (error) {
      // Context isolation per the board contract: a failing callback is logged
      // and never allowed to interrupt the event loop or the boot sequence.
      ctx.logger.warn(`[dsh-auto-flip] inbox handler failed: ${String(error)}`)
    }
  })
  // §1 watchdog runs on the same event stream, but is independent so a failure
  // in provisioning never breaks the always-on flip.
  ctx.on('agent/inbox/inserted', (payload: {
    agent?: { id?: string }
    message?: { content?: readonly unknown[] }
  }) => {
    if (hostRef === undefined) return
    try {
      provisionCardIfNeeded(ctx, hostRef, payload, DEFAULTS)
    } catch (error) {
      ctx.logger.warn(`[dsh-auto-flip] watchdog handler failed: ${String(error)}`)
    }
  })
  let disposeBindTool: (() => void) | undefined = undefined

  // Register the extension when the board is ready; a deployment without the
  // board leaves this fiber inert, so the plugin still boot mounts safely.
  ctx.inject([TASK_BOARD_SERVICE_NAME] as never, (scoped) => {
    const board = scoped[TASK_BOARD_SERVICE_NAME as keyof typeof scoped] as
      | { registerExtension?(ext: BoardExtensionRegistration): void }
      | undefined
    if (board === undefined || typeof board.registerExtension !== 'function') return
    board.registerExtension({
      id: DEFAULTS.extensionId,
      apiVersion: 1,
      start: (capabilities: BoardExtensionHost) => {
        hostRef = capabilities
        // Surface the bind tool only once the host face is present.
        if (
          typeof capabilities.registerTool === 'function' &&
          disposeBindTool === undefined
        ) {
          disposeBindTool = capabilities.registerTool(
            buildBindTool(ctx, capabilities, DEFAULTS.extensionId),
          )
        }
      },
      stop: () => {
        if (typeof disposeBindTool === 'function') {
          try {
            disposeBindTool()
          } catch (_) {
            /* ignore */
          }
          disposeBindTool = undefined
        }
        hostRef = undefined
      },
    })
  })
}