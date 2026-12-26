# Counsel OS v2 — Architecture Specification

> **Status:** Approved — Phase 0 in progress  
> **Target Repository:** `github.com/eigenlegal/counsel-os` (preserved via `v1` freeze + `v2` branch cutover)  
> **Primary User:** Non-technical lawyers (solo, law firm, in-house)  
> **Secondary Users:** Technical / power-user lawyers connecting via CLI or MCP (T3 Code, Cursor, Codex, Claude Code, Gemini CLI)

---

## 1. Current State Audit (`origin/main`)

Before designing v2, an audit of `origin/main` (21 commits ahead of local `main`, PRs #89–#96) revealed **three overlapping generations** coexisting in one repository:

| Generation | Location on `origin/main` | What it is |
|---|---|---|
| **Gen 1** | `skills/`, `primitives/`, `knowledge/law/` (26 areas), `scripts/`, `.claude-plugin/` | Original Claude Code / Cowork plugin with static law textbooks and Python/bash helpers |
| **Gen 2** | `runtime/src/{loop,providers,router,evals,server,vault,setup,retro,doctor}/` + `runtime/ui/src/v2/` | Multi-model vault runtime (Vercel AI SDK, enterprise clouds, Ollama, `stays_local`, eval scoreboard) + Web UI v2 |
| **Gen 3** | `runtime/src/workspace/` (115 flat files, interface 33, schema 20) + `runtime/ui/src/workspace/` + `desktop/macos/*.swift` | Standalone SQLite workspace + macOS-only Swift `WKWebView` wrapper + live eCFR/USC/public-web fetchers + unified "Your Practice" doc + PDF/image handling |

### What to Lift Directly Into v2 (Do NOT Rebuild)

These modules are high-value, well-tested, domain-pure assets that should be lifted cleanly into v2 packages:

1. **Pure-TS `.docx` Engine** (`runtime/src/docx/` on `origin/main` — includes redlining, margin comments, hyperlink redlines, insertions, clean proposals, document compare, round-over-round diffing, mechanical QA, XXE safety).
2. **PDF & Vision Extraction** (`runtime/src/workspace/pdf-resources.ts`, `files.ts`, `images.ts` — embedded PDF.js fonts/cmaps, bounded image handling).
3. **Fail-Closed Primary Law & Safe Web Fetchers** (`runtime/src/workspace/authorities.ts` [eCFR], `statutes.ts` [U.S. Code], `public-web.ts` [SSRF-safe, IP-pinned, redirect-checked HTTP/HTTPS fetcher], `citation-location.ts`).
4. **Headless Browser Daemon** (`browse/` — Playwright Chromium daemon with cookie import for portals/data rooms).
5. **Multi-Provider Catalog, Enterprise Auth & Keychain Secrets** (`runtime/src/providers/{vendors,direct,enterprise,secrets,discovery,retry}.ts`).
6. **Hard-Won Invariants:**
   - Pre-dispatch matter privacy enforcement (`stays_local` / `local_only`).
   - Proposal-gated knowledge updates with optimistic version locking (`expectedVersion`).
   - Unified free-form **"Your Practice"** document model (Gen 3 Interface 32 — far easier for non-technical lawyers than 24 separate markdown files + YAML).
   - Pre-migration verified backup archives (`backup-core.ts`, `backup-stream.ts`).
   - Pure-TS deadline docket (`vault/docket.ts`) & eval benchmark importers (`evals/`).

### What v2 Retires (Massive Complexity Reduction)

- **26 static `knowledge/law/` folders** + frontmatter attestation / refresh / content-version sync pipeline (`law-refresh`, `validate_law_frontmatter.py`, `bump_content_versions.py`). Replaced by live primary-law connectors + user-pinned authority notes.
- **Claude-first methodology & `HOST_PREAMBLE` translation** (`${CLAUDE_PLUGIN_ROOT}`, `runtime_step.sh`, `resolve_legal_root.sh`). Replaced by host-agnostic prompts + thin optional client adapters.
- **Duplicate stacks:** two provider layers (`providers/` vs `workspace/connection.ts`), two thread/SQLite stores (`threads/` vs `workspace/database.ts`), two React UIs (`v2/` vs `workspace/`), macOS-only Swift shell (`desktop/macos/`), and legacy Python/pandoc scripts (`scripts/*.py`).

---

## 2. Product & UX Architecture (Non-Technical Lawyer First)

Counsel OS v2 takes the **T3 Code workbench ergonomics** (calm multi-model desktop app, threads, side-by-side preview, approvals, background sub-runs, effortless provider switching) and translates every developer concept into a **lawyer-native** equivalent:

```text
┌────────────────────────────────────────────────────────────────────────────────┐
│  Counsel OS                                    [Model ▾]  [🔒 Local Only]  [⚙] │
├──────────────────┬─────────────────────────────────┬───────────────────────────┤
│ MATTERS          │ ACME MSA — Round 2              │ DOCUMENT STUDIO           │
│ + New Matter     │                                 │ [Review] [Redline] [Diff] │
│                  │  User: Review their redline     │                           │
│ ▸ Acme MSA       │  against our playbook.          │  § 7.2 Limitation of...   │
│   ├ Threads (2)  │                                 │  [RED] Cap raised to 36m  │
│   ├ Drafts (3)   │  Counsel:                       │  - 12 months fees         │
│   └ Deadlines    │  • 2 Tier-1 issues found        │  + 36 months fees         │
│ ▸ Beta NDA       │  • Checked eCFR 16 CFR § 314 ↗  │  💬 Comment: Counter at   │
│ ▸ Q4 Privacy     │                                 │     12m per house std.    │
│                  │  ┌───────────────────────────┐  │                           │
│ PRACTICE         │  │ Review Slip · Playbook    │  │  [✓ Accept]  [✕ Reject]   │
│ • Your Practice  │  │ Save Acme 24m cap override│  │                           │
│ • Counterparties │  │ [View Diff] [Approve] [✕] │  │  ───────────────────────  │
│ • Clause Library │  └───────────────────────────┘  │  [Open in Word] [Export]  │
│ • Docket         │                                 │                           │
│                  │  ┌───────────────────────────┐  │  CITATIONS & SOURCES      │
│ CONNECTORS       │  │ Drop .docx/.pdf or ask... │  │  • Your Practice § 4      │
│ ● eCFR / USC     │  └───────────────────────────┘  │  • Acme Entity History    │
│ ● CourtListener  │                                 │  • 16 CFR § 314.4 ↗       │
│ ● SEC EDGAR      │                                 │                           │
│ ○ Google Drive   │                                 │                           │
│ ○ Microsoft 365  │                                 │                           │
└──────────────────┴─────────────────────────────────┴───────────────────────────┘
```

### Zero-Friction Onboarding Principles
1. **Double-click install:** Signed & notarized **Electron** app for macOS (`.dmg`) and Windows (`.exe` / NSIS) with automatic background updates. Never requires a terminal, Bun, Python, pandoc, or Git.
2. **2-minute first run:**
   - Pick a folder (defaults to `~/Documents/Counsel OS`, compatible with iCloud/OneDrive/Dropbox/Obsidian).
   - Connect **any** AI model: paste an API key (OpenAI, Anthropic, Google, OpenRouter, Mistral, etc.), connect firm cloud (Azure OpenAI, Bedrock, Vertex), enable a local model (Ollama / LM Studio), or link an existing CLI login (Claude / ChatGPT).
   - Optional: drop 3–5 past contracts or templates to draft **Your Practice** automatically, or start blank.
3. **Never expose raw plumbing:** Plain markdown/files sit underneath the folder so lawyers always own their data with zero lock-in, but the UI presents clean cards, forms, tables, and visual diffs — no raw YAML frontmatter or JSON configs.

---

## 3. Monorepo Package Architecture

Strict acyclic dependency graph using Bun workspaces (`packages/` + `apps/` + `adapters/`):

```text
counsel-os/
├── packages/
│   ├── contracts/        # Canonical Zod schemas, RPC methods, RunEvents, Policy,
│   │                     # Vendor metadata, Connector types (ZERO runtime deps)
│   ├── platform/         # OS Keychain/Keyring secrets, atomic writes, file locks,
│   │                     # safe paths, compiled-binary asset embedding
│   ├── documents/        # Pure-TS .docx engine (lifted), .pdf extractor (lifted),
│   │                     # image validation, clean-format, redline/compare/rounds/QA
│   ├── storage/          # Plain-file WorkspaceStore + SQLite WAL/FTS5 state.db
│   │                     # (threads, events, runs, proposals, search index, backups)
│   ├── methodology/      # Host-agnostic orchestrator + 5 primitives (read, research,
│   │                     # evaluate, draft, remember) + lightweight issue-spotting triggers
│   ├── providers/        # Unified ProviderDriver interface: DirectDriver (Vercel AI SDK),
│   │                     # HarnessDriver (Claude/Codex/Gemini ACP), capability probe, Router
│   ├── connectors/       # Built-in primary-law & web tools (eCFR, USC, CourtListener,
│   │                     # SEC EDGAR, public-web, web-search, browse) + External MCP Client
│   │                     # (Google Drive, Microsoft 365, QMD, DMS, custom MCP)
│   ├── engine/           # Event-sourced Orchestrator: runs, child sub-runs, approvals,
│   │                     # matter privacy gate, docket, retro, evals & scoreboard
│   └── mcp-server/       # Public MCP Server (stdio + Streamable HTTP):
│                         # Tools + Resources + Prompts backed by engine/daemon
├── apps/
│   ├── daemon/           # Local HTTP + WebSocket RPC server (Hono + Bun WS),
│   │                     # binary upload/download, Streamable HTTP MCP, auth
│   ├── desktop/          # Electron main/preload shell: spawns local daemon, native
│   │                     # menus, "Open in Word", file dialogs, auto-updater
│   ├── web/              # React Workbench UI (imports directly from @counsel-os/contracts;
│   │                     # runs inside Electron OR standalone browser in dev/headless)
│   └── cli/              # Single `counsel-os` CLI binary (serve, mcp, ask, review,
│                         # docx, docket, eval, doctor) — thin client over engine/daemon
└── adapters/
    └── agent-skills/     # Standard Agent Skills (`SKILL.md` / `AGENTS.md`) -> `counsel-os mcp`
```

### Dependency Rules
- `contracts` depends on nothing except `zod`.
- `documents`, `platform`, `methodology` depend only on `contracts`.
- `storage`, `providers`, `connectors` depend on `contracts` + `platform` (+ `documents` for indexing).
- `engine` composes `storage`, `documents`, `methodology`, `providers`, `connectors`.
- `apps/*` and `mcp-server` depend **only** on `contracts` + `engine` (or connect to `apps/daemon` over RPC). **No business logic in UI or CLI.**

---

## 4. Storage Architecture: Plain Files for Truth, SQLite for Runtime State

A clean separation guarantees both **zero vendor lock-in** and **instant, race-free application behavior**:

### User-Owned Files on Disk (Plain, Human-Readable)
```text
<Workspace Root>/
├── practice/
│   ├── practice.md             # Unified "Your Practice" document (voice, risk posture, defaults)
│   ├── library/                # Saved clause variants & house templates (.md / .docx)
│   └── authorities/            # Optional user-pinned legal memos & saved statutory excerpts
├── counterparties/             # Per-counterparty history, agreed overrides, negotiation notes
│   └── acme-corp.md
├── matters/
│   └── acme-msa-2026/
│       ├── matter.md           # Summary, stage, privacy policy, deadlines, decision log
│       ├── originals/          # Immutable uploaded drafts (.docx, .pdf, images)
│       └── redlines/           # Produced tracked-changes .docx & comparison artifacts
└── .counsel/                   # Runtime-managed (hidden from user's file view; rebuildable index)
    ├── state.db                # SQLite WAL database
    └── backups/                # Pre-migration & on-demand verified recovery archives
```

### Runtime Database (`.counsel/state.db` — SQLite WAL + FTS5)
Replaces fragmented `.json`/`.jsonl` files and schema v20's legacy migration history with a clean, normalized v2 schema:
- **`threads` & `thread_events`**: Append-only event log (user messages, model text/thinking, tool calls/results, citations, artifacts, warnings). No synchronous read-modify-write races.
- **`runs`**: Background & child sub-run state machine (`queued | running | waiting_approval | waiting_children | completed | failed | cancelled`), provider, model, task, route reason, token usage, cost, timing.
- **`approvals`**: Unified approval queue for (1) knowledge/practice update proposals (with `expected_version` hash lock + unified diff), (2) supervised external tool calls, and (3) high-cost batch runs.
- **`search_fts` (SQLite FTS5)**: Incremental index over markdown files, frontmatter metadata, extracted `.docx` text, and `.pdf` text — instant search with entity/matter/practice filtering, rebuilt automatically from disk if deleted.
- **`authority_receipts`**: Immutable provenance log of every primary-law lookup (publisher URL, retrieval timestamp, currency/laws-in-effect date, section label, content hash, limitations notice).
- **`eval_results` & `routing_policy`**: Local eval scoreboard and per-task model routing preferences.

---

## 5. Daemon & Transport Protocol

One local daemon (`apps/daemon`) powers **every** surface:

```mermaid
flowchart LR
    Electron["Electron Desktop App\n(apps/desktop + apps/web)"] -->|WS RPC + HTTP| Daemon["Local Daemon\n(apps/daemon)"]
    CLI["CLI\n(apps/cli)"] -->|WS RPC or Embedded| Daemon
    ExternalAI["External AI Clients\n(T3 Code, Cursor, Codex,\nClaude Code, Gemini CLI)"] -->|MCP stdio / HTTP| MCP["MCP Server\n(packages/mcp-server)"]
    MCP -->|WS RPC or Embedded| Daemon
    Daemon --> Engine["Core Engine\n(packages/engine)"]
    Engine --> Vault["Plain Files + SQLite FTS5"]
    Engine --> Models["Direct APIs / Local / CLI Harnesses"]
    Engine --> Connectors["Primary Law + Cloud MCP Connectors"]
```

- **Primary Protocol:** Typed **WebSocket JSON-RPC** over `127.0.0.1` (authenticated via per-launch ephemeral secret passed by Electron over IPC, or loopback bearer token for CLI/browser).
  - Supports **request/response commands** (`thread.create`, `run.start`, `run.cancel`, `approval.decide`, `document.redline`, `connector.test`) AND **push event streams** (`run.event`, `approval.created`, `workspace.indexed`, `matter.updated`).
  - Multi-window and cross-surface sync works automatically (e.g., an approval proposed from Cursor via MCP pops up live in the Electron app).
- **HTTP Endpoints (Hono, modular per-feature routers):**
  - Binary uploads/downloads (`/files/*`, `/artifacts/*` — `.docx`, `.pdf`, images).
  - **Streamable HTTP MCP** (`/mcp`) for external agents.
  - OAuth callback handler (`/oauth/callback`) for Google Drive & Microsoft 365 connectors.
- **Embedded Fallback:** One-shot CLI commands (`counsel-os docx apply`, `counsel-os mcp --vault ...`) can boot `@counsel-os/engine` in-process against the same WAL SQLite DB if the daemon isn't running.

---

## 6. Provider Drivers & Matter Privacy Policy

### Unified `ProviderDriver` Contract (`packages/providers`)
No hardcoded Claude defaults and no vendor-specific branches in the orchestrator:

```ts
export interface ProviderDriver {
  readonly id: string;                 // e.g. "openai", "anthropic", "google", "ollama", "bedrock", "claude-cli", "codex-cli", "acp"
  readonly kind: 'direct' | 'harness';
  probe(ctx: ProbeContext): Promise<ProviderCapabilityReport>;
  runTurn(ctx: RunContext, req: TurnRequest): AsyncIterable<RunEvent>;
}
```

- **`DirectDriver` (Primary Path):** Drives Counsel OS's own clean multi-step tool loop over Vercel AI SDK. Works identically across **OpenAI, Anthropic, Google Gemini, Ollama, LM Studio, OpenRouter, Mistral, Groq, xAI, Azure OpenAI, AWS Bedrock, Google Vertex AI**, and any custom OpenAI-compatible server. Native support for streaming, vision inputs, structured output, cancellation, and mid-turn approval pauses.
- **`HarnessDriver` (Optional Subscription / CLI Path):** Wraps local coding/agent CLIs (Claude CLI, Codex CLI, Gemini CLI / generic ACP) by connecting them back to the run's scoped MCP tool bridge via `RunContext` — zero special-casing inside `engine`.
- **First-Run Detection:** Probes all locally reachable options evenly (local Ollama/LM Studio, Keychain/env API keys, AWS/GCP/Azure profiles, installed CLIs) and never assumes Claude.

### Matter Privacy Gate (Enforced Pre-Dispatch Across Models *and* Connectors)
Every matter has an explicit privacy posture stored in `matter.md` (with a workspace default):

| Posture | Allowed Models | Allowed Connectors |
|---|---|---|
| **`local_only`** ("Keep on my computer") | Loopback local models only (Ollama, LM Studio, llama.cpp) | Local tools only (vault, `.docx`, `.pdf`, local QMD) — **blocks all cloud models, web fetches, and cloud connectors** |
| **`enterprise_only`** | Local + firm-configured enterprise clouds (Azure, Bedrock, Vertex) | Local + firm-approved connectors |
| **`standard`** | Any configured provider | All enabled connectors |

Policy is evaluated **before** any prompt or classifier call runs; violations fail closed with a clear lawyer-readable explanation (never a silent fallback to a cloud provider).

---

## 7. Legal Authority & Third-Party Connectors (`packages/connectors`)

Connectors replace static `knowledge/law/` with **verifiable, live sources** behind one uniform `Connector` interface (supporting built-in connectors, OAuth cloud connectors, and arbitrary external MCP servers):

### Phase-1 Built-In Free Legal & Research Connectors (Enabled Out-of-the-Box)
| Connector | Source | What It Gives the Lawyer |
|---|---|---|
| **eCFR** *(lifted from Gen 3)* | `ecfr.gov` XML API | Exact current federal regulation text + currency date |
| **U.S. Code** *(lifted from Gen 3)* | `uscode.house.gov` | Exact federal statute sections + laws-in-effect marker |
| **CourtListener** *(new)* | Free Law Project REST API | Case law search, opinion text, citation lookup, court & date metadata |
| **SEC EDGAR** *(new)* | `data.sec.gov` / EFTS API | Public company filings & **material contract exhibits (Ex. 10.x)** for real-world precedent clauses |
| **Public Web Fetch** *(lifted from Gen 3)* | SSRF-safe, IP-pinned fetcher | Safe retrieval of cited agency guidance, terms of service, public PDFs/HTML |
| **Web Search** *(new)* | Provider-native web search by default + optional user-configured Brave / Tavily / Exa API key | Current legal developments, state statutes, regulatory enforcement actions (works out-of-the-box with zero extra key) |
| **Headless Browse** *(lifted from `browse/`)* | Local Playwright Chromium | Authenticated data rooms, portals, state corporate registries, evidence screenshots |

Every authority retrieval returns a structured **`AuthorityReceipt`** (source URL, publisher, retrieved-at timestamp, currency marker, and explicit scope limitations) attached to the turn's **Citations & Sources** sidebar.

### Cloud Document & External MCP Connectors
- **Google Drive** & **Microsoft 365 (OneDrive / SharePoint):** Simple desktop OAuth sign-in (loopback callback) to browse, import, and export `.docx`/`.pdf` drafts into matters without manual download/re-upload.
- **Generic External MCP Client:** One-click connect for any local or remote MCP server (e.g., **QMD**, Slack, Gmail, iManage/NetDocuments, future Westlaw/Lexis MCPs), inheriting the matter's privacy policy and optional `supervised` approval gate.

---

## 8. First-Class Public MCP Server (`packages/mcp-server`)

Any external AI client (T3 Code, Cursor, Codex, Claude Code, Gemini CLI, Claude Desktop) can use Counsel OS via:
```sh
counsel-os mcp --vault ~/Documents/Counsel\ OS
# or connect to the running daemon over Streamable HTTP: http://127.0.0.1:<port>/mcp
```

Exposes all three MCP primitives:
- **Tools:** `vault_search`, `vault_read`, `matter_write`, `propose_update`, `docx_read`, `docx_apply_redlines`, `docx_compare`, `docx_diff_rounds`, `docx_check`, `pdf_read`, `docket_sweep`, `authority_lookup` (eCFR / USC / CourtListener / EDGAR), `counsel_delegate` (runs a routed sub-task inside Counsel OS's engine).
- **Resources:** `counsel://practice`, `counsel://matters`, `counsel://matters/{id}`, `counsel://counterparties/{id}`, `counsel://library/{id}`.
- **Prompts:** `review-contract`, `redline-document`, `assess-compliance`, `triage-nda`, `docket-sweep`.

When the Electron app / daemon is running, proposals created by external agents via MCP appear **live** in Counsel OS's Review Slips queue so the lawyer reviews and approves them in one place.

---

## 9. Repository & Git Cutover Strategy (`github.com/eigenlegal/counsel-os`)

To rebuild cleanly while preserving the exact GitHub URL, stars, issues, PRs, releases, and existing Claude marketplace users:

1. **Sync & Freeze `v1`:**
   ```bash
   git pull origin main
   git branch v1 origin/main
   git push -u origin v1
   ```
   `main` stays untouched (serving existing Claude marketplace users) while v2 is built.
2. **Create `v2` Branch in a Dedicated Worktree:**
   ```bash
   git worktree add .worktrees/v2 -b v2 origin/main
   ```
   Use `git mv` when lifting `runtime/src/docx/` → `packages/documents/src/docx/`, `browse/` → `packages/connectors/src/browse/`, and Gen 3's authority/web/PDF modules so `git log --follow` retains full history.
3. **CI on `v2`:** Add clean Bun workspace typecheck, unit tests, Electron smoke test, and eval self-test workflows on `v2`.
4. **Cutover to `main` & Legacy Claude Plugin Retirement Plan:**
   - Merge `v2` → `main` cleanly (no force-push) and tag `v2.0.0`.
   - **Retire the Claude plugin completely on `main`** (remove `.claude-plugin/`, `skills/`, `primitives/`, `knowledge/law/`).
   - Before cutover, publish a final `v1` maintenance release on the `v1` branch with a clear notice in `README.md` and `/counsel-os:update` directing legacy Claude Code / Cowork users to:
     1. Download the Counsel OS v2 Electron desktop app (which imports existing vaults/matters cleanly), OR
     2. Connect Claude Code / Claude Desktop to `counsel-os mcp`, OR
     3. Pin to the frozen `v1` branch if they wish to stay on the legacy plugin.

---

## 10. Phased Build Plan

| Phase | Milestone | Concrete Deliverables & Exit Gate |
|---|---|---|
| **Phase 0** | **Workspace Scaffold & Asset Lift** | Freeze `v1`, create `v2` worktree, set up Bun workspace (`packages/*`, `apps/*`), lift `packages/documents` (`.docx` + `.pdf` + images), `packages/platform` (Keychain + atomic writes), and Gen 3's eCFR/USC/public-web fetchers with all existing unit tests green. |
| **Phase 1** | **Storage, Engine & Providers** | Implement `@counsel-os/contracts`, `@counsel-os/storage` (plain files + SQLite WAL/FTS5), host-agnostic `@counsel-os/methodology`, unified `@counsel-os/providers` (Direct + Harness + neutral probe), and event-sourced `@counsel-os/engine` (runs, approvals, `local_only` policy). Verified via CLI & integration tests. |
| **Phase 2** | **Daemon, MCP Server & Built-in Connectors** | Build `apps/daemon` (Hono + WS RPC + Streamable HTTP MCP), `@counsel-os/mcp-server` (Tools + Resources + Prompts), and complete built-in connectors (CourtListener, SEC EDGAR, Web Search, `browse`). Exit gate: usable end-to-end from CLI and from T3 Code / Cursor / Codex via MCP. |
| **Phase 3** | **Electron Desktop App & Document Studio** | Build `apps/desktop` (Electron shell, native installers, "Open in Word", auto-updater) + `apps/web` (3-pane Lawyer Workbench: Matters rail, Chat + Review Slips, inline Document/Redline Studio, zero-terminal onboarding, Model/Privacy controls). Exit gate: non-technical lawyer can install `.dmg`/`.exe`, drop a `.docx`, review redlines inline, approve a playbook update, and open in Word. |
| **Phase 4** | **Cloud Connectors, Sub-Runs & Cutover** | Add external MCP Client manager + Google Drive & Microsoft 365 OAuth connectors, parallel batch NDA/document sub-runs, and eval scoreboard UI. Merge `v2` → `main` and publish signed Mac + Windows releases. |
