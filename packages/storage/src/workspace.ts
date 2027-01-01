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
  /** All top-level key-value entries in document order, preserving duplicate keys. */
  entries: Array<[string, unknown]>;
  body: string;
  /** True when the text opens a frontmatter block that never closes. */
  unterminated?: true;
}

/** Finds the colon separating a YAML mapping key from its value on a single line, or `-1`. */
function findMappingColon(trimmed: string): number {
  if (!trimmed || trimmed.startsWith('#')) return -1;
  if (trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t')) return -1;
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (first === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (first === "'" && ch === "'" && trimmed[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === first) {
        let j = i + 1;
        while (j < trimmed.length && (trimmed[j] === ' ' || trimmed[j] === '\t')) j++;
        if (trimmed[j] === ':' && (j + 1 === trimmed.length || trimmed[j + 1] === ' ' || trimmed[j + 1] === '\t')) {
          return j;
        }
        return -1;
      }
    }
    return -1;
  }
  let inFlow = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '[' || ch === '{') inFlow++;
    else if ((ch === ']' || ch === '}') && inFlow > 0) inFlow--;
    else if (inFlow === 0 && ch === ':' && (i + 1 === trimmed.length || trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
      return i > 0 ? i : -1;
    } else if (inFlow === 0 && ch === '#' && i > 0 && (trimmed[i - 1] === ' ' || trimmed[i - 1] === '\t')) {
      return -1;
    }
  }
  return -1;
}

/** Strips a YAML inline comment (outside quotes) from a single line fragment. */
function stripInlineComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i);
    }
  }
  return text;
}

/** Tracks open quotes and flow collection nesting across a YAML value fragment. */
function scanValueDelimiters(
  text: string,
  state: { quote: '"' | "'" | null; flowDepth: number },
): { quote: '"' | "'" | null; flowDepth: number } {
  let { quote, flowDepth } = state;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      break;
    } else if (ch === '[' || ch === '{') {
      flowDepth++;
    } else if ((ch === ']' || ch === '}') && flowDepth > 0) {
      flowDepth--;
    }
  }
  return { quote, flowDepth };
}

/** Fallback simple `key: value` parser for a single line when `Bun.YAML.parse` fails. */
function parseSimpleKeyValueLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  const colonIdx = findMappingColon(trimmed);
  if (colonIdx === -1) return null;
  const rawKey = trimmed.slice(0, colonIdx).trim();
  const key =
    (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
      ? rawKey.slice(1, -1)
      : rawKey;
  if (!key) return null;
  const value = stripInlineComment(trimmed.slice(colonIdx + 1))
    .trim()
    .replace(/^["']|["']$/g, '');
  return [key, value];
}

/** Extracts top-level entries from a YAML flow mapping `{ ... }`, preserving duplicate keys. */
function parseFlowMappingEntries(trimmed: string): Array<[string, unknown]> {
  const inner = trimmed.slice(1, -1);
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || inner[i - 1] === ' ' || inner[i - 1] === '\t' || inner[i - 1] === '\n')) {
      const nl = inner.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if ((ch === ']' || ch === '}') && depth > 0) {
      depth--;
    } else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));

  const entries: Array<[string, unknown]> = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    try {
      const obj = Bun.YAML.parse(`{ ${part} }`);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const entry of Object.entries(obj as Record<string, unknown>)) entries.push(entry);
        continue;
      }
    } catch {
      /* fall back to line extraction */
    }
    const simple = parseSimpleKeyValueLine(part);
    if (simple) entries.push(simple);
  }
  return entries;
}

/**
 * Extracts all top-level `[key, value]` entries from a YAML frontmatter block in source order.
 * Unlike `Bun.YAML.parse(raw)` alone, this preserves exact duplicate keys (e.g. two `locality:`
 * lines) so the privacy policy reader can enforce the strictest value and warn.
 */
function parseTopLevelYamlEntries(
  raw: string,
  parsedWhole: Record<string, unknown> | null,
): Array<[string, unknown]> {
  const lines = raw.split('\n');
  const firstMeaningfulIdx = lines.findIndex(line => !/^[ \t]*(?:#.*)?$/.test(line));
  if (firstMeaningfulIdx === -1) return [];

  // Handle top-level flow mapping `{ locality: local_only, locality: standard }`.
  const nonComment = lines
    .slice(firstMeaningfulIdx)
    .map(line => stripInlineComment(line))
    .join('\n')
    .trim();
  if (nonComment.startsWith('{') && nonComment.endsWith('}')) {
    return parseFlowMappingEntries(nonComment);
  }

  const baseIndent = /^ */.exec(lines[firstMeaningfulIdx]!)![0].length;
  const chunks: Array<{ keyHint: string | null; lines: string[] }> = [];
  let current: { keyHint: string | null; lines: string[] } | null = null;
  let inBlockScalar = false;
  let delimState: { quote: '"' | "'" | null; flowDepth: number } = { quote: null, flowDepth: 0 };

  for (let i = firstMeaningfulIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const isBlank = /^[ \t]*$/.test(line);
    const indent = /^ */.exec(line)![0].length;

    if (!inBlockScalar && delimState.quote === null && delimState.flowDepth === 0) {
      if (indent === 0 && /^\.\.\.[ \t]*(?:#.*)?$/.test(line)) break;
    }

    if (inBlockScalar) {
      if (isBlank || indent > baseIndent) {
        current?.lines.push(line);
        continue;
      }
      inBlockScalar = false;
    }

    if (delimState.quote !== null || delimState.flowDepth > 0) {
      current?.lines.push(line);
      delimState = scanValueDelimiters(line, delimState);
      continue;
    }

    if (isBlank || /^[ \t]*#/.test(line)) {
      if (current) current.lines.push(line);
      continue;
    }

    if (indent <= baseIndent) {
      const trimmed = line.trim();
      const colonIdx = findMappingColon(trimmed);
      if (colonIdx !== -1) {
        if (current) chunks.push(current);
        const simple = parseSimpleKeyValueLine(trimmed);
        current = { keyHint: simple?.[0] ?? null, lines: [line] };
        const valuePart = trimmed.slice(colonIdx + 1);
        const valueNoComment = stripInlineComment(valuePart).trim();
        if (/^[|>][+-]?\d*[+-]?$/.test(valueNoComment)) {
          inBlockScalar = true;
          delimState = { quote: null, flowDepth: 0 };
        } else {
          delimState = scanValueDelimiters(valuePart, { quote: null, flowDepth: 0 });
        }
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
      delimState = scanValueDelimiters(line, delimState);
    }
  }
  if (current) chunks.push(current);

  const keyHintCounts = new Map<string, number>();
  for (const chunk of chunks) {
    if (chunk.keyHint !== null) {
      keyHintCounts.set(chunk.keyHint, (keyHintCounts.get(chunk.keyHint) ?? 0) + 1);
    }
  }

  const entries: Array<[string, unknown]> = [];
  for (const chunk of chunks) {
    const dedented = chunk.lines
      .map((line, idx) => {
        const stripped = baseIndent > 0 && line.startsWith(' '.repeat(baseIndent)) ? line.slice(baseIndent) : line;
        return idx === 0 ? stripped.replace(/^\t+/, '') : stripped;
      })
      .join('\n');
    try {
      const parsedChunk = Bun.YAML.parse(dedented);
      if (parsedChunk && typeof parsedChunk === 'object' && !Array.isArray(parsedChunk)) {
        const chunkEntries = Object.entries(parsedChunk as Record<string, unknown>);
        if (chunkEntries.length > 0) {
          for (const entry of chunkEntries) entries.push(entry);
          continue;
        }
      }
    } catch {
      /* fall through to whole-document lookup (for aliases) or line-by-line fallback */
    }
    if (
      parsedWhole !== null &&
      chunk.keyHint !== null &&
      keyHintCounts.get(chunk.keyHint) === 1 &&
      Object.hasOwn(parsedWhole, chunk.keyHint)
    ) {
      entries.push([chunk.keyHint, parsedWhole[chunk.keyHint]]);
      continue;
    }
    for (const line of chunk.lines) {
      const simple = parseSimpleKeyValueLine(line);
      if (simple) entries.push(simple);
    }
  }

  if (parsedWhole !== null) {
    const seen = new Set(entries.map(([k]) => k));
    for (const [k, v] of Object.entries(parsedWhole)) {
      if (!seen.has(k)) entries.push([k, v]);
    }
  }
  return entries;
}

/**
 * Splits YAML frontmatter from a Markdown body. Ignores a UTF-8 byte order mark and white space after
 * each `---` line: editors add both, and neither can hide a policy key.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const open = /^---[ \t]*\n/.exec(normalized);
  if (!open) return { frontmatter: {}, entries: [], body: normalized };
  // Start at the newline of the open fence, so an empty block also closes.
  const start = open[0].length;
  const close = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(start - 1));
  if (!close) return { frontmatter: {}, entries: [], body: normalized, unterminated: true };
  const end = start - 1 + close.index;
  const raw = normalized.slice(start, Math.max(start, end));
  const body = normalized.slice(end + close[0].length);
  let parsedWhole: Record<string, unknown> | null = null;
  try {
    const parsed = Bun.YAML.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedWhole = parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through to per-entry / line extraction */
  }
  const entries = parseTopLevelYamlEntries(raw, parsedWhole);
  if (parsedWhole !== null) {
    return { frontmatter: parsedWhole, entries, body };
  }
  const frontmatter: Record<string, unknown> = {};
  for (const [k, v] of entries) frontmatter[k] = v;
  return { frontmatter, entries, body };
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
