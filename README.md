# Cross-Agent Sync

**Local-first shared workspace for AI coding agents — one project, one shared context across every agent.**

[中文说明](README.zh-CN.md) · [PRD](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md)

When working on the same project across ZCode, Codex, and Claude Code, each tool keeps its own sessions, rules, and memory — switching tools forces you to re-explain everything. Cross-Agent Sync maintains a vendor-neutral `.agent-sync/` shared context folder inside your repository (human-readable Markdown, Git-friendly) and exposes a local MCP server so every agent can read and update project knowledge, tasks, decisions, and handoffs — **finish a step in Codex, pick it right up in ZCode or Claude Code**.

- **Context Sync**: overview / architecture / development-state / rules / decisions / handoffs
- **Conversation Import**: read-only import of local sessions from ZCode, Codex, and Claude Code into a unified FTS5 search index (source data is never modified)
- **Project Activity**: file create/modify/delete events + read-only Git status
- **Local-first**: all data stays on your machine; agent configs are backed up before every write with diff preview and restore; imported conversations are treated as untrusted data

## Screenshots

| Dashboard | Context editor |
|---|---|
| ![Dashboard](docs/screenshots/dashboard.png) | ![Context](docs/screenshots/context.png) |
| **Agent onboarding** | **Conversation search** |
| ![Agents](docs/screenshots/agents.png) | ![Conversations](docs/screenshots/conversations.png) |

Status: **Beta (v0.4.0)**. Supports ZCode, Codex, Claude Code, Antigravity, and DeepSeek Harness; adapter interfaces for more agents are reserved.

## Windows installer (Beta)

Download `cross-agent-sync-*-setup.exe` from [Releases](../../releases):

- **Unsigned build (Beta)**: SmartScreen may warn on first run — click "More info → Run anyway". If Smart App Control blocks it, verify the SHA-256 in the release notes and run from source (`pnpm dev`). Free open-source code signing via **SignPath Foundation** is planned for v1.0.
- Data lives in `%APPDATA%/Cross-Agent Sync/` — local only, no telemetry.

## Development

```bash
pnpm install
pnpm dev          # launch the desktop app
pnpm test         # vitest (workspace unit tests)
pnpm typecheck && pnpm lint
pnpm --filter @cross-agent-sync/desktop e2e   # Playwright E2E (5 flows)
```

Requires Node ≥ 22 and pnpm 11.

## License

MIT
