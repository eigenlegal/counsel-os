# Counsel OS v2 — Developer Guide

Counsel OS v2 is a Bun TypeScript monorepo. It is **not** a Claude Code plugin; it ships as a standalone local daemon, sandboxed Electron desktop app, 3-pane React workbench, unified CLI, and open MCP server.

## Workspace Layout

- `packages/contracts` — Shared Zod schemas, RPC methods, privacy/provider contracts
- `packages/platform` — OS Keychain secret store, atomic writes, `config.json`
- `packages/documents` — Pure-TS OOXML `.docx` redline/compare/rounds/QA + PDF.js extraction
- `packages/connectors` — eCFR, U.S. Code, CourtListener, SEC EDGAR, Web Search, Cloud OAuth (Google Drive / Microsoft 365), External MCP Client
- `packages/storage` — Plain-file `WorkspaceStore`, YAML docket sweep, SQLite WAL + FTS5 index
- `packages/methodology` — Host-agnostic legal prompt assembly & workflow primitives
- `packages/providers` — Unified Vercel AI SDK `DirectDriver`, probe, score-backed policy router
- `packages/engine` — Event-sourced `CounselEngine`, policy-scoped tools, parallel batch runner
- `packages/mcp-server` — Public stdio MCP server (`counsel-os mcp`)
- `apps/daemon` — Loopback HTTP + WebSocket JSON-RPC daemon + static web host + OAuth callback
- `apps/web` — 3-pane React lawyer workbench (Vite)
- `apps/desktop` — Sandboxed Electron shell (`dist/main.cjs`, `dist/preload.cjs`, per-arch compiled daemon)
- `apps/cli` — Unified `counsel-os` CLI binary
- `adapters/agent-skills` — `SKILL.md` and `AGENTS.md` for external MCP hosts

## Common Commands

```bash
bun install
bun run typecheck
bun run --cwd apps/web build
bun run --cwd apps/desktop build
bun run --cwd apps/desktop build:daemon
bun test packages/*/src apps/*/src
```

## Non-Negotiable Invariants

1. **Privacy fails closed:** `local_only` and `enterprise_only` matter policies are stored durably in `matter.md`, enforced before dispatch, and enforced across cross-matter reads and cloud tools.
2. **Never overwrite client originals:** Word redlines and comparisons write new dated files with `flag: 'wx'`.
3. **Human approval for durable knowledge & mutating external tools:** Edits to `practice/` and `counterparties/` and mutating external MCP calls require Review Slip approval.
4. **Always test clean-clone builds:** Verify `bun install --frozen-lockfile && bun run typecheck && bun run --cwd apps/web build && bun run --cwd apps/desktop build && bun run --cwd apps/desktop build:daemon && bun test packages/*/src apps/*/src` outside any parent repo directory.
5. **Vault content is untrusted:** `.counsel/vault.json` and matter documents can come from a third party. A vault never starts an MCP server or makes one `local` without a machine-side approval (`mcp-approvals.json`), never lowers the policy recorded in `vaults.json` without `confirmPrivacyDowngrade`, and is never written from a cached manifest (use `updateVaultManifest`).
6. **One reader for privacy frontmatter:** Read `stays_local`, `locality`, and `interaction_mode` only with `parseDocumentPrivacyPolicy` / `readPrivacyPolicy`. Resolve file locality with the helpers in `packages/engine/src/locality.ts`.
