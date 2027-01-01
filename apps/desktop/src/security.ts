import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { parseExternalUrl } from '@counsel-os/contracts';
import { normalizeWorkspacePath } from '@counsel-os/platform';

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

/** Validates that an external link opened via Electron `shell.openExternal` is a plain http(s) address. */
export function isSafeExternalUrl(raw: string): boolean {
  return parseExternalUrl(raw) !== null;
}

export interface ExternalLinkPrompt {
  message: string;
  detail: string;
}

/**
 * Makes the handler for each link that leaves the app. Model output can contain a link, and the main process
 * cannot tell who wrote it, so nothing opens before the user sees the full address and confirms it (M5).
 * A second link is ignored while a prompt is open, so a page cannot stack prompts.
 */
export function createExternalLinkOpener(deps: {
  confirm: (prompt: ExternalLinkPrompt) => Promise<boolean>;
  open: (href: string) => Promise<void>;
}): (raw: string) => Promise<boolean> {
  let prompting = false;
  return async raw => {
    const target = parseExternalUrl(raw);
    if (!target || prompting) return false;
    prompting = true;
    try {
      const confirmed = await deps.confirm({
        message: `Open a link to ${target.host}?`,
        detail: `Counsel OS will open this address in your browser:\n\n${target.href}\n\nOpen it only if you trust the address. A link can send data to the site.`,
      });
      if (!confirmed) return false;
      await deps.open(target.href);
      return true;
    } finally {
      prompting = false;
    }
  };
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
