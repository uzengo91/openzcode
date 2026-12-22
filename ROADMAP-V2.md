# ROADMAP v2 · Direction A：统一 TS/Node 单内核 × 三层隔离架构

> **方案调整（2026-12-22）**：正式切换为 **Direction A：统一 TS/Node 单内核**，**放弃 vendored Rust Codex 内核与 Node sidecar 胶水**。
> 原先 2026-09-07 基于 Rust 内核快照 + 侧车进程的改造方案及 [PLAN-M0M1M2.md](PLAN-M0M1M2.md) 已归档停用，相关旧内核目录、侧车目录、协议桥接文件与 Rust CI workflow 已从仓库移除。
> 完整架构设计与约束见 [docs/architecture.md](docs/architecture.md)。

---

## 一、为什么转向 Direction A

| 维度 | 原方案（Rust 内核 + 侧车胶水） | Direction A（统一 TS/Node 单内核） |
|---|---|---|
| 语言与维护成本 | Rust + JS 双栈漂移，rebase 冲突高 | 单一 TS/Node 栈，全部能力原生内聚 |
| 协议与状态一致性 | 内核协议、桥接层、侧车三套状态机 | 唯一 `CommandInbox` + `ProductProjection` 纯函数 reducer |
| 功能复用 | 自动化/记忆/电脑操作/浏览器需拆成侧车再经 MCP 回连 | 现有 `packages/cli` 全部模块直接在单内核内协同 |
| 构建与分发 | 需额外安装 Rust toolchain，跨平台二进制体积大 | 仅需 Node 22 / Electron，`openzcode.cjs` 单文件双形态 |
| 扩展方向 | 耦合桌面桥接层 | 天然支持三层隔离与后续 `packages/server` / `packages/ui` ADE 工作台 |

---

## 二、目标架构（三层隔离 + 薄外壳）

```
packages/shared   (@openzcode/shared, 零依赖契约层: 协议 2.0 + NDJSON + 投影 reducer + 平台接口)
      ▲
      ├── packages/cli    (统一 TS/Node 单内核: CommandInbox + ProductProjection + 工具/MCP/记忆/自动化/双写存储)
      ├── packages/host   (多工作区进程池 + 崩溃重启 + need_resync 恢复 + IPlatformService)
      └── packages/app    (薄 Electron 壳) / 后续 packages/server + packages/ui (ADE 工作台)
```

详细数据流图、状态所有权表、git worktree 协作流程与安全红线见 [docs/architecture.md](docs/architecture.md)。

---

## 三、阶段规划

### Phase 1 · 单内核收拢与契约落地（进行中）

| # | 事项 | 要点 | 验收标准 |
|---|---|---|---|
| 1.1 | 清理历史包袱 | 移除 vendored Rust 内核、sidecar、旧桥接与 Rust CI；重写 `bin/openzcode*` 仅指向 `openzcode.cjs`；更新 Release workflow 与文档 | 仓库无无效旧内核/侧车引用；`release.yml` 仅构建与打包 Node 单内核 |
| 1.2 | 建立 `packages/shared` | 零外部依赖、CJS + `.d.ts`：`workspaceKey`、LF NDJSON framing、协议 `2.0` 命令/ACK/帧、纯函数 `projection` reducer、`PLATFORM_METHODS` | `node --test packages/shared/test/shared.test.mjs` 全绿 |
| 1.3 | 收拢 `packages/cli` 单内核 | 引入 `CommandInbox`（幂等、串行、排队）与 `ProductProjection`（唯一权威状态源 + `snapshot`/`delta` 帧）；统一阻塞交互（`resolveInteraction`）与模型配置（`effort`/`thinking`/缓存透传） | 兼容现有 TUI / `-p` / `app-server --stdio` 与 `test:ci` 全绿 |

### Phase 2 · Host 进程池与平台服务抽离

| # | 事项 | 要点 | 验收标准 |
|---|---|---|---|
| 2.1 | `packages/host` 独立化 | 从 `packages/app/host/agent-process-manager.js` 演进为多工作区进程池，统一按 `workspaceKey` 托管单内核子进程 | 多工作区切换互不串会话，崩溃退避重启 + `need_resync` 自动快照恢复 |
| 2.2 | `IPlatformService` 落地 | Host 承载 `fs/list`、`fs/read`、`git/status`、`git/diff`、`terminal/*`（预留）、`workspace/pick`、`app/state` | 桌面壳与后续 Web 网关共享同一平台契约 |
| 2.3 | 薄 Electron 壳收敛 | `packages/app` 不再持有业务状态机或直接拼接引擎私有事件，仅消费 `ProductProjection` 并上行命令 | UI 状态与内核状态严格单向同步 |

### Phase 3 · ADE 工作台、远端回放与 OS 沙箱

| # | 事项 | 要点 | 验收标准 |
|---|---|---|---|
| 3.1 | `packages/server` + `packages/ui` | 基于 `web-remote-replayable` 订阅档提供 Web/远端网关与可复用 ADE 工作台组件 | 同一单内核同时支撑桌面 App、Web 工作台与终端 TUI |
| 3.2 | OS 沙箱强化 | 按平台渐进启用原生隔离（Linux Landlock/seccomp 或 bubblewrap、macOS Seatbelt、Windows AppContainer/ACL），与 `plan|ask|auto|full` 四档策略联动 | 默认受限档位下可安全完成真实读写任务 |
| 3.3 | 打包与发布硬化 | 单内核 bundle + Electron 桌面包 + 插件市场离线包，补齐跨平台冒烟与产物集成测试 | `test:ci`、`test:artifact` 与 Release 流水线全绿 |

---

## 四、验收基准（保持既有能力零回退）

所有已落地的 Agent 能力均保留在 TS/Node 单内核中演进，并以既有测试门禁作为基线：

| 能力域 | 承载位置 | 基线说明 |
|---|---|---|
| Agent 循环与双协议模型（OpenAI / Anthropic） | `packages/cli` | 流式 SSE、工具调用、多 provider 注册表、密钥 0600 落盘与脱敏 |
| 会话连续性双写 | `packages/cli` | SQLite（`node:sqlite`, WAL）+ `rollout/*.jsonl`，异常自动回退 JSON |
| 权限与阻塞交互 | `packages/cli` | `plan` / `ask` / `auto` / `full`（兼容 `yolo`）+ 统一 `resolveInteraction` |
| MCP（stdio + Streamable HTTP） | `packages/cli` | `mcp__<server>__<tool>` 命名空间、三作用域配置与崩溃重试 |
| Skills / Plugins / Commands / Hooks | `packages/cli` | 三级作用域发现、`$ARGUMENTS`/`$1` 展开、插件市场安装与热加载 |
| Memory / Automations | `packages/cli` | `MEMORY.md` 索引、cron/every/once 调度与 `nextRunAt` 乐观锁 |
| Computer Use / Browser Control | `packages/cli` | 跨平台桌面后端与可选 `playwright-core` 浏览器控制 |
| 单文件双形态分发 | `bin/openzcode*` + `scripts/package-release.mjs` | `node` 或 `ELECTRON_RUN_AS_NODE=1` 执行 `openzcode.cjs` |

---

## 五、明确不做

- 不再维护 vendored Rust 内核快照或跨语言 rebase 流程
- 不再拆分调度、记忆、电脑操作、浏览器控制为独立 sidecar 进程胶水
- 不在 UI / 宿主层复制第二套会话或工具执行状态机
- 不引入未经授权的遥测上报或明文密钥落盘
