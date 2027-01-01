# Counsel OS v2

**A local-first, provider-agnostic legal workbench for lawyers.**

Counsel OS combines a calm 3-pane desktop app (Matters & Practice · Legal Workspace · Document Studio), a pure-TypeScript Word (`.docx`) tracked-changes redlining engine, live primary-law connectors, and strict per-matter privacy controls — **not tied to any single AI vendor**.

---

## What Makes Counsel OS Different

- **Bring Any AI Model:** Connect OpenAI, Anthropic, Google Gemini, OpenRouter, Mistral, Groq, xAI, DeepSeek, local Ollama / LM Studio, or enterprise cloud accounts (Azure OpenAI, Amazon Bedrock, Google Vertex AI). Switch models per matter or use score-backed routing.
- **Hard Privacy Guarantees:** Mark any matter **Keep on My Computer (Local Only)** or **Enterprise Cloud Only**. Policy is stored durably in plain `matter.md` files, enforced before dispatch, enforced across cross-matter search/read/docx tools, and automatically pauses cloud connectors.
- **Native Word (`.docx`) Redlining:** Produces real OOXML `<w:ins>` / `<w:del>` tracked changes and margin comments, multi-round redline diffs, mechanical QA (defined terms, cross-references, exhibits), and never overwrites client originals.
- **Your Practice, Saved Over Time:** One plain-language Markdown file (`practice/practice.md`) plus Counterparties and Matter folders on your own disk. Proposed updates to your standards always appear as a **Review Slip** for your explicit approval before anything is written.
- **Live Primary Law & Cloud Connectors:** Built-in eCFR (federal regulations), U.S. Code, CourtListener (case law), SEC EDGAR (Exhibit 10 precedent), SSRF-safe public web fetch, Google Drive & Microsoft 365 OAuth connectors, plus an **External MCP Client** for QMD, Slack, Gmail, or DMS servers.
- **Open MCP Server & CLI:** Use the desktop app, or plug your workspace into Cursor, Codex, Claude Code, or Windsurf via `counsel-os mcp`.

---

## Quick Start (Development)

Requires [Bun](https://bun.sh/) `1.3+`.

```bash
# Install dependencies
bun install

# Typecheck all 13 packages
bun run typecheck

# Build web workbench, Electron main/preload, and standalone daemon binary
bun run --cwd apps/web build
bun run --cwd apps/desktop build
bun run --cwd apps/desktop build:daemon

# Run the full test suite (includes Electron & compiled daemon smoke tests)
bun test packages/*/src apps/*/src

# Launch the Electron desktop app
bun run --cwd apps/desktop start
```

### CLI Examples

```bash
# Check configured & local AI providers
bun run apps/cli/src/index.ts providers

# Sweep upcoming and overdue matter deadlines
bun run apps/cli/src/index.ts docket --days 60

# Start the local HTTP + WebSocket daemon
bun run apps/cli/src/index.ts serve --workspace ~/Documents/"Counsel OS"

# Start the stdio MCP server for external AI clients
bun run apps/cli/src/index.ts mcp --workspace ~/Documents/"Counsel OS"

# Examine the external MCP servers that a vault names, then approve one by its configuration hash
bun run apps/cli/src/index.ts mcp list --workspace ~/Documents/"Counsel OS"
bun run apps/cli/src/index.ts mcp approve <server-id> --config-hash <sha256> --workspace ~/Documents/"Counsel OS"

# Run mechanical QA or native .docx comparison
bun run apps/cli/src/index.ts docx check contract.docx
bun run apps/cli/src/index.ts docx compare original.docx revised.docx
```

---

## Architecture

See [`docs/architecture/v2-architecture.md`](docs/architecture/v2-architecture.md) for the complete architecture specification and [`docs/migration/v1-to-v2-cutover.md`](docs/migration/v1-to-v2-cutover.md) for migrating from Counsel OS v1.

```
packages/
  contracts/     Shared Zod schemas, RPC protocol, privacy & provider types
  platform/      OS Keychain secret store, atomic file writes, config.json
  documents/     Pure-TS OOXML .docx redline/compare/rounds/QA + PDF.js extractor
  connectors/    eCFR, U.S. Code, CourtListener, SEC EDGAR, Web Search, Cloud OAuth, External MCP Client
  storage/       Plain-file WorkspaceStore, YAML Docket sweep, SQLite WAL + FTS5 index
  methodology/   Host-agnostic legal workflow system prompts & primitives
  providers/     Unified Vercel AI SDK DirectDriver, probe, score-backed policy router
  engine/        Event-sourced CounselEngine, policy-scoped tools, parallel batch sub-runs
  mcp-server/    Public MCP server exposing Counsel OS tools, resources, and prompts
apps/
  daemon/        Loopback HTTP + WebSocket JSON-RPC daemon + OAuth callback + static web host
  web/           3-pane React lawyer workbench
  desktop/       Sandboxed Electron shell (macOS / Windows)
  cli/           Unified `counsel-os` CLI binary
adapters/
  agent-skills/  SKILL.md & AGENTS.md for external MCP hosts
```
