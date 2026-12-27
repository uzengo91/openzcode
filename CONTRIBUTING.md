# 参与贡献 OpenZCode / Contributing Guide

感谢关注并参与 OpenZCode！这是一个采用**单内核多形态架构**（CLI / Electron 桌面端 / Web 远程工作台 / IM Channels）的开源 AI 编程工具。

## 架构约定

- `packages/shared`：统一协议 v2 信封、命令校验、投影帧归约、`LOCAL_PLATFORM_METHOD_SET` 与控制面常量。
- `packages/cli`：核心 Agent 内核、存储（`node:sqlite` + JSON fallback）、权限与 OS 沙箱、MCP/Skills/Plugins/Hooks/Automations、`app-server`、`openzcode doctor`。
- `packages/ui`：唯一 React/TypeScript/Zustand 前端（桌面与浏览器共用）。请保持轻量依赖约束：仅允许 `react`、`react-dom`、`zustand`，不要引入 Tailwind / Radix / 重型图表库。
- `packages/app`：Electron 桌面外壳（IPC + 本地平台路由 + 打包脚本）。
- `packages/server`：独立 HTTP + WebSocket Web 服务与远程工作区路由。
- `packages/channels`：Telegram / Feishu / WeChat Bot 配对与消息转发。

## 本地开发

需要 Node.js 22+（支持内置 `node:sqlite` 与统一工作区依赖）。

```bash
npm install
npm run build:ui
node scripts/build-cli.mjs
```

启动环境自检：

```bash
node packages/cli/dist/openzcode.cjs doctor
```

## 提交前检查

提交 PR 前，请确认以下测试与构建全部通过：

```bash
npm run test:unit
node --test packages/app/test/*.mjs
npm run typecheck:ui && npm run build:ui && npm run test:ui
node scripts/build-cli.mjs
node scripts/test-ci.mjs
node scripts/build-desktop.mjs --dry-run
```

## 安全与代码规范

- 禁止在前端使用 `dangerouslySetInnerHTML`，并保持 `packages/ui/index.html` 的严格 CSP（`script-src 'self'`）。
- 禁止拼接 shell 命令执行外部程序，统一使用 `execFile` / `execFileSync` 参数数组且 `shell: false`。
- 所有工作区文件操作必须经由 `resolveSafeWorkspacePath` 防止路径穿越。
- 严格区分工作区方法（`LOCAL_PLATFORM_METHOD_SET`）与控制面方法（`remote/*`、`channels/*`、`app/*`）。
- 禁止在代码、测试或日志中硬编码 API Key、Token 或真实私密信息。
