# Clean-Machine macOS Acceptance Checklist (Counsel OS v2)

Status: **pending first signed dry-run** on a clean macOS machine or fresh macOS user account with no prior Counsel OS workspace, Bun installation, or developer tools.

Use **only synthetic practice notes and synthetic documents**. Never point a test run at a real client or matter directory.

**Build Record:**
- Source commit SHA:
- Workflow run URL:
- Desktop version:
- DMG SHA-256 (`arm64` / `x64`):
- Signing identity & Team ID:
- macOS version & CPU:
- Tester & date:

Record **pass / fail / not tested** for every step below.

---

## 1. Gatekeeper, Signature & Installation

1. **Checksum & Quarantine:** Download the signed `.dmg` via Safari/Chrome (so macOS sets `com.apple.quarantine`). Verify `shasum -a 256` matches `SHA256SUMS.txt`.
2. **Gatekeeper Trust:** Double-click the `.dmg`, drag **Counsel OS** to `/Applications`, eject the `.dmg`, and open `/Applications/Counsel OS.app`. Confirm macOS Gatekeeper opens the app cleanly without any "unidentified developer" warning. Do not disable Gatekeeper.
3. **Zero Dev-Tool Dependency:** Confirm the app launches, displays the branded Counsel OS book icon in Finder/Dock, shows the native Counsel OS menu bar (no Electron "Learn More" links or DevTools), and starts the bundled local daemon without Bun, Node, or Homebrew on `PATH`.

## 2. Offline / Zero-Key Workbench & Word Redline Flow

4. **Sample Mutual NDA Demo:** From the clean synthetic workspace, create the built-in **Sample Mutual NDA** demo matter. Confirm the pre-built tracked-changes redline renders in Preview Studio and opens cleanly in Microsoft Word with native tracked insertions, deletions, and margin comments intact while leaving the original `.docx` unchanged.
5. **PDF Extraction (Bundled CMaps & Fonts):** Import a synthetic PDF (including standard PostScript fonts or non-ASCII text) into a synthetic matter and confirm extraction succeeds with zero missing-resource errors.
6. **File Association & External Open:** Double-click or Finder-open a synthetic `.docx` / `.pdf` with Counsel OS and confirm it stages cleanly into the active window.

## 3. Privacy Enforcement, Touch ID & Native macOS Voice

7. **Per-Matter Privacy (`Local Only`) + Touch ID:** Create a synthetic matter marked **Keep on My Computer (Local Only)**. Verify cloud providers are blocked from accessing it, and confirm toggling or overriding with macOS Touch ID displays the native Touch ID prompt and respects cancellation.
8. **On-Device macOS Voice Dictation (`counsel-voice`):** Click dictation in the composer. Confirm macOS attributes the **Microphone** and **Speech Recognition** TCC prompts to **Counsel OS** under hardened runtime, transcribes speech locally, and stops cleanly on cancel, page reload, or app quit.
9. **Provider Keychain Storage:** Configure a test API key (or local Ollama/LM Studio) in Settings, confirm it saves to macOS Keychain under `counsel-os/<provider>` (not plaintext inside the workspace), and survives app restart.

## 4. Workspace Switching & Zero-Orphan Lifecycle

10. **Switch Workspace:** Use **File → Switch Workspace…** (`⌘⇧O`) to select a second fresh temp directory, confirm the new daemon starts cleanly and the previous daemon exits, then switch back.
11. **Clean Quit & Zero Orphans:** Press `⌘Q` to quit Counsel OS. Run `pgrep -fl counsel-os` and `pgrep -fl counsel-voice` in Terminal and confirm **zero** background processes remain.

---

## Sign-Off

Attach the filled record above plus any observed issues before promoting a Draft Release to `Latest`. Do not publish logs, screenshots, or databases containing real client data or credentials.
