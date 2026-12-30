import { extname } from 'node:path';

export const ALLOWED_EXTERNAL_OPEN_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);

/**
 * Extracts supported external document paths from `process.argv` or
 * Electron's `second-instance` `commandLine` (used for Windows/Linux file
 * associations where macOS's `open-file` event does not fire).
 */
export function extractExternalFileArgs(argv: readonly string[], isPackaged: boolean): string[] {
  // Packaged apps receive `[exe, ...args]`; unpacked `electron <appDir> ...args` has an extra entry.
  const startIndex = isPackaged ? 1 : 2;
  const files: string[] = [];
  let afterDoubleDash = false;
  for (let i = startIndex; i < argv.length; i++) {
    const raw = argv[i]?.trim();
    if (!raw) continue;
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && raw.startsWith('-')) continue;
    const ext = extname(raw).toLowerCase();
    if (ALLOWED_EXTERNAL_OPEN_EXTS.has(ext)) {
      files.push(raw);
    }
  }
  return files;
}
