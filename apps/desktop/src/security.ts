import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { normalizeWorkspacePath } from '@counsel-os/platform';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:']);

/** Validates that an external link opened via Electron `shell.openExternal` is strictly http(s). */
export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(u.protocol);
  } catch {
    return false;
  }
}

/**
 * Resolves a workspace-relative path to an absolute path strictly contained
 * inside `workspaceRoot`, blocking symlinks, `.counsel/`, and directory escapes
 * before passing to Electron `shell.openPath` (e.g. "Open in Microsoft Word").
 */
export function resolveSafeDesktopOpenPath(workspaceRoot: string, relPath: string): string {
  const normalized = normalizeWorkspacePath(relPath);
  const parts = normalized.split('/');
  if (parts.some(seg => ['.counsel', '.git', '.obsidian', 'node_modules'].includes(seg.normalize('NFKC').toLowerCase()))) {
    throw new Error('Cannot open internal workspace files.');
  }
  const realRoot = realpathSync(workspaceRoot);
  const candidate = join(realRoot, normalized);
  if (!existsSync(candidate)) throw new Error('File does not exist.');
  if (lstatSync(candidate).isSymbolicLink()) throw new Error('Refusing to open symlink.');
  const realTarget = realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error('Path escapes workspace boundary.');
  }
  return realTarget;
}
