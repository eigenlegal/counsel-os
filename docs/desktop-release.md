# Counsel OS v2 Desktop Release & Signing Runbook

Counsel OS v2 packages `apps/desktop` (Electron 35 + `electron-builder` 26), `apps/web`, the compiled standalone `counsel-os` daemon binary (Bun `1.3.14`), `pdfjs-dist` CMaps & standard fonts, and the macOS on-device `counsel-voice` helper into signed installers via `.github/workflows/desktop-release.yml`.

---

## 1. GitHub Environment Provisioning (`desktop-release`)

Create a protected GitHub Environment named **`desktop-release`** in `eigenlegal/counsel-os` → **Settings → Environments**:

- **Required reviewers:** Maintainer / founder approval required before any signing job executes.
- **Deployment branches & tags:** Restrict to `main` and tags matching `v2.*`. Never expose signing secrets to `pull_request` or `.github/workflows/ci.yml`.

### A. macOS Developer ID Signing & Apple Notarization (Required)

`electron-builder` (`@electron/osx-sign` + `@electron/notarize`) signs all nested Mach-O binaries (`Contents/Resources/bin/counsel-os` and `counsel-voice`) with hardened runtime and notarizes the `.app`, and the workflow additionally notarizes and staples each outer `.dmg`.

**Environment Secrets (Recommended — App Store Connect API Key):**

| Secret | Value |
|---|---|
| `CSC_LINK` | Base64-encoded `.p12` export of `Developer ID Application: Eigen Software LLC (<TEAM_ID>)` |
| `CSC_KEY_PASSWORD` | `.p12` export passphrase |
| `APPLE_API_KEY_P8_BASE64` | Base64-encoded App Store Connect `.p8` private key |
| `APPLE_API_KEY_ID` | 10-character App Store Connect Key ID |
| `APPLE_API_ISSUER` | App Store Connect Issuer UUID |

**Optional Environment Variable:**
- `CSC_NAME` = `Eigen Software LLC (<TEAM_ID>)` (pins the exact signing certificate).

*(Fallback if not using an App Store Connect API Key: replace `APPLE_API_KEY_*` with `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`.)*

### B. Windows Authenticode Signing (Optional / v2.0.1+)

The Windows job is gated behind `inputs.build_windows: true` (manual dispatch) or `vars.WIN_SIGNING_ENABLED == 'true'` (on `v2.*` tags).

> **Important (`WIN_SIGNING_ENABLED` scope):** Because GitHub Actions evaluates job-level `if:` conditions **before** entering the `desktop-release` environment, `WIN_SIGNING_ENABLED=true` MUST be configured as a **Repository variable** (**Settings → Secrets and variables → Actions → Variables**), not an Environment variable inside `desktop-release`. All signing secrets and Azure signing variables below stay scoped to the `desktop-release` Environment.

- **Option A (Recommended — Microsoft Azure Trusted Signing):**
  - `desktop-release` Environment Secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`
  - `desktop-release` Environment Variables: `AZURE_SIGN_ENDPOINT`, `AZURE_SIGN_ACCOUNT`, `AZURE_SIGN_PROFILE`
  - **Repository Variable:** `WIN_SIGNING_ENABLED=true`
- **Option B (Standard `.pfx` Authenticode Certificate):**
  - `desktop-release` Environment Secrets: `WIN_CSC_LINK` (base64 `.pfx`), `WIN_CSC_KEY_PASSWORD`
  - **Repository Variable:** `WIN_SIGNING_ENABLED=true`

> **Windows Security Note:** On macOS, API keys and OAuth tokens are stored in the login Keychain (`security`); on Linux, `libsecret` (`secret-tool`) is used when available. On Windows, `packages/platform/src/secrets.ts` currently falls back to `<counselHome>/secrets.json` (unencrypted on NTFS). Disclose this clearly or integrate Windows DPAPI / Electron `safeStorage` before Windows GA.

---

## 2. Dry-Run Qualification & Entitlement Check

Before tagging `v2.0.0`:

1. Trigger **Desktop Release (Signed & Notarized)** via **Actions → Run workflow** on `main` with `dry_run: true`.
2. Approve the `desktop-release` environment gate.
3. Confirm the workflow passes:
   - `codesign --verify --deep --strict --verbose=2` on both `.app` bundles and nested `counsel-os` / `counsel-voice`
   - `spctl --assess --type exec -vv` on both `.app` bundles
   - `xcrun notarytool submit --wait`, `xcrun stapler staple`, `xcrun stapler validate`, and `spctl --assess --type open` on both `.dmg` files
   - Packaged `.app` live smoke test (`apps/desktop/scripts/smoke-packaged-app.ts`)
4. Download the signed `arm64` DMG from workflow artifacts and complete the clean-machine Mac checklist in [`docs/desktop-manual-acceptance.md`](./desktop-manual-acceptance.md).
5. *(Hardening check)* Verify whether `com.apple.security.cs.disable-library-validation` in `apps/desktop/build/entitlements.mac*.plist` can be removed on the signed build while keeping Electron + compiled Bun daemon + `counsel-voice` healthy.

---

## 3. Cutting `v2.0.0` & Retiring `v1-final`

1. **Version bump PR:**
   ```bash
   bun scripts/bump-version.ts 2.0.0
   bun install
   bun run version:check
   bun run typecheck
   bun run --cwd apps/web build && bun run --cwd apps/desktop build && bun run --cwd apps/desktop build:daemon
   bun test packages/*/src apps/*/src scripts
   ```
   Open and merge the version-bump PR to `main`.
2. **Tag & stage Draft Release:** Push the release tag (`git tag v2.0.0 && git push origin v2.0.0`) — this is the recommended release path. The workflow runs on `macos-26` (Apple Silicon), fails fast before signing unless the release tag matches `v<package.json version>` and `bun run notices:check` passes, builds, signs, notarizes, verifies, generates `SHA256SUMS.txt`, and creates a **Draft** GitHub Release.
   *(Note: If you instead trigger `desktop-release.yml` manually with `dry_run: false` and `tag: v2.0.0` before the tag exists, publishing the resulting Draft Release causes GitHub to create tag `v2.0.0`, which matches `on.push.tags: v2.*` and starts a second workflow run. That second run exits safely with "Release already exists" without altering the published release; pushing the tag directly avoids the duplicate run.)*
3. **Update `v1-final` Release Body (Founder action):** Replace the legacy `v1-final` release notes with a clear retirement notice pointing users to `docs/migration/v1-to-v2-cutover.md` and `v2.0.0`.
4. **Publish:** Review the Draft `v2.0.0` GitHub Release (artifacts, checksums, v1 retirement notice, "not legal advice" disclaimer, Eigen Software LLC MIT copyright) and click **Publish release** (marked as `Latest`).

---

## 4. Bundled Redistribution Notices & Updates Disclosure

- Every packaged app bundles `LICENSE` and `apps/desktop/notices/THIRD-PARTY-NOTICES.txt` inside `Contents/Resources/notices/`, alongside Electron's `LICENSES.chromium.html`.
- `THIRD-PARTY-NOTICES.txt` is generated deterministically from the exact compiler input graphs (`bun run --cwd apps/desktop build:notices`) and verified in CI (`bun run notices:check`). It includes verbatim copyright and license notices for every bundled direct and transitive npm package (including `pdfjs-dist` CMap and Foxit/Liberation font notices), vendored verbatim upstream notices for every Bun `1.3.14` statically linked native library and embedded JavaScript polyfill / `react-refresh` package (`apps/desktop/notices/bun-1.3.14-linked-notices.txt`), explicit permissive elections (`zstd` BSD-3-Clause, `picohttp` MIT), and full verbatim GNU LGPL-2.0, GNU LGPL-2.1, and Apache-2.0 texts with relinking instructions.
- Automatic in-app updates (`electron-updater`) are deferred to `v2.0.1`; `v2.0.0` users update by downloading signed releases from GitHub Releases.
