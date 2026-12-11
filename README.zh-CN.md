# dsh-auto-flip

为 [DeepSeek Harness (dsh)](https://www.npmjs.com/package/@deepseek-ai/dsh) 编写的**纯宿主端（host-only）**插件：**内嵌 task-board-sync 行为规则**，让任务看板（task-board）跟"正在处理它的对话会话"保持同步。

当一个执行对话在卡片已经归置（`done` / `backlog`）后仍继续处理该卡片时，看板仍显示其为"已归置"。`dsh-auto-flip` 探测到对话恢复后，自动把卡片翻回 **running**；同时附带一个 `task_board_bind` 工具，让 agent 可以为"直接在对话里处理"的卡片建立与当前对话的绑定；并带一个**可选的看门狗**，当新对话开始一项具体任务时，去重式地自动建一张 `todo` 卡片。

## 它做了什么

1. **自动翻牌（核心，规则 §2）。** 订阅 `agent/inbox/inserted` 事件。当一个拥有"当前已归置卡片"的会话有新用户消息到来时——通过运行历史或显式绑定判定归属——就把该卡片移回 `running`（发起标记：`auto-flip:session-resumed`），并带可配置防抖，避免逐字节流式聊天反复打看板。它绝不搬动已 running/failed 的卡片，也不伪造搬动。

2. **会话绑定（`task_board_bind` 工具，§4）。** 账本只在卡片被 `task_board_run` 过一次后才记录其 session。在对话里创建、并直接在对话里处理的卡片此前没有会话记录，因此无从翻牌。`task_board_bind` 让 agent 声明"这张卡片就在本对话里"——绑定被持久化到卡片的 `integration['auto-flip']` 载荷中，且不会新建执行会话。

3. **看门狗自动建卡（可选，§1 + §3）。** 当 `autoProvision` 开启时，一个不拥有任何卡片、且插入了一条"像任务"的长消息的会话，会自动获得一张 `todo` 卡片——标题/提示词直接取自消息原文，**立即绑定到该对话**，并持久化来源（`createdBy: auto-flip:watchdog`、`autoRun: false`）。看门狗会与已有卡片标题去重、每会话至多建一张卡、忽略寒暄/一两句话，并且**绝不调用 `task_board_run`**——建卡不等于执行（即规则中的「禁止自动 task_board_run」）。

## 为什么用看板扩展

看板拥有自己的状态门禁（running 锁、权限确认、验收契约），并通过 `start(host)` 把实时宿主面提供给注册的扩展。注册为 `taskBoard` 扩展能让本插件复用同一套门禁；在无看板的部署里则退化为无害的空操作。

## 安装

针对 dsh `0.2.x` 构建（peer 范围 `>=0.2.0-rc.0 <0.3.0`）。

**npm / GitHub 包：**

```bash
dsh plugin --profile web add dsh-auto-flip
# 或从本地克隆 / tarball：
dsh plugin --profile web add file:/path/to/dsh-auto-flip
```

**Profile bundles：** 手动安装时，在 `package.json` → `dsh.profile.bundles` 中加入 `"dsh-auto-flip"` 即可。

本插件不携带浏览器端代码，也不在 GUI 里渲染任何内容——纯宿主端。

## 使用

- 直接使用：安装后，任何"已归置卡片的执行对话恢复"都会自动把卡片翻回 `running`，无需调用任何东西。
- 对直接在对话里处理（从不经 `task_board_run`）的卡片：agent 在创建卡片后调用 `task_board_bind { taskId }` 即可。此后该卡片跟踪该对话；若绑定时卡片已归置，也会立即翻为 `running`。
- 打开 §1 看门狗：为插件挂一个配置块并设置 `autoProvision: true`（例如写入 profile 的 `cordis.patch.yml`，或加载器里插件那一行的 config）。

## 配置

插件导出一个 schemastery `Config`。所有字段都可选，安全默认如下：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 所有看板同步行为的总开关。 |
| `debounceMs` | `5000` | 同一会话两次翻牌的最小间隔（毫秒），用于防抖逐字节聊天流。 |
| `initiator` | `auto-flip:session-resumed` | 会话恢复翻牌记录的 InitiatedBy 标记。 |
| `autoProvision` | `false` | 打开 §1 看门狗（去重式自动建一张 `todo` 卡、绑定到对话、绝不自动 run）。 |
| `provisionInitiator` | `auto-flip:watchdog` | 看门狗建卡记录的标记。 |
| `minTaskText` | `12` | 看门狗把一条消息当作任务候选所需的最小用户文本长度。 |

## 开发

要求：**Node ≥ 22**（dsh 0.2.x 用到 `Promise.withResolvers` / zstd / `stripTypeScriptTypes`，Node 20 会崩）以及用于依赖链接的 Python 3。

```bash
npm install --legacy-peer-deps   # 装 tsdown / typescript
python scripts/link_deps.py      # junction/symlink 宿主 @deepseek-ai 依赖
npx tsdown                       # 打包 src/index.ts -> lib/index.js (+ .d.ts)
```

或者一条命令全部搞定：`npm run build`（安装 → 链接 → 类型检查 → 打包 → 校验产物）。

`scripts/link_deps.py` 会自动探测 dsh 全局安装路径；如需手动指定搜索根，请设置环境变量 `DSH_GLOBAL_ROOT`。

### 项目结构

```
src/index.ts        插件源码（apply 入口、匹配器、绑定工具、看板扩展）
tsdown.config.ts    Node ESM 打包配置（dsh 不解包）
scripts/build.mjs   可移植一键构建
scripts/link_deps.py 宿主 @deepseek-ai 依赖链接
cordis.patch.yml    dsh bundle insert（id auto-flip，name dsh-auto-flip）
```

## 许可

[MIT](./LICENSE)