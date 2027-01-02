# Counsel OS v2 — Signed macOS `.dmg` Release Checklist

One-page founder checklist for cutting a signed, notarized macOS (`arm64` + `x64`) v2 desktop release via [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml). For full architecture and Windows signing details, see [`docs/desktop-release.md`](./desktop-release.md) and [`docs/desktop-manual-acceptance.md`](./desktop-manual-acceptance.md).

---

## 1. GitHub Environment & Secrets (`desktop-release`)

Configure a protected GitHub Environment named **`desktop-release`** (required founder reviewer; deployment branches/tags restricted to `main` and `v2.*`):

| Scope | Name | Purpose |
|---|---|---|
| Env Secret | `CSC_LINK` | Base64 `.p12` export of `Developer ID Application: Eigen Software LLC (<TEAM_ID>)` |
| Env Secret | `CSC_KEY_PASSWORD` | `.p12` export passphrase |
| Env Secret | `APPLE_API_KEY_P8_BASE64` | Base64 App Store Connect `.p8` key (recommended notarization mode) |
| Env Secret | `APPLE_API_KEY_ID` | 10-character App Store Connect Key ID |
| Env Secret | `APPLE_API_ISSUER` | App Store Connect Issuer UUID |
| Env Var *(optional)* | `CSC_NAME` | `Eigen Software LLC (<TEAM_ID>)` to pin signing identity |

*(Fallback if not using an App Store Connect API Key: set `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` instead of `APPLE_API_KEY_*`.)*

---

## 2. Pre-Release Verification & Dry-Run

1. **Local checks (synthetic workspace only, no signing secrets required):**
   ```bash
   bun run version:check
   bun run notices:check
   bun run typecheck
   bun run --cwd apps/web build
   bun run --cwd apps/desktop build
   bun run --cwd apps/desktop build:daemon
   bun test packages/*/src apps/*/src scripts
   ```
2. **Optional local unsigned macOS packaging dry-run:**
   ```bash
   bun run --cwd apps/desktop build:voice:mac
   bun run --cwd apps/desktop build:daemon:mac
   CSC_IDENTITY_AUTO_DISCOVERY=false bun run --cwd apps/desktop electron-builder --mac --arm64 -c.mac.notarize=false
   bun apps/desktop/scripts/smoke-packaged-app.ts "apps/desktop/release/mac-arm64/Counsel OS.app"
   rm -rf apps/desktop/release
   ```
3. **Signed GitHub Actions dry-run (no public release created):**
   - Open **Actions → Desktop Release (Signed & Notarized) → Run workflow** on `main` with `dry_run: true`, `tag: ""`, `build_windows: false`.
   - Approve the `desktop-release` environment gate.
   - Confirm the workflow passes `codesign --verify --deep --strict`, `spctl --assess --type exec`, `xcrun notarytool submit --wait`, `xcrun stapler validate`, `spctl --assess --type open`, and `smoke-packaged-app.ts`.
   - Download the signed `arm64` `.dmg` artifact and run [`docs/desktop-manual-acceptance.md`](./desktop-manual-acceptance.md) on a clean macOS user account (synthetic documents only).

---

## 3. Version Bump & Tag Commands (Founder Gate)

1. **Merge version-bump PR to `main`** (updates all 19 workspace `package.json` files and TS version literals):
   ```bash
   bun scripts/bump-version.ts 2.0.0
   bun install
   bun run version:check
   bun run notices:check
   bun run typecheck
   bun test packages/*/src apps/*/src scripts
   ```
2. **Push the release tag** (triggers `desktop-release.yml` and stages a **Draft** GitHub Release):
   ```bash
   git checkout main && git pull --ff-only origin main
   git tag v2.0.0
   git push origin v2.0.0
   ```
   Approve the `desktop-release` environment gate in GitHub Actions.

---

## 4. Publish Verification Checklist

Before clicking **Publish release** on the staged Draft GitHub Release:

- [ ] All 4 macOS artifacts + `SHA256SUMS.txt` are attached: `Counsel-OS-<ver>-mac-arm64.dmg`, `Counsel-OS-<ver>-mac-x64.dmg`, `Counsel-OS-<ver>-mac-arm64.zip`, `Counsel-OS-<ver>-mac-x64.zip`.
- [ ] `shasum -a 256 -c SHA256SUMS.txt --ignore-missing` passes on downloaded `.dmg` files.
- [ ] Both `.dmg` installers open cleanly under macOS Gatekeeper (with `com.apple.quarantine` intact) and pass clean-machine launch, Word `.docx` redline, PDF extraction, `Local Only` privacy enforcement, Touch ID, and clean quit (`pgrep -fl counsel-os` returns nothing).
- [ ] Release notes include SHA-256 verification command, legacy `v1-final` migration link (`docs/migration/v1-to-v2-cutover.md`), "not legal advice" disclaimer, and `Eigen Software LLC` MIT license notice.
- [ ] Update the legacy `v1-final` GitHub Release description with the v2 migration pointer, then publish the Draft release as **Latest**.
