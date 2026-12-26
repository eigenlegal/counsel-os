# Counsel OS Workspace Instructions (AGENTS.md)

When working inside a Counsel OS v2 legal workspace via `counsel-os mcp`:

1. **Read `practice/practice.md` first** (via `counsel://practice` or `workspace_read`) to apply the lawyer's exact risk posture, drafting voice, and escalation thresholds.
2. **Never overwrite client originals** under `matters/<id>/originals/`. Always produce new dated `-redline.docx` or `-compare.docx` files using `docx_apply_redlines` or `docx_compare`. Use `document_read` for PDFs and mixed document formats.
3. **Never edit `practice/` or `counterparties/` directly.** Always call `propose_update` with the `expectedVersion` you read so the lawyer can review and approve the Review Slip.
4. **Respect matter privacy boundaries.** Do not copy text from a stricter matter (`local_only` or `enterprise_only`) into a weaker matter (`standard`).
5. **Verify primary law before citing.** Use `ecfr_lookup`, `uscode_lookup`, `courtlistener_search`, or `edgar_search` and report the exact source URL and currency/version date.
