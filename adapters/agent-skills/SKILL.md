---
name: counsel-os
description: Connect any MCP-capable AI assistant (Codex, Cursor, Windsurf, Claude Code, Gemini CLI) to a local Counsel OS v2 legal workspace for native Word (.docx) redlining, matter memory, docket sweeps, and live primary-law lookups.
---

# Counsel OS v2 — Agent Skill

Counsel OS v2 is a provider-agnostic legal workbench. External AI assistants connect to it over the open **Model Context Protocol (MCP)** using the local `counsel-os mcp` stdio server.

## Quick Setup (Any MCP Host)

Add the following stdio MCP server configuration to your client (Cursor, Codex, Windsurf, Claude Desktop, Claude Code, etc.):

```json
{
  "mcpServers": {
    "counsel-os": {
      "command": "counsel-os",
      "args": ["mcp", "--workspace", "/path/to/your/Counsel OS"]
    }
  }
}
```

### Privacy & Safety Flags

- **Default:** Matters marked `locality: local_only` (`stays_local: true`) and `enterprise_only` are automatically hidden from external cloud MCP hosts across all tools (`workspace_search`, `workspace_read`, `document_read`, `docx_*`, `docket_sweep`) and resources (`counsel://matters`, `counsel://docket`).
- `--read-only`: Exposes only read/analysis/lookup tools and blocks all file mutations.
- `--allow-local-matters`: Only pass when connecting a strictly local model (e.g. Ollama / LM Studio on `127.0.0.1`).

## Key MCP Capabilities

- **Document & Word (.docx) Engine:** `document_read` (`.pdf`, `.docx`, `.md`, `.txt`), `docx_read`, `docx_apply_redlines` (native OOXML tracked changes + margin comments), `docx_compare`, `docx_diff_rounds`, `docx_check` (mechanical QA). Never overwrites originals.
- **Practice & Matter Memory:** `workspace_list`, `workspace_read`, `workspace_search`, `matter_write`, `propose_update` (creates a Review Slip for lawyer approval before touching `practice/practice.md` or `counterparties/`).
- **Docket & Deadlines:** `docket_sweep` and `counsel://docket`.
- **Live Primary Law:** `ecfr_lookup` (eCFR XML), `uscode_lookup` (uscode.house.gov), `courtlistener_search` (Free Law Project v4), `edgar_search` (SEC EDGAR Exhibit 10 precedent), `public_web_fetch`.
- **Methodology & Prompts:** Built-in MCP prompts `review-contract`, `redline-document`, and `docket-sweep`, plus `read_primitive` for on-demand legal workflow primitives (`review`, `redline`, `draft`, `negotiate`, `research`, `diligence`, `triage`, `intake`, `docket`).
