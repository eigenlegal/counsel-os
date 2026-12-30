import { extname, isAbsolute, resolve } from 'node:path';

export const ALLOWED_EXTERNAL_OPEN_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);

function isAbsoluteAnyPlatform(filePath: string): boolean {
  return isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath) || /^\\\\/.test(filePath);
}

/**
 * Extracts supported external document paths from `process.argv` or
 * Electron's `second-instance` `commandLine` (used for Windows/Linux file
 * associations where macOS's `open-file` event does not fire).
 *
 * When `workingDirectory` is provided (from `second-instance`), relative paths
 * are resolved against that directory rather than the first instance's cwd.
 */
export function extractExternalFileArgs(
  argv: readonly string[],
  isPackaged: boolean,
  workingDirectory?: string,
): string[] {
  // Packaged apps receive `[exe, ...args]`; unpacked `electron <appDir> ...args` has an extra entry.
  const startIndex = isPackaged ? 1 : 2;
  const cwd = workingDirectory?.trim() || undefined;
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
      files.push(cwd && !isAbsoluteAnyPlatform(raw) ? resolve(cwd, raw) : raw);
    }
  }
  return files;
}
