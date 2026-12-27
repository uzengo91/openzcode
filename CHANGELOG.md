# Changelog

All notable changes to OpenZCode are documented in this file.

## [0.6.0] - 2026-12-27

### Added
- **Unified Single-Core Protocol v2 (`@openzcode/shared`)**: Shared command envelopes, projection snapshots/deltas, workspace scopes, `LOCAL_PLATFORM_METHOD_SET`, and control-plane method routing across CLI, Electron desktop, Web server, and IM Channels.
- **ZCode v4.2 Zai Dark / Light Design System (`@openzcode/ui`)**: Framed card layout, responsive typography tokens (`14px` UI / `12px` code default with safe `localStorage` fallback), and live `prefers-color-scheme` system theme tracking.
- **Full Workbench Parity**:
  - Command Center (`Mod+K`), customizable keyboard shortcuts, Trajectory Viewer, Usage Stats Dashboard, Browser/Computer panels.
  - Files tree search, create/rename/delete, **in-pane file editor** with dirty indicator and `Ctrl/Cmd+S` save.
  - Git branches, staging/unstage, commit box, and commit graph viewer.
  - Session rename, archive, batch delete archived, input history (`↑`/`↓`), **Markdown transcript export**, and **retry last turn** on errors.
- **Multimodal Image Attachments End-to-End**: Composer extracts validated `png`/`jpeg`/`webp`/`gif` base64 payloads, `appserver` forwards them into `runAgentTurn` with MIME/size sanitization (max 4 images, 5 MB each, SVG rejected), LLM adapters serialize image parts, and user message bubbles render thumbnails.
- **First-Run Onboarding & Provider Presets**: One-click presets for OpenAI, Anthropic, DeepSeek, Zhipu GLM (OpenAI/Anthropic), OpenRouter, Ollama local (no-key), and LM Studio local (no-key), plus empty-state CTA and clickable header status chip when unconfigured.
- **CLI Diagnostics (`openzcode doctor [--json] [--network]`)**: Checks Node.js version, config directory and `config.json` permissions, providers (with optional network probe), `node:sqlite` vs JSON fallback, `git`/`rg`, OS sandbox (`bwrap`/`sandbox-exec`), optional `playwright-core`, and extensions summary.
- **Community & Governance Files**: Added `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, issue templates, and PR template.

### Fixed
- Fixed `uiFontSize`/`codeFontSize` defaulting to `12px`/`11px` when `localStorage` returned `null`.
- Fixed `@media (max-width: 1120px)` ordering in `components.css` so compact Composer toolbar rules apply cleanly at `1024×768`.
- Aligned Electron `BrowserWindow` background color and missing-UI fallback page with the Zai Dark palette.
- Fixed CI `gitCommit` test on clean runners without global git identity.
- Added GitHub Actions `concurrency` cancellation and extended matrix job timeout to reduce macOS runner queue cancellations.
