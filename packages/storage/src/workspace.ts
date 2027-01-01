import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { normalizeWorkspacePath, writeFileAtomic } from '@counsel-os/platform';

export { normalizeWorkspacePath };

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
const JUNK_NAMES = new Set(['.ds_store', 'thumbs.db']);
const WINDOWS_8_3_RE = /^.{1,6}~\d+(\..+)?$/;

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Canonical case-folded NFKC representation of a filename segment. */
export function foldSegment(segment: string): string {
  return segment.normalize('NFKC').toLowerCase();
}

/** True if a segment is reserved (`.counsel`, `.git`, etc.) under NFKC case-folding. */
export function isReservedSegment(segment: string): boolean {
  return RESERVED_SEGMENTS.has(foldSegment(segment));
}

/** Rejects dangerous cross-platform path segments while preserving valid Unicode names (like NFD "Société", "™", "…"). */
export function assertSafeSegment(segment: string): void {
  if (segment === '' || segment === '.' || segment === '..') return;
  if (segment.includes('\0') || segment.includes(':')) {
    throw new Error(`unsafe filename segment: ${segment}`);
  }
  if (/[. ]$/.test(segment)) {
    throw new Error(`trailing dot or space not allowed in path segment: ${segment}`);
  }
  if (WINDOWS_8_3_RE.test(segment)) {
    throw new Error(`short 8.3 filename segment not allowed: ${segment}`);
  }
  // Block any segment that NFKC-case-folds to a reserved name (e.g. `.coun\u017fel` -> `.counsel`).
  if (isReservedSegment(segment)) {
    throw new Error(`access denied to reserved path segment: ${segment}`);
  }
}

/** True when `path` is a protected knowledge path requiring approval (`practice/`, `counterparties/`). */
export function isProtectedKnowledgePath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).normalize('NFKC').toLowerCase();
  return PROTECTED_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

/** True when `path` is inside a matter workspace (`matters/...`). */
export function isMatterPath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).normalize('NFKC').toLowerCase();
  return normalized.startsWith('matters/');
}

/** True when `path` is inside the internal benchmark directory (`evals/...`). */
export function isEvalPath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).normalize('NFKC').toLowerCase();
  return normalized === 'evals' || normalized.startsWith('evals/');
}

/** True when `path` is inside an internal kernel ledger directory (`kernel/...` or `matters/<id>/kernel/...`). */
export function isKernelPath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path).normalize('NFKC').toLowerCase();
  if (normalized === 'kernel' || normalized.startsWith('kernel/')) return true;
  const parts = normalized.split('/');
  return parts[0] === 'matters' && parts.length >= 3 && parts[2] === 'kernel';
}

/** True for OS metadata junk filenames that are always ignored silently. */
export function isJunkName(name: string): boolean {
  const folded = foldSegment(name);
  return JUNK_NAMES.has(folded) || name.startsWith('._');
}

/** True for filenames skipped during workspace walks and listings. */
export function isSkippedName(name: string): boolean {
  const folded = foldSegment(name);
  return isJunkName(name) || RESERVED_SEGMENTS.has(folded);
}

export interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
  /** True when the text opens a frontmatter block that never closes. */
  unterminated?: true;
}

/**
 * Splits YAML frontmatter from a Markdown body. Ignores a UTF-8 byte order mark and white space after
 * each `---` line: editors add both, and neither can hide a policy key.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const open = /^---[ \t]*\n/.exec(normalized);
  if (!open) return { frontmatter: {}, body: normalized };
  // Start at the newline of the open fence, so an empty block also closes.
  const start = open[0].length;
  const close = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(start - 1));
  if (!close) return { frontmatter: {}, body: normalized, unterminated: true };
  const end = start - 1 + close.index;
  const raw = normalized.slice(start, Math.max(start, end));
  const body = normalized.slice(end + close[0].length);
  try {
    const parsed = Bun.YAML.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body };
    }
  } catch {
    /* fall through to simple key:value extraction */
  }
  const frontmatter: Record<string, unknown> = {};
  for (const line of raw.split('\n')) {
    const m = /^\s*["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/.exec(line);
    if (m) frontmatter[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { frontmatter, body };
}

/**
 * Plain-file workspace store. Everything the lawyer owns lives as ordinary files
 * under `root` (`practice/`, `counterparties/`, `matters/`). Every path passes
 * strict normalization, NFKC Unicode folding checks, inode comparison against
 * reserved directories, and symlink guards.
 */
export class WorkspaceStore {
  readonly root: string;

  constructor(root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.root = realpathSync(root);
  }

  /** Ensures standard v2 workspace folders and starter `practice/practice.md` exist. */
  ensureLayout(): void {
    for (const sub of ['practice/library', 'practice/authorities', 'counterparties', 'matters', '.counsel/backups']) {
      const dir = join(this.root, sub);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* ignore on platforms without POSIX chmod */
      }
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

  /** Returns `(dev, ino)` pairs for all existing reserved directories at workspace root. */
  private reservedInodes(): Array<{ dev: number | bigint; ino: number | bigint }> {
    const out: Array<{ dev: number | bigint; ino: number | bigint }> = [];
    for (const name of RESERVED_SEGMENTS) {
      const p = join(this.root, name);
      if (!existsSync(p)) continue;
      try {
        const st = lstatSync(p);
        out.push({ dev: st.dev, ino: st.ino });
      } catch {
        /* skip */
      }
    }
    return out;
  }

  /** Resolves a workspace-relative path safely, blocking `.counsel/`, Unicode/APFS aliases, symlinks, and escapes. */
  resolveSafe(relPath: string): { normalized: string; abs: string } {
    const normalized = normalizeWorkspacePath(relPath);
    const segments = normalized === '.' ? [] : normalized.split('/');
    for (const seg of segments) {
      assertSafeSegment(seg);
    }
    const abs = normalized === '.' ? this.root : join(this.root, normalized);
    const reserved = this.reservedInodes();

    let probe = this.root;
    for (const seg of segments) {
      probe = join(probe, seg);
      if (!existsSync(probe)) break;
      const st = lstatSync(probe);
      if (st.isSymbolicLink()) {
        throw new Error(`symlinks are not allowed inside workspace: ${normalized}`);
      }
      if (reserved.some(r => r.dev === st.dev && r.ino === st.ino)) {
        throw new Error(`access denied to reserved directory: ${normalized}`);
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

  /** Writes binary bytes without overwriting an existing file (0600 permissions). */
  writeBytesExclusive(relPath: string, bytes: Uint8Array): string {
    const { abs } = this.resolveSafe(relPath);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    writeFileSync(abs, bytes, { flag: 'wx', mode: 0o600 });
    try {
      chmodSync(abs, 0o600);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
    return sha256Bytes(bytes);
  }

  list(relDir = '.', onSkipped?: (badPath: string, reason: string) => void): WorkspaceEntry[] {
    const { normalized, abs } = this.resolveSafe(relDir);
    if (!existsSync(abs)) return [];
    const entries: WorkspaceEntry[] = [];
    const toBadRel = (name: string): string => (normalized === '.' ? name : `${normalized}/${name}`);
    for (const name of readdirSync(abs)) {
      if (isJunkName(name)) continue;
      if (isReservedSegment(name)) {
        // Silently skip the product's own workspace-root `.counsel` internal directory;
        // report reserved names everywhere else (e.g. `node_modules`, `.obsidian`, `.git`,
        // or nested `.counsel` inside a matter) via `onSkipped` so callers never drop them silently.
        if (!(normalized === '.' && foldSegment(name) === '.counsel')) {
          onSkipped?.(toBadRel(name), `reserved path segment: ${name}`);
        }
        continue;
      }
      if (name.includes('\\') || name.includes(':')) {
        onSkipped?.(toBadRel(name), `unsafe filename segment: ${name}`);
        continue;
      }
      try {
        assertSafeSegment(name);
      } catch (err) {
        onSkipped?.(toBadRel(name), err instanceof Error ? err.message : String(err));
        continue;
      }
      const full = join(abs, name);
      let st;
      try {
        st = lstatSync(full);
      } catch (err) {
        onSkipped?.(toBadRel(name), err instanceof Error ? err.message : String(err));
        continue;
      }
      if (st.isSymbolicLink()) {
        onSkipped?.(toBadRel(name), 'symlinks are not allowed inside workspace');
        continue;
      }
      if (!st.isFile() && !st.isDirectory()) {
        onSkipped?.(toBadRel(name), 'unsupported filesystem entry (not a regular file or directory)');
        continue;
      }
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

  /** Recursively lists all non-skipped, safe files in the workspace. */
  walkFiles(relDir = '.', onSkipped?: (badPath: string, reason: string) => void): WorkspaceEntry[] {
    const out: WorkspaceEntry[] = [];
    const visit = (dir: string) => {
      let entries: WorkspaceEntry[];
      try {
        entries = this.list(dir, onSkipped);
      } catch (err) {
        onSkipped?.(dir, err instanceof Error ? err.message : String(err));
        return;
      }
      for (const entry of entries) {
        if (entry.kind === 'dir') visit(entry.path);
        else out.push(entry);
      }
    };
    visit(relDir);
    return out;
  }

  /**
   * Resolves a matter identifier to its canonical on-disk folder name under `matters/`.
   * On case-insensitive filesystems (macOS APFS / Windows NTFS), passing `"M-A"` when
   * `matters/m-a` exists returns `"m-a"` so matter IDs stay consistent across runs and gates.
   */
  resolveCanonicalMatterId(matterId: string): string {
    const trimmed = matterId.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\0]/.test(trimmed)) {
      return trimmed;
    }
    const probe = join(this.root, 'matters', trimmed);
    if (existsSync(probe)) {
      try {
        const native = realpathSync.native(probe);
        const relNative = relative(join(this.root, 'matters'), native);
        if (relNative && !relNative.startsWith('..') && !relNative.includes(sep)) {
          return relNative;
        }
      } catch {
        /* keep trimmed */
      }
      return trimmed;
    }
    const fileProbe = join(this.root, 'matters', `${trimmed}.md`);
    if (existsSync(fileProbe)) {
      try {
        const native = realpathSync.native(fileProbe);
        const relNative = relative(join(this.root, 'matters'), native);
        if (relNative && !relNative.startsWith('..') && !relNative.includes(sep)) {
          return relNative.replace(/\.md$/i, '');
        }
      } catch {
        /* keep trimmed */
      }
    }
    return trimmed;
  }

  /** Classifies a workspace path by top-level bucket, canonicalizing matterId via on-disk realpath + NFKC folding so case-insensitive filesystems (APFS/NTFS) cannot bypass matter isolation. */
  classifyPath(relPath: string): { kind: 'practice' | 'counterparty' | 'matter' | 'other'; matterId?: string } {
    const normalized = normalizeWorkspacePath(relPath);
    const parts = normalized.split('/');
    const top = foldSegment(parts[0] ?? '');
    if (top === 'practice') return { kind: 'practice' };
    if (top === 'counterparties') return { kind: 'counterparty' };
    if (top === 'matters') {
      if (parts.length < 2 || !parts[1]) return { kind: 'matter' };
      let seg = parts[1]!;
      const probe = join(this.root, 'matters', seg);
      if (existsSync(probe)) {
        try {
          const native = realpathSync.native(probe);
          const relNative = relative(join(this.root, 'matters'), native);
          if (relNative && !relNative.startsWith('..') && !relNative.includes(sep)) {
            seg = relNative;
          }
        } catch {
          /* keep original segment */
        }
      }
      const matterId = foldSegment(seg.replace(/\.md$/i, ''));
      return { kind: 'matter', matterId };
    }
    return { kind: 'other' };
  }

  /** Supported text extensions for direct markdown/text reads. */
  static isTextFile(relPath: string): boolean {
    return ['.md', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(extname(relPath).toLowerCase());
  }
}
