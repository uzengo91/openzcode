# OpenZCode 架构设计（Direction A · 统一 TS/Node 单内核）

> 生效日期：2026-12-22
> 决策：放弃 vendored Rust 内核快照与 Node sidecar 胶水，统一收敛为 **TS/Node 单内核 + 三层隔离架构**。
> 历史计划见 [PLAN-M0M1M2.md](../PLAN-M0M1M2.md)（已归档），路线图见 [ROADMAP-V2.md](../ROADMAP-V2.md)。

## 1. 目标分层

整个系统按**契约层 → 单内核运行时层 → 宿主服务层 → 薄表现层**单向依赖，避免多套状态机与跨语言胶水：

| 层级 | 包路径 | 核心职责 | 关键限制 |
|---|---|---|---|
| **契约与投影层** | `packages/shared` (`@openzcode/shared`) | 统一协议版本 `2.0`、`workspaceKey` 归一化、严格 LF NDJSON framing、`CommandEnvelope` / `Ack` / `SnapshotFrame` / `DeltaFrame`、纯函数投影 reducer（`createEmptySnapshot` / `applyDeltaOps` / `applyProjectionFrame`）、按路由归属分组的 `IPlatformService` RPC 契约（`LOCAL_PLATFORM_METHODS`、`ENGINE_EXTENSION_METHODS`、`REMOTE_CONTROL_METHODS`、`CHANNELS_CONTROL_METHODS`、`APP_CONTROL_METHODS`、`PLATFORM_METHODS`） | 零外部依赖；CommonJS + 完整 `.d.ts`；不碰 IO 与进程 |
| **单内核层** | `packages/cli` | 统一运行时内核（`openzcode.cjs`，全包统一 `0.6.0`）：`CommandInbox` 受理与幂等排队、`ProductProjection` 产出权威快照与增量帧（含 `sessions-index:<wsKey>`、`workspace-config:<wsKey>` conflated 工作区 topics）、`GoalRunner` 自主目标闭环与验证、`FileCheckpoint` 本地内容寻址快照与回滚（`checkpoint/list` 越界拒绝 `-32003`、`applyFileRewind`）、`sandbox.js` 跨平台原生命令沙箱（`sandbox/status`、`bwrap`/`sandbox-exec`/受限降级）、Agent 循环、OpenAI/Anthropic 双协议流式请求、内置工具、权限与**跨会话阻塞交互隔离**、MCP、Skills/Plugins/Commands/Hooks、Memory、Automations、Computer/Browser、双写存储（SQLite WAL + `rollout/*.jsonl`） | 唯一写入权威会话状态的进程；兼容 TUI、`-p` 单发、`app-server --stdio`、`--web` 与 `--channels` 引导入口 |
| **宿主层** | `packages/host`（`@openzcode/host`） | 多工作区进程池（按 `workspaceKey` 托管/复用/回收单内核子进程）、崩溃退避重启、订阅帧转发（含 `checkpoint/rewound`）与 `need_resync` 自动快照重同步、内置 `TerminalManager`（可选 `node-pty`，默认回退 `child_process.spawn`，进程组回收）、本地平台服务 `IPlatformService`（`fs/list`, `fs/read`, `git/status`, `git/diff`, `terminal/create|write|resize|kill|list`, `workspace/pick`, `app/state`）、远程工作区驱动（`src/remote/`：SSH/WSL/Docker，纯 argv 无 shell 拼接、`quotePosixArg`、`normalizeRemotePath` 防穿越、`fs/list -print0` 与 `realpath/readlink --` 安全枚举、远程终端管道 I/O、`workspaceIdentity` 隔离键） | 不复制 Agent 业务状态机；只做路由、生命周期与平台能力代理 |
| **网关层** | `packages/server`（`@openzcode/server`） | 零外部依赖独立 HTTP + WebSocket（RFC 6455，含标准 `WS_GUID` 握手校验）ADE 网关（`openzcode --web` / `npm run dev:web`）：复用 `@openzcode/host` `WorkspaceProcessPool`、`TerminalManager` 与远程平台服务、令牌鉴权与 loopback Host 防护、`--open`/`--no-open`（默认不自动打开，仅 TTY 且非 CI 时按需安全打开）、`--allowed-workspaces` 默认收敛（默认仅允许 `defaultWorkspace`）且 `--allow-remote` 默认 `false`（fail-closed `403` / `-32003`）、跨工作区订阅分桶（含 `sessions-index`/`workspace-config` conflated topics 隔离与远端 `upstreamTopic` 退订）、远程终端 `terminal/data`/`exit` 按工作区广播与断开清理、`channels/status` 脱敏与 `channels/pair` 校验、安全静态托管 `packages/ui/dist`（或 release `ui/dist`） | 不直接持久化会话；所有请求按工作区路由至宿主与内核 |
| **渠道层** | `packages/channels`（`@openzcode/channels`） | 零外部依赖 Bot 远程控制适配与桥接（Telegram / Feishu / WeChat Webhook，`openzcode --channels`）：`ServerChannelBridge` 经原生 WebSocket（`web-remote-replayable`）直连 `@openzcode/server`（断线重连 + HTTP `/api/rpc` 回退）、默认拒绝未配对用户、一次性配对码（SHA-256 摘要 + TTL + 尝试上限 + 限流 + `timingSafeEqual`）、`channels-bindings.json` 原子落盘（`0700`/`0600`）、LRU+TTL 去重与 Webhook 验签（1 MiB 上限） | 不拉起重复内核；所有指令统一经 `@openzcode/server` 转发 |
| **表现层** | `packages/app` + `packages/ui`（`@openzcode/ui`） | `packages/ui` 为唯一三栏 React ADE 工作台（对话流、文件树、Git Diff、终端、预览、Remote Workspaces、Bot Channels、Update Check、Goal/Checkpoint/Sandbox 交互；纳入根 npm `workspaces` 与单一根 `package-lock.json` 构建至 `dist/`）；`packages/app` 为薄 Electron 壳（Legacy `packages/app/renderer/` 已退休，唯一加载 `packages/ui/dist/index.html`，缺失时展示带 CSP `default-src 'none'` 的静态提示页；内置 `host/updater.js` 安全更新校验、`electron-builder.yml` 与 `scripts/build-desktop.mjs` 打包脚手架，显式拒绝 `remote/*`/`channels/*` 控制面方法并返回 `-32601`，IPC 转发含 `terminal/data`、`terminal/exit`、`checkpoint/rewound`） | 仅消费投影快照/增量帧并发送命令，不直接修改持久化存储 |

### 启动与分发形态

仓库布局与 release bundle 布局均通过统一启动器 [`bin/openzcode`](../bin/openzcode) / [`bin/openzcode.cmd`](../bin/openzcode.cmd) 驱动同一份 `openzcode.cjs`：

1. 优先定位仓库产物 `packages/cli/dist/openzcode.cjs`，其次定位 release bundle 根目录 `openzcode.cjs`。
2. 优先使用 `node` 执行；仅在缺少 `node` 时回退到 `ELECTRON_RUN_AS_NODE=1 electron`。
3. 桌面 App 主进程同样以 `ELECTRON_RUN_AS_NODE=1` 拉起 `openzcode.cjs app-server --stdio`，安装包通过 `scripts/build-desktop.mjs` 暂存 `shared/`、`host/`、`server/`、`channels/`、`ui/dist/` 与 `bin/` 并交由 `electron-builder.yml` 构建（不含已退休的 `app/renderer/`、`test/`、`node_modules/`）。
4. `openzcode --web [--open|--no-open] [--allowed-workspaces ...] [--allow-remote] [options]` 动态探测 `@openzcode/server`、仓库 `packages/server/src/cli.js` 或 release `server/src/cli.js` 并启动独立 HTTP + WebSocket ADE 服务；`openzcode --channels [options]` 通过 WS 连接该服务提供 Bot 远控（与 `packages/channels/src/cli.js` 共享同一入口）。

## 2. 数据流图

```mermaid
flowchart LR
    UI["packages/app (Electron 薄壳) + packages/ui (三栏 React ADE)"]
    BOT["packages/channels (Telegram/Feishu/WeChat Bot 远控)"]
    SRV["packages/server (HTTP + WS Web/远端网关)"]
    HOST["packages/host (进程池 + IPlatformService + TerminalManager + 远程 SSH/WSL/Docker)"]
    CLI["packages/cli 单内核 (CommandInbox + ProductProjection + GoalRunner + Checkpoint + Sandbox)"]
    STORE["~/.openzcode (config.json + db.sqlite + rollout/*.jsonl)"]
    LLM["模型端点 (OpenAI / Anthropic 兼容 SSE)"]
    MCP["MCP Servers (stdio / Streamable HTTP)"]
    SHARED["packages/shared (@openzcode/shared 协议 2.0 & 纯函数 reducer)"]

    BOT -->|"原生 WS (web-remote-replayable) + token"| SRV
    UI -->|"CommandEnvelope (IPC)"| HOST
    SRV -->|"CommandEnvelope (web-remote-replayable)"| HOST
    HOST -->|"LF NDJSON over stdio"| CLI
    CLI -->|"Ack / SnapshotFrame / DeltaFrame"| HOST
    HOST -->|"投影帧/终端/回滚事件转发"| UI
    HOST -->|"投影帧/终端/回滚事件转发"| SRV
    HOST -.->|"fs/*, git/*, terminal/*, workspace/pick, app/state"| UI
    CLI <-->|"读写双写"| STORE
    CLI <-->|"HTTPS SSE"| LLM
    CLI <-->|"JSON-RPC"| MCP
    SHARED -.->|"契约与纯函数 reducer"| CLI
    SHARED -.->|"framing 与路由键"| HOST
    SHARED -.->|"类型与投影归并"| UI
```

核心协议约束（协议版本 `2.0`）：

- **命令上行**：所有写操作封装为 `CommandEnvelope`，经 `CommandInbox` 校验并返回 `Ack`（`accepted | rejected | stale | duplicate | noop | failed`）。
- **状态订阅**：支持 `desktop-continuous`（默认，桌面低延迟连续流）与 `web-remote-replayable`（远端可重放）两种订阅档位；topic 分为 `conversationTopic(sessionId)`、`sessionsIndexTopic(wsKey)`、`workspaceConfigTopic(wsKey)`。
- **单向投影与重同步**：消费端调用纯函数 `applyProjectionFrame(currentSnapshot, frame)`：遇到 `logEpoch` 不匹配或 `fromSeq !== currentSnapshot.seq` 时返回 `need_resync`，由 Host/UI 重新拉取最新 `SnapshotFrame`。
- **模式与推理档位**：统一模式枚举为 `plan | ask | auto | full`（向后兼容旧值 `yolo` → `full`）；推理档位为 `low | medium | high`。

## 3. 状态所有权表

| 状态域 | 唯一权威所有者 | 持久化 / 传输载体 | 消费端规则 |
|---|---|---|---|
| 会话历史、消息、工具记录、token 用量 | `packages/cli` 单内核 | `db.sqlite`（WAL，回退 `db.json`）+ `rollout/<sessId>.jsonl` | 只读投影，禁止直接改库 |
| 当前运行态（`phase`、`liveText`、`revision`、`logEpoch`、`seq`） | `packages/cli`（`ProductProjection`） | `SnapshotFrame` / `DeltaFrame`（LF NDJSON） | 经 `applyProjectionFrame` 归并 |
| 运行中排队队列（`queue`、`autoDrain`） | `packages/cli`（`CommandInbox`） | 投影帧同步；变更经 `sendQueuedNow` / `editQueueItem` / `reorderQueueItem` / `deleteQueueItem` / `setAutoDrain` | UI 仅展示并提交命令 |
| 目标闭环、文件快照与沙箱状态 | `packages/cli`（`GoalRunner` / `FileCheckpoint` / `sandbox.js`） | 本地内容寻址快照、`checkpoint/list`、`checkpoint/rewound`、`sandbox/status` | 经 `v2/command` 与 RPC 查询/回滚 |
| 阻塞交互（权限审批 / 提问 / Plan） | `packages/cli` 单一交互状态机 | `pendingInteractions` 投影字段 | 统一通过 `resolveInteraction` 消解 |
| 模型配置、默认 Provider、模式、Effort | `~/.openzcode/config.json`（内核加载与校验） | 权限 `0600` 落盘；密钥脱敏回显 | 经 `switchModelConfig` / `switchMode` / `setEffort` 修改 |
| 自动化任务、记忆、MCP、Skills、插件、命令、Hooks | `packages/cli` 内置子系统 | SQLite / `~/.openzcode/` / 工作区作用域目录 | 无独立 sidecar 进程 |
| 工作区标识（`workspaceScope` / `workspaceKey`） | `packages/shared` 规范定义 | 内存与 RPC 参数（`workspaceIdentity` 优先，其次规范化路径） | Host 进程池与 Topic 路由统一使用 |
| 子进程生命周期、终端会话与本地平台服务 | `packages/host` | 内存进程表、`TerminalManager` + `IPlatformService` RPC | UI / Server 通过 Host 查询文件/Git/终端/工作区状态 |
| 纯界面视图态（滚动位置、面板折叠、输入草稿） | `packages/app` / `packages/ui` | 渲染层内存 / 本地 UI 偏好 | 不进入内核投影与命令流 |

## 4. git worktree 协作流程

多角色并行开发时使用独立 worktree 隔离工作目录，避免互相污染主工作区：

1. **创建独立 worktree**：按职责创建分支与目录（例如 `/home/antigravity/openzcode-wt/<role>`），不得在主仓库工作区直接并行修改文件。
2. **文件边界严格互斥**：
   - 契约变更仅由 `packages/shared` 负责人修改；
   - 内核运行时仅由 `packages/cli` 负责人修改；
   - 宿主与薄外壳仅由对应负责人修改；
   - 清理与文档变更不越界修改代码包或锁定文件。
3. **契约先行**：涉及协议、枚举、投影 op 或 `PLATFORM_METHODS` 的变更，先在 `packages/shared` 冻结接口并补齐单元测试，再由上下游引用。
4. **验证与合入**：
   - 各分支本地运行对应校验（单测 / 语法检查 / 引用检查 / 冒烟测试）并单独 commit；
   - 禁止未授权强推或直接切主工作区分支；
   - 由只读 verifier 核验后，按依赖顺序合入主分支：`packages/shared` → 清理/文档 → `packages/cli` → `packages/host` → `packages/server` / `packages/ui` / `packages/app`。

## 5. 安全红线

### 纯本地零泄露

- **凭证隔离**：模型 API Key 与敏感头信息仅写入用户目录 `~/.openzcode/config.json`，文件权限固定为 `0600`；严禁提交到 git 仓库、写入示例配置或硬编码到源码中。
- **最小回显与脱敏**：RPC 响应、UI 设置面板、终端日志与诊断报错中的密钥一律脱敏处理，禁止打印完整 token。
- **零未授权外传**：不默认启用遥测或隐式云端同步；除用户显式配置的模型端点、Streamable HTTP MCP 服务器与插件市场源外，不向第三方发送工作区代码或会话记录。
- **审计双写边界**：`rollout/*.jsonl` 仅存储于本机 `~/.openzcode/rollout/`，用于本地排障与回放，不得自动上传。

### 权限默认收紧与 OS 沙箱路线

- **默认安全档位**：默认不放行高危工具调用（`bash`、文件写/改、标记 `danger: true` 的 MCP 工具、电脑/浏览器敏感操作）。在非交互运行且未显式开启 `full`（兼容 `yolo`）时一律拒绝危险操作；阻塞交互必须通过 `resolveInteraction` 显式授权。
- **渐进式 OS 沙箱路线**：
  1. **Phase 1（基线）**：单内核进程级 cwd 约束、Hooks 策略拦截（支持 `deny`）、权限双轨审批与命令超时/输出裁剪。
  2. **Phase 2（已落地 · 跨平台原生沙箱 + 文件快照回滚）**：`packages/cli/src/sandbox.js` 按操作系统在工具子进程边界下沉强制隔离——Linux 采用 bubblewrap（`bwrap`），macOS 采用 Seatbelt（`sandbox-exec` 策略档案），缺失底层工具或 Windows 环境下安全降级为 `restricted` 并通过 `sandbox/status` 如实上报；策略档位直接映射到 `plan`（只读）、`ask`（受控审批）、`auto`（工作区可写 + 危险审批）、`full`（显式全放行）；配合纯本地内容寻址 `FileCheckpoint`（`checkpoint/list`、`applyFileRewind` 预演/回滚、`checkpoint/rewound` 事件）。
  3. **Phase 3（强审计与网络白名单）**：进一步增强 Windows 原生受限令牌/AppContainer 与严格网络出站白名单，确保自动化无人值守任务在受限边界内运行。
