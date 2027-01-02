# Local Microsoft Word Task-Pane Add-in

Counsel OS ships a local-first Microsoft Word Task-Pane Add-in (`apps/word-addin`) that connects strictly to your local Counsel OS daemon on `127.0.0.1` — with **zero cloud relay**, **per-session origin-pinned authentication**, and **full live per-matter privacy enforcement**.

## Security & Privacy Architecture

1. **Loopback-only transport (`127.0.0.1`):**
   - The daemon binds exclusively to `127.0.0.1`, validates the `Host` header against DNS rebinding, and enforces loopback-only CORS (`127.0.0.1`, `localhost`, `[::1]`).
   - The add-in manifest (`apps/word-addin/manifest.xml`) only permits `https://127.0.0.1:7432` and `https://localhost:7432` in `<AppDomains>`.
   - The task-pane client refuses any non-loopback daemon URL before making a network request.
2. **Scoped per-session Word tokens:**
   - Word connects with a short-lived, revocable bearer token (`cs_word_…`) minted via `word.sessionCreate` and pinned to the add-in's exact loopback origin.
   - Word session tokens are strictly limited to read/Word-action RPCs (`workspace.info`, `matters.list`, `matters.get`, `providers.probe`, `process.list`, `word.*`) and cannot invoke admin endpoints (`vault.update`, `mcp.approve`, `providers.configure`, `/vault/export`, or `/practice` writes).
   - Tokens are stored only in `sessionStorage` and can be revoked immediately via the Disconnect button in the task-pane header.
3. **Live fail-closed privacy enforcement:**
   - The task-pane header displays the active matter selector and live privacy badge (`Local Only`, `Enterprise Cloud Only`, or `Standard`).
   - Before every AI action, the daemon re-reads live matter policy (`matter.md` + `practice/practice.md` when reading the playbook) and verifies provider locality (including live Ollama `/api/show` and loopback attestation checks). If a `Local Only` matter is paired with a cloud provider, both the UI and daemon fail closed.
   - **Mechanical QA** (`Check Defined Terms & Cross-Refs`) runs 100% locally via `@counsel-os/documents` with zero model calls.
4. **Explicit lawyer sign-off before every document edit:**
   - Review findings, fallback clauses, anonymization replacements, and template fills are always previewed first.
   - Nothing mutates your open Word document until you click an explicit apply button, which enables native Word Track Changes (`Word.ChangeTrackingMode.trackAll`) and anchors optional margin comments.

---

## Live Word Actions

- **Review Selection / Full Document:** Analyzes selected text or the full Word body against your active matter context, `practice/practice.md`, or a compiled LawPack. Surfaces verbatim-grounded risk notes, proposed redlines, and margin comments.
- **Explain Clause:** Plain-English breakdown of obligations by party, hidden carve-outs, and verbatim citations.
- **Draft Fallback:** Generates a surgical fallback clause tailored to your party side (`Customer`, `Vendor`, `Buyer`, `Seller`, etc.) and stance (`Balanced`, `Protective`, `Aggressive`), ready for one-click tracked insertion.
- **Check Defined Terms & Cross-Refs (100% Local):** Deterministic mechanical QA for dangling section cross-references, missing exhibits, unused or undefined defined terms, capitalization drift, party name drift, and open `[brackets]`.
- **Anonymize:** Detects PII, party legal names, emails, phones, addresses, IDs, and dates (locally or with optional policy-checked model enhancement), lets you review/uncheck/edit every replacement token, and applies only approved items with Track Changes on.
- **Fill Template:** Scans `[bracketed]` placeholders in Word, resolves values from `matter.md` and optional term sheet notes without inventing missing facts, and populates only lawyer-approved fills.

---

## Local Sideload Setup (macOS Word)

Microsoft Word requires HTTPS even for loopback add-ins. The included helper script generates a local-only self-signed certificate for `127.0.0.1` / `localhost` under `~/.counsel-os/word-addin-certs/` (never committed to git) and installs the manifest into Word's local `wef` folder.

1. **Generate the local loopback certificate and install the manifest:**
   ```bash
   bun run --cwd apps/word-addin sideload -- --install --port 7432
   ```
2. **Trust the local loopback certificate once in your macOS login Keychain:**
   ```bash
   security add-trusted-cert -d -r trustRoot -k ~/Library/Keychains/login.keychain-db ~/.counsel-os/word-addin-certs/loopback-cert.pem
   ```
3. **Start the local Counsel OS daemon over loopback HTTPS and mint a Word session token:**
   ```bash
   bun run --cwd apps/word-addin sideload -- --serve --port 7432 --workspace "/path/to/your/workspace"
   ```
   Copy the printed `Word Session Token` (`cs_word_…`).
4. **Open Microsoft Word:**
   - Restart Word if it was already open.
   - Open a `.docx` file and choose **Home → Add-ins → My Add-ins → Counsel OS** (or click **Open Counsel OS** on the Home ribbon).
   - Paste your `Word Session Token` into the task pane and click **Connect Locally**.

To remove the macOS sideloaded manifest at any time:
```bash
bun run --cwd apps/word-addin sideload -- --uninstall
```

---

## Local Sideload Setup (Windows Word)

1. **Generate the local loopback certificate and stage the manifest:**
   ```powershell
   bun run --cwd apps/word-addin sideload -- --install --port 7432
   ```
   This writes the rendered manifest to `%USERPROFILE%\.counsel-os\word-addin-certs\catalog\counsel-os-word-addin.xml`.
2. **Trust the local loopback certificate once in your Windows CurrentUser Root store (PowerShell):**
   ```powershell
   Import-Certificate -FilePath "$env:USERPROFILE\.counsel-os\word-addin-certs\loopback-cert.pem" -CertStoreLocation Cert:\CurrentUser\Root
   ```
3. **Register the local folder as a Trusted Add-in Catalog in Word:**
   - Open Word → **File → Options → Trust Center → Trust Center Settings → Trusted Add-in Catalogs**.
   - Share the `catalog` folder locally (e.g., `\\localhost\counsel-os-word-catalog`), add its UNC path as a catalog URL, check **Show in Menu**, and click **OK**.
   - Restart Word, then open **Insert → My Add-ins → Shared Folder → Counsel OS**.
4. **Start the local daemon over loopback HTTPS:**
   ```powershell
   bun run --cwd apps/word-addin sideload -- --serve --port 7432 --workspace "C:\path\to\your\workspace"
   ```
   Paste the printed `Word Session Token` into the Word task pane.

---

## Manual CLI Serving

You can also start the daemon directly with the CLI:

```bash
bun run --cwd apps/word-addin build
counsel-os serve \
  --workspace "/path/to/your/workspace" \
  --port 7432 \
  --word-addin-dist "./apps/word-addin/dist" \
  --tls-cert "$HOME/.counsel-os/word-addin-certs/loopback-cert.pem" \
  --tls-key "$HOME/.counsel-os/word-addin-certs/loopback-key.pem"
```
