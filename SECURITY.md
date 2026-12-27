# 安全策略 / Security Policy

## 支持的版本

当前仅对主分支与最新 `0.6.x` 版本提供安全修复。

## 漏洞上报

请**不要**在公开 Issue 中直接披露未修复的安全漏洞（例如路径穿越、命令注入、CSP/XSS 绕过、凭据泄露或远程鉴权绕过）。

请通过 GitHub Security Advisories 私密提交报告（仓库 **Security → Advisories → Report a vulnerability**），并尽量包含：

1. 受影响的包 / 文件与版本
2. 最小复现步骤或 PoC
3. 潜在影响评估

我们会在 72 小时内确认收到报告，并尽快沟通修复与发布计划。

## 核心安全边界

OpenZCode 默认遵循以下防线：

- **本地数据权限**：`~/.openzcode/config.json` 与配对状态默认以 `0600` 权限落盘（POSIX）。
- **无 shell 拼接执行**：外部命令调用采用参数数组与 `shell: false`，避免参数注入。
- **工作区边界校验**：文件浏览、读取、写入、搜索均经 `resolveSafeWorkspacePath` 限制在授权工作区内。
- **严格前端安全**：`packages/ui/index.html` 配置严格 CSP（`script-src 'self'`），Markdown 与代码渲染基于纯 AST（零 `dangerouslySetInnerHTML`），外链强制 `rel="noopener noreferrer"`，多模态图片仅放行 `png`/`jpeg`/`webp`/`gif`（拒绝 SVG/HTML）。
- **OS 沙箱与权限门禁**：Linux 优先探测 `bwrap`，macOS 优先探测 `sandbox-exec`，不可用时降级至受限模式与人工审批门禁（`plan`/`ask`/`auto`/`full`）。
- **远程鉴权**：Web 服务与远程工作区默认启用 Bearer Token / HMAC 配对校验，禁止无鉴权直接暴露至公网。
