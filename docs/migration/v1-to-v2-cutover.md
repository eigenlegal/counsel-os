# Counsel OS v1 → v2 Cutover & Legacy Claude Plugin Retirement Plan

Counsel OS v2 replaces the v1 Claude Code plugin (`.claude-plugin/`, `.claude/`, `skills/`, `commands/`, `hooks/`, static `knowledge/law/` folders, and the prototype Swift wrapper) with a clean, provider-agnostic desktop workbench (`apps/desktop` + `apps/web` + `apps/daemon`), unified CLI (`apps/cli`), and open MCP server (`packages/mcp-server`).

This guide explains how we preserve the existing `github.com/eigenlegal/counsel-os` repository, retire the v1 Claude plugin cleanly, and migrate existing v1 users onto v2.

---

## 1. Repository & Branch Strategy (Zero Broken URLs)

- **`v1` branch (frozen archive):** Anchored at the final v1 commit (`c4f40f1f`) so existing v1 Claude plugin installations and links remain accessible for reference and rollback.
- **`v2` branch (clean-sheet v2):** Built with full `git mv` history preserved for the pure-TS `.docx` OOXML engine, PDF.js extractor, authority fetchers, and browse daemon.
- **`main` cutover sequence (execute when ready to release v2):**
  1. Push the frozen `v1` branch and create an annotated tag `v1-final` on `origin`.
  2. Push `v2` and verify GitHub Actions CI (`Typecheck, Build & Test`) is green.
  3. Open a release PR from `v2` → `main` (or fast-forward / merge with release notes) and tag `v2.0.0`.
  4. Publish signed macOS (`.dmg`) and Windows (`.exe`) desktop installers via `apps/desktop` (`electron-builder`) on GitHub Releases.

---

## 2. Retiring the Legacy Claude Code Plugin

For users currently running Counsel OS v1 inside Claude Code:

1. **Remove the legacy plugin registration** in Claude Code:
   - Uninstall or remove `counsel-os` from `~/.claude/plugins/` (or `.claude/settings.json` hooks/plugins).
2. **Switch to one of two v2 options:**
   - **Recommended for lawyers:** Install the **Counsel OS v2 Desktop App** (double-click installer, connect OpenAI, Anthropic, Google Gemini, local Ollama/LM Studio, or firm Azure/Bedrock/Vertex accounts).
   - **For Claude Code / Cursor / Codex / Windsurf users:** Register the provider-agnostic v2 MCP server (`counsel-os mcp --workspace "/path/to/Counsel OS"`). See [`adapters/agent-skills/SKILL.md`](../../adapters/agent-skills/SKILL.md).

---

## 3. Migrating an Existing v1 Workspace to v2

Counsel OS v2 uses plain Markdown and `.docx` files on disk — no proprietary database lock-in.

| v1 Path | v2 Path | Migration Action |
|---|---|---|
| `matters/<id>/` | `matters/<id>/` | **Copy as-is.** v2 automatically reads `matter.md` frontmatter (`stays_local: true`, `deadlines:`), `originals/`, and existing redlines. |
| `knowledge/context.md`, `knowledge/voice.md`, `knowledge/playbooks/*.md` | `practice/practice.md` (and optional `practice/library/*.md`) | Concatenate your firm context, drafting voice, and active playbook positions into `practice/practice.md` (editable directly in the **Your Practice** screen). |
| `knowledge/counterparties/*.md` | `counterparties/*.md` | **Copy as-is.** Protected by Review Slip approvals. |
| `knowledge/law/*` (26 static law folders) | **Retired** | Replaced by live primary-law connectors (`eCFR`, `U.S. Code`, `CourtListener`, `SEC EDGAR`) and optional external MCP / web search. Copy any custom firm memos you wrote into `practice/library/`. |
| `.counsel-os/` or old vault `.sqlite` cache | `.counsel/state.db` | Do not copy old cache databases — v2 rebuilds `.counsel/state.db` automatically from your Markdown and `.docx` files on startup. |

### Automated Folder Check After Migration

```bash
counsel-os docket --workspace "/path/to/Counsel OS"
counsel-os providers
```

Verify that:
- Every active matter with `stays_local: true` shows the **Local** badge in the desktop sidebar.
- All upcoming deadlines appear in **Deadlines & Docket** with `malformed: 0`.
- Your preferred AI provider is connected and saved in your OS Keychain.

---

## 4. Cutover Readiness Checklist

- [ ] `v1` branch and `v1-final` tag pushed to `origin`
- [ ] All 13 workspace packages pass `bun run typecheck`
- [ ] Web workbench (`apps/web`), Electron main/preload (`apps/desktop`), and standalone daemon binary (`apps/desktop/dist/bin/counsel-os`) build cleanly
- [ ] Full test suite passes (including Electron launch/connect/quit smoke test and Finder-PATH packaged daemon test)
- [ ] macOS notarization / Windows Authenticode signing configured for `electron-builder`
- [ ] Release notes published announcing v1 Claude plugin retirement and v2 Desktop + MCP availability
