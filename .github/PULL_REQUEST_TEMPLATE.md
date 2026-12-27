## 变更说明

简要说明本次 PR 解决的问题与实现思路。

## 涉及范围

- [ ] `@openzcode/shared`
- [ ] `@openzcode/cli`
- [ ] `@openzcode/ui`
- [ ] `@openzcode/app`
- [ ] `@openzcode/server`
- [ ] `@openzcode/channels`
- [ ] Docs / CI

## 自测清单

- [ ] `npm run test:unit`
- [ ] `node --test packages/app/test/*.mjs`
- [ ] `npm run typecheck:ui && npm run build:ui && npm run test:ui`
- [ ] `node scripts/build-cli.mjs`
- [ ] `node scripts/test-ci.mjs`
- [ ] `node scripts/build-desktop.mjs --dry-run`

## 安全与架构核对

- [ ] 无 `dangerouslySetInnerHTML`，保持严格 CSP
- [ ] 无 shell 字符串拼接（统一 `execFile` + `shell: false`）
- [ ] 未向 `packages/ui` 引入重型依赖
- [ ] 未泄露任何 API Key / Token / 私密凭据
