# dsh-auto-flip

A **host-only** plugin for [DeepSeek Harness (dsh)](https://www.npmjs.com/package/@deepseek-ai/dsh) that embeds the **task-board-sync** behaviour rule and keeps the task-board in sync with the dialog sessions that work the cards.

When an execution dialog keeps working a card that has already settled (`done` / `backlog`), the board still shows it as settled. `dsh-auto-flip` detects the resumed conversation and flips the card back to **running** automatically — plus it ships a small `task_board_bind` tool so an agent can claim a card it works directly in a dialog, and an **opt-in watchdog** that auto-provisions a `todo` card when a fresh dialog starts a concrete task.

## What it does

1. **Auto-flip (core, §2 of the rule).** It subscribes to `agent/inbox/inserted`. When a new user message arrives in a session that *owns* a currently-settled card — by run history or by an explicit binding — it moves that card back to `running` (initiator: `auto-flip:session-resumed`), with a configurable debounce so chat-streams that emit per byte don't hammer the board. It never moves an already-running/failed card and never fabricates a move.

2. **Session-bind (`task_board_bind` tool, §4).** The ledger only knows a card's session after it has been `task_board_run` once. A card created in a dialog and worked directly there had no session record, so nothing could flip it. `task_board_bind` lets the agent say *"this card lives in THIS dialog"* — the binding is persisted in the card's `integration['auto-flip']` payload without minting a fresh execution session.

3. **Watchdog auto-provision (opt-in, §1 + §3).** When `autoProvision` is enabled, a dialog session that owns no card and inserts a substantial task-like message is automatically given a `todo` card whose title/prompt are derived verbatim from the message, **immediately bound to the dialog**, and persisted with provenance (`createdBy: auto-flip:watchdog`, `autoRun: false`). The watchdog dedups against existing card titles, mints at most one card per session, ignores chit-chat / one-liners, and **never calls `task_board_run`** — creating a card is not executing it (the rule's "禁止自动 task_board_run").

## Why a board extension

The board owns its status gates (running lock, permission confirmation, acceptance contract) and serves the live host face to registered extensions via `start(host)`. Registering as a `taskBoard` extension keeps this plugin driving the same gates, and degrades to a harmless no-op when a deployment has no board.

## Install

Built against dsh `0.2.x` (peer range `>=0.2.0-rc.0 <0.3.0`).

**npm / GitHub package:**

```bash
dsh plugin --profile web add dsh-auto-flip
# or, from a local clone / tarball:
dsh plugin --profile web add file:/path/to/dsh-auto-flip
```

**Profile bundles:** add `"dsh-auto-flip"` to `package.json` → `dsh.profile.bundles` if you install manually.

No browser/client code is shipped and nothing is rendered in the GUI — this is purely host-side.

## Usage

- Just use it: after the plugin is installed, any settled card whose execution dialog resumes is flipped back to `running` automatically. You don't need to call anything.
- For cards worked directly in a dialog (never via `task_board_run`), the agent calls `task_board_bind { taskId }` right after creating the card. From then on the card tracks that dialog. A settled card is also flipped to `running` immediately at bind time.
- To turn on the §1 watchdog, mount the plugin with a config block that sets `autoProvision: true` (e.g. in the profile `cordis.patch.yml` or the loader config for the plugin row).

## Config

The plugin exports a schemastery `Config`. All fields are optional; the safe defaults are:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for all board-sync behaviours. |
| `debounceMs` | `5000` | Minimum gap (ms) between two flips of the same session, to debounce per-byte chat streams. |
| `initiator` | `auto-flip:session-resumed` | InitiatedBy marker recorded on a session-resume flip. |
| `autoProvision` | `false` | Turn on the §1 watchdog (dedup-aware auto-create a `todo` card, bound to the dialog, never auto-run). |
| `provisionInitiator` | `auto-flip:watchdog` | Marker recorded on a watchdog-created card. |
| `minTaskText` | `12` | Minimum user-text length for the watchdog to treat a message as a task candidate. |

## Develop

Requirements: **Node ≥ 22** (dsh 0.2.x uses `Promise.withResolvers` / zstd / `stripTypeScriptTypes`; Node 20 will crash) and Python 3 for dependency linking.

```bash
npm install --legacy-peer-deps   # install tsdown / typescript
python scripts/link_deps.py      # junction/symlink the dsh host @deepseek-ai deps
npx tsdown                       # bundle src/index.ts -> lib/index.js (+ .d.ts)
```

Or just run the all-in-one: `npm run build` (installs, links, typechecks, bundles, verifies).

`scripts/link_deps.py` auto-detects the dsh global install; override the search root with `DSH_GLOBAL_ROOT` if needed.

### Project layout

```
src/index.ts        plugin source (apply entry, matcher, bind tool, board extension)
tsdown.config.ts    Node ESM bundle config (dsh neverBundled)
scripts/build.mjs   portable one-command build
scripts/link_deps.py host @deepseek-ai deps linking
cordis.patch.yml    dsh bundle insert (id auto-flip, name dsh-auto-flip)
```

## License

[MIT](./LICENSE)