import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { normalizeWorkspacePath, writeFileAtomic } from '@counsel-os/platform';

export class WorkspaceConflictError extends Error {
  readonly code = 'workspace_conflict';
  constructor(
    readonly path: string,
    readonly expected: string | null,
    readonly actual: string | null,
  ) {
    super(`workspace conflict on ${path}: expected ${expected ?? 'absent'}, found ${actual ?? 'absent'}`);
    this.name = 'WorkspaceConflictError';
  }
}

export interface WorkspaceEntry {
  path: string;
  kind: 'file' | 'dir';
  mtimeMs: number;
  size: number;
}

const PROTECTED_PREFIXES = ['practice/', 'counterparties/'];
const RESERVED_SEGMENTS = new Set(['.counsel', '.git', '.obsidian', 'node_modules']);
const JUNK_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** True when `path` is a protected knowledge path requiring approval (`practice/`, `counterparties/`). */
export function isProtectedKnowledgePath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).toLowerCase();
  return PROTECTED_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

/** True when `path` is inside a matter workspace (`matters/...`). */
export function isMatterPath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).toLowerCase();
  return normalized.startsWith('matters/');
}

/** True for filenames skipped during workspace walks and listings. */
export function isSkippedName(name: string): boolean {
  return JUNK_NAMES.has(name) || RESERVED_SEGMENTS.has(name) || name.startsWith('._');
}

export function parseFrontmatter(text: string): { frontmatter: Record<string, string>; body: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { frontmatter: {}, body: normalized };
  const close = normalized.indexOf('\n---\n', 4);
  const closeEof = close === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : -1;
  const end = close !== -1 ? close : closeEof;
  if (end === -1) return { frontmatter: {}, body: normalized };
  const raw = normalized.slice(4, end);
  const body = close !== -1 ? normalized.slice(close + 5) : '';
  const frontmatter: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m) frontmatter[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { frontmatter, body };
}

/**
 * Plain-file workspace store. Everything the lawyer owns lives as ordinary files
 * under `root` (`practice/`, `counterparties/`, `matters/`). Every path passes
 * strict normalization and symlink/reserved-directory guards.
 */
export class WorkspaceStore {
  readonly root: string;

  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.root = realpathSync(root);
  }

  /** Ensures standard v2 workspace folders and starter `practice/practice.md` exist. */
  ensureLayout(): void {
    for (const sub of ['practice/library', 'practice/authorities', 'counterparties', 'matters', '.counsel/backups']) {
      mkdirSync(join(this.root, sub), { recursive: true });
    }
    const practiceFile = join(this.root, 'practice/practice.md');
    if (!existsSync(practiceFile)) {
      writeFileAtomic(
        practiceFile,
        `# Your Practice\n\nDescribe your role, organization, risk posture, drafting voice, and standard clause positions here.\n`,
        { mode: 0o600, dirMode: 0o700 },
      );
    }
  }

  /** Resolves a workspace-relative path safely, blocking `.counsel/`, symlinks, and escapes. */
  resolveSafe(relPath: string): { normalized: string; abs: string } {
    const normalized = normalizeWorkspacePath(relPath);
    if (normalized !== '.') {
      const parts = normalized.split('/');
      if (parts.some(seg => RESERVED_SEGMENTS.has(seg.toLowerCase()))) {
        throw new Error(`access denied to reserved path: ${normalized}`);
      }
    }
    const abs = normalized === '.' ? this.root : join(this.root, normalized);
    // Reject symlinks anywhere along the existing portion of the path.
    const segments = normalized === '.' ? [] : normalized.split('/');
    let probe = this.root;
    for (const seg of segments) {
      probe = join(probe, seg);
      if (!existsSync(probe)) break;
      if (lstatSync(probe).isSymbolicLink()) {
        throw new Error(`symlinks are not allowed inside workspace: ${normalized}`);
      }
    }
    return { normalized, abs };
  }

  exists(relPath: string): boolean {
    const { abs } = this.resolveSafe(relPath);
    return existsSync(abs);
  }

  version(relPath: string): string | null {
    const { abs } = this.resolveSafe(relPath);
    if (!existsSync(abs)) return null;
    const st = lstatSync(abs);
    if (!st.isFile()) return null;
    return sha256Bytes(readFileSync(abs));
  }

  readText(relPath: string): string {
    const { abs } = this.resolveSafe(relPath);
    return readFileSync(abs, 'utf8');
  }

  readBytes(relPath: string): Uint8Array {
    const { abs } = this.resolveSafe(relPath);
    return new Uint8Array(readFileSync(abs));
  }

  writeText(relPath: string, content: string, opts: { expectedVersion?: string | null } = {}): string {
    const { normalized, abs } = this.resolveSafe(relPath);
    if (opts.expectedVersion !== undefined) {
      const current = this.version(normalized);
      if (current !== opts.expectedVersion) {
        throw new WorkspaceConflictError(normalized, opts.expectedVersion, current);
      }
    }
    writeFileAtomic(abs, content, { mode: 0o600, dirMode: 0o700 });
    return sha256Text(content);
  }

  /** Writes binary bytes without overwriting an existing file. */
  writeBytesExclusive(relPath: string, bytes: Uint8Array): string {
    const { abs } = this.resolveSafe(relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes, { flag: 'wx' });
    return sha256Bytes(bytes);
  }

  list(relDir = '.'): WorkspaceEntry[] {
    const { abs } = this.resolveSafe(relDir);
    if (!existsSync(abs)) return [];
    const entries: WorkspaceEntry[] = [];
    for (const name of readdirSync(abs)) {
      if (isSkippedName(name)) continue;
      const full = join(abs, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (!st.isFile() && !st.isDirectory()) continue;
      const rel = relative(this.root, full).split(sep).join('/');
      entries.push({
        path: rel,
        kind: st.isDirectory() ? 'dir' : 'file',
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Recursively lists all non-skipped files in the workspace. */
  walkFiles(relDir = '.'): WorkspaceEntry[] {
    const out: WorkspaceEntry[] = [];
    const visit = (dir: string) => {
      for (const entry of this.list(dir)) {
        if (entry.kind === 'dir') visit(entry.path);
        else out.push(entry);
      }
    };
    visit(relDir);
    return out;
  }

  /** Classifies a workspace path by top-level bucket. */
  classifyPath(relPath: string): { kind: 'practice' | 'counterparty' | 'matter' | 'other'; matterId?: string } {
    const normalized = normalizeWorkspacePath(relPath);
    const parts = normalized.split('/');
    if (parts[0] === 'practice') return { kind: 'practice' };
    if (parts[0] === 'counterparties') return { kind: 'counterparty' };
    if (parts[0] === 'matters') {
      const matterId = parts.length >= 2 ? parts[1]!.replace(/\.md$/i, '') : undefined;
      return matterId ? { kind: 'matter', matterId } : { kind: 'matter' };
    }
    return { kind: 'other' };
  }

  /** Supported text extensions for direct markdown/text reads. */
  static isTextFile(relPath: string): boolean {
    return ['.md', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(extname(relPath).toLowerCase());
  }
}
