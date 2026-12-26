import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { normalizeWorkspacePath } from '@counsel-os/platform';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:']);
const RESERVED_SEGMENTS = new Set(['.counsel', '.git', '.obsidian', 'node_modules']);
const ALLOWED_DESKTOP_OPEN_EXTENSIONS = new Set([
  '.docx',
  '.doc',
  '.pdf',
  '.md',
  '.txt',
  '.rtf',
  '.odt',
  '.xlsx',
  '.csv',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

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
 * Strictly compares the URL's parsed origin against the active daemon origin
 * (and an optional dev server origin when running unpackaged). Prevents
 * userinfo/prefix bypasses like `http://127.0.0.1:17451@attacker.test/` (H3).
 */
export function isAllowedAppOrigin(targetUrl: string, allowedOrigin: string, devOrigin?: string): boolean {
  try {
    const parsedTarget = new URL(targetUrl);
    const parsedAllowed = new URL(allowedOrigin);
    if (parsedTarget.origin === parsedAllowed.origin) return true;
    if (devOrigin) {
      const parsedDev = new URL(devOrigin);
      if (parsedTarget.origin === parsedDev.origin) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolves a workspace-relative path to an absolute path strictly contained
 * inside `workspaceRoot`, enforcing a safe document extension allowlist,
 * per-segment symlink checks, and reserved directory inode guards before
 * passing to Electron `shell.openPath` (e.g. "Open in Microsoft Word") (M3).
 */
export function resolveSafeDesktopOpenPath(workspaceRoot: string, relPath: string): string {
  const normalized = normalizeWorkspacePath(relPath);
  const parts = normalized.split('/');
  if (parts.some(seg => RESERVED_SEGMENTS.has(seg.normalize('NFKC').toLowerCase()))) {
    throw new Error('Cannot open internal workspace files.');
  }
  const ext = extname(normalized).toLowerCase();
  if (!ALLOWED_DESKTOP_OPEN_EXTENSIONS.has(ext)) {
    throw new Error(`Refusing to open file type "${ext || '(none)'}" externally.`);
  }

  const realRoot = realpathSync(workspaceRoot);
  const reservedInodes: Array<{ dev: number | bigint; ino: number | bigint }> = [];
  for (const name of RESERVED_SEGMENTS) {
    const p = join(realRoot, name);
    if (!existsSync(p)) continue;
    try {
      const st = lstatSync(p);
      reservedInodes.push({ dev: st.dev, ino: st.ino });
    } catch {
      /* skip */
    }
  }

  let probe = realRoot;
  for (const seg of parts) {
    probe = join(probe, seg);
    if (!existsSync(probe)) throw new Error('File does not exist.');
    const st = lstatSync(probe);
    if (st.isSymbolicLink()) throw new Error('Refusing to open symlink.');
    if (reservedInodes.some(r => r.dev === st.dev && r.ino === st.ino)) {
      throw new Error('Cannot open internal workspace files.');
    }
  }

  const finalStat = lstatSync(probe);
  if (!finalStat.isFile()) throw new Error('Target is not a regular file.');
  const realTarget = realpathSync(probe);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error('Path escapes workspace boundary.');
  }
  return realTarget;
}
