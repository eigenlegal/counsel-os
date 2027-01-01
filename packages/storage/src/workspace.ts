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
  /** All top-level key-value entries in document order, preserving duplicate keys. */
  entries: Array<[string, unknown]>;
  body: string;
  /** True when the text opens a frontmatter block that never closes. */
  unterminated?: true;
  /** Raw YAML block inside the `---` fences (omitted when no frontmatter or unterminated). */
  raw?: string;
  /** True when `Bun.YAML.parse(raw)` threw or did not return a mapping object. */
  yamlFallback?: true;
  /** Integrity anomalies detected while splitting top-level entries (e.g. multi-key chunk or unresolved merge). */
  entryAnomalies?: string[];
}

/** Strips leading whitespace and YAML node properties (`&anchor`, `!tag`, `!<verbatim>`) from a node start. */
function stripLeadingYamlProperties(text: string): string {
  let rest = text.trimStart();
  while (rest.length > 0) {
    if (rest[0] === '&') {
      const m = /^&[^\s,[\]{}]+(?:\s+|$)/.exec(rest);
      if (!m) break;
      rest = rest.slice(m[0].length).trimStart();
    } else if (rest[0] === '!') {
      const m = /^!(?:<[^>]+>|[^\s,[\]{}]*)(?:\s+|$)/.exec(rest);
      if (!m) break;
      rest = rest.slice(m[0].length).trimStart();
    } else {
      break;
    }
  }
  return rest;
}

/** Strips leading blank lines, comment lines, and YAML node properties before a root value. */
function stripLeadingYamlCommentsAndProperties(text: string): string {
  let rest = text;
  while (true) {
    const before = rest;
    rest = rest.trimStart();
    if (rest.startsWith('#')) {
      const nl = rest.indexOf('\n');
      rest = nl === -1 ? '' : rest.slice(nl + 1);
      continue;
    }
    rest = stripLeadingYamlProperties(rest);
    if (rest === before) break;
  }
  return rest;
}

interface DelimState {
  quote: '"' | "'" | null;
  flowDepth: number;
  expectTokenStart: boolean;
}

const CLOSED_DELIM_STATE: DelimState = { quote: null, flowDepth: 0, expectTokenStart: false };

function isDelimOpen(state: DelimState): boolean {
  return state.quote !== null || state.flowDepth > 0;
}

/**
 * Advances quote and flow-collection state across a single YAML line fragment.
 * Only treats `'`, `"`, `[`, `{` as delimiters when at a valid YAML token start
 * (or `[` / `{` inside an already-open flow collection), never inside plain scalars.
 */
function scanDelimitedLine(text: string, initial: DelimState): DelimState {
  let { quote, flowDepth, expectTokenStart } = initial;
  let justClosedQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      break;
    }
    if (flowDepth === 0 && !expectTokenStart) {
      // Closed top-level quoted scalar or plain scalar: remaining characters on this line cannot open delimiters.
      break;
    }
    if (expectTokenStart && (ch === '&' || ch === '!')) {
      if (ch === '!' && text[i + 1] === '<') {
        const close = text.indexOf('>', i + 2);
        i = close === -1 ? text.length : close;
      } else {
        while (i + 1 < text.length && !/[\s,[\]{}]/.test(text[i + 1]!)) i++;
      }
      justClosedQuote = false;
      continue;
    }
    if ((ch === '"' || ch === "'") && expectTokenStart) {
      quote = ch;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if ((ch === '[' || ch === '{') && (flowDepth > 0 || expectTokenStart)) {
      flowDepth++;
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if ((ch === ']' || ch === '}') && flowDepth > 0) {
      flowDepth--;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if (ch === ',' && flowDepth > 0) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if (
      ch === ':' &&
      flowDepth > 0 &&
      (justClosedQuote || i + 1 === text.length || /[\s,[\]{}"']/.test(text[i + 1]!))
    ) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    expectTokenStart = false;
    justClosedQuote = false;
  }
  return { quote, flowDepth, expectTokenStart };
}

/** Strips a YAML inline comment (outside valid quoted strings) from a single line fragment. */
function stripInlineComment(text: string): string {
  let quote: '"' | "'" | null = null;
  let flowDepth = 0;
  let expectTokenStart = true;
  let justClosedQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t') continue;
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i);
    }
    if (expectTokenStart && (ch === '&' || ch === '!')) {
      if (ch === '!' && text[i + 1] === '<') {
        const close = text.indexOf('>', i + 2);
        i = close === -1 ? text.length : close;
      } else {
        while (i + 1 < text.length && !/[\s,[\]{}]/.test(text[i + 1]!)) i++;
      }
      justClosedQuote = false;
      continue;
    }
    if ((ch === '"' || ch === "'") && expectTokenStart) {
      quote = ch;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if ((ch === '[' || ch === '{') && (flowDepth > 0 || expectTokenStart)) {
      flowDepth++;
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if ((ch === ']' || ch === '}') && flowDepth > 0) {
      flowDepth--;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if (ch === ',' && flowDepth > 0) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if (
      ch === ':' &&
      flowDepth > 0 &&
      (justClosedQuote || i + 1 === text.length || /[\s,[\]{}"']/.test(text[i + 1]!))
    ) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    expectTokenStart = false;
    justClosedQuote = false;
  }
  return text;
}

/** Inspects a YAML value fragment after `key:` (or continuation prefix) for block scalar or delimited value start. */
function inspectValueStart(valueFragment: string): { isBlockScalar: boolean; delimState: DelimState } {
  const noComment = stripInlineComment(valueFragment).trim();
  const strippedNoComment = stripLeadingYamlProperties(noComment);
  if (/^[|>][+-]?\d*[+-]?$/.test(strippedNoComment)) {
    return { isBlockScalar: true, delimState: CLOSED_DELIM_STATE };
  }
  const stripped = stripLeadingYamlProperties(valueFragment.trimStart());
  const first = stripped[0];
  if (first === '"' || first === "'" || first === '[' || first === '{') {
    return {
      isBlockScalar: false,
      delimState: scanDelimitedLine(stripped, { quote: null, flowDepth: 0, expectTokenStart: true }),
    };
  }
  return { isBlockScalar: false, delimState: CLOSED_DELIM_STATE };
}

/** Inspects an indented/continuation/list-item line for a nested block scalar or delimited value start. */
function inspectContinuationLine(line: string): { isBlockScalar: boolean; delimState: DelimState } {
  let s = line.trimStart();
  if (!s || s.startsWith('#')) return { isBlockScalar: false, delimState: CLOSED_DELIM_STATE };
  // Strip one or more block sequence prefixes (`- ` / `-\t`).
  while (s.startsWith('- ') || s.startsWith('-\t')) {
    s = s.slice(2).trimStart();
  }
  if (s === '-') return { isBlockScalar: false, delimState: CLOSED_DELIM_STATE };
  // Strip explicit key/value indicator (`? ` or `: `).
  if (s === '?' || s === ':') return { isBlockScalar: false, delimState: CLOSED_DELIM_STATE };
  if (s.startsWith('? ') || s.startsWith('?\t') || s.startsWith(': ') || s.startsWith(':\t')) {
    s = s.slice(2).trimStart();
  }
  const colonIdx = findMappingColon(s);
  if (colonIdx !== -1) {
    return inspectValueStart(s.slice(colonIdx + 1));
  }
  return inspectValueStart(s);
}

/** Finds the colon separating a YAML mapping key from its value on a single line, or `-1`. */
function findMappingColon(trimmed: string): number {
  if (!trimmed || trimmed.startsWith('#')) return -1;
  if (trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t')) return -1;
  if (trimmed === '?' || trimmed.startsWith('? ') || trimmed.startsWith('?\t')) return -1;
  if (trimmed === ':' || trimmed.startsWith(': ') || trimmed.startsWith(':\t')) return -1;

  // Skip leading YAML properties (`&anchor`, `!tag`) on the key if present.
  let offset = 0;
  const afterProps = stripLeadingYamlProperties(trimmed);
  if (afterProps.length < trimmed.length) {
    offset = trimmed.length - afterProps.length;
  }
  const first = trimmed[offset];
  if (first === '"' || first === "'") {
    for (let i = offset + 1; i < trimmed.length; i++) {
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
  if (first === '[' || first === '{') {
    let inFlow = 0;
    let quote: '"' | "'" | null = null;
    let expectTokenStart = true;
    for (let i = offset; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (quote === '"') {
        if (ch === '\\') i++;
        else if (ch === '"') {
          quote = null;
          expectTokenStart = false;
        }
        continue;
      }
      if (quote === "'") {
        if (ch === "'" && trimmed[i + 1] === "'") i++;
        else if (ch === "'") {
          quote = null;
          expectTokenStart = false;
        }
        continue;
      }
      if (ch === ' ' || ch === '\t') continue;
      if ((ch === '"' || ch === "'") && expectTokenStart) {
        quote = ch;
        expectTokenStart = false;
      } else if (ch === '[' || ch === '{') {
        inFlow++;
        expectTokenStart = true;
      } else if ((ch === ']' || ch === '}') && inFlow > 0) {
        inFlow--;
        expectTokenStart = false;
      } else if (ch === ',' && inFlow > 0) {
        expectTokenStart = true;
      } else if (inFlow === 0 && ch === ':' && (i + 1 === trimmed.length || trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
        return i > 0 ? i : -1;
      } else if (inFlow === 0 && ch === '#' && i > 0 && (trimmed[i - 1] === ' ' || trimmed[i - 1] === '\t')) {
        return -1;
      } else {
        expectTokenStart = false;
      }
    }
    return -1;
  }
  for (let i = offset; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === ':' && (i + 1 === trimmed.length || trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
      return i > 0 ? i : -1;
    }
    if (ch === '#' && i > 0 && (trimmed[i - 1] === ' ' || trimmed[i - 1] === '\t')) {
      return -1;
    }
  }
  return -1;
}

/** Decodes a double-quoted YAML scalar string (including `\uXXXX` / `\xXX` escapes). */
function decodeYamlDoubleQuoted(rawQuoted: string): string {
  if (!rawQuoted.includes('\\')) return rawQuoted.slice(1, -1);
  try {
    const parsed = Bun.YAML.parse(rawQuoted);
    if (typeof parsed === 'string') return parsed;
  } catch {
    /* fall through to raw slice */
  }
  return rawQuoted.slice(1, -1);
}

/** Fallback simple `key: value` parser for a single line when `Bun.YAML.parse` fails. */
function parseSimpleKeyValueLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  const colonIdx = findMappingColon(trimmed);
  if (colonIdx === -1) return null;
  const rawKey = stripLeadingYamlProperties(trimmed.slice(0, colonIdx).trim()).trim();
  const key =
    rawKey.startsWith('"') && rawKey.endsWith('"')
      ? decodeYamlDoubleQuoted(rawKey)
      : rawKey.startsWith("'") && rawKey.endsWith("'")
        ? rawKey.slice(1, -1).replace(/''/g, "'")
        : rawKey;
  if (!key) return null;
  const value = stripInlineComment(trimmed.slice(colonIdx + 1))
    .trim()
    .replace(/^["']|["']$/g, '');
  return [key, value];
}

/** Extracts top-level entries from a YAML flow mapping `{ ... }`, preserving duplicate keys. */
function parseFlowMappingEntries(
  flowText: string,
  anomalies: string[],
): Array<[string, unknown]> {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let expectTokenStart = true;
  let justClosedQuote = false;
  let start = 1;
  let closed = false;
  const parts: string[] = [];

  for (let i = 1; i < flowText.length; i++) {
    const ch = flowText[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && flowText[i + 1] === "'") i++;
      else if (ch === "'") {
        quote = null;
        expectTokenStart = false;
        justClosedQuote = true;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
    if (ch === '#' && (i === 0 || flowText[i - 1] === ' ' || flowText[i - 1] === '\t' || flowText[i - 1] === '\n')) {
      const nl = flowText.indexOf('\n', i);
      if (nl === -1) {
        parts.push(flowText.slice(start, i));
        start = flowText.length;
        break;
      }
      i = nl;
      continue;
    }
    if (expectTokenStart && (ch === '&' || ch === '!')) {
      if (ch === '!' && flowText[i + 1] === '<') {
        const close = flowText.indexOf('>', i + 2);
        i = close === -1 ? flowText.length : close;
      } else {
        while (i + 1 < flowText.length && !/[\s,[\]{}]/.test(flowText[i + 1]!)) i++;
      }
      justClosedQuote = false;
      continue;
    }
    if ((ch === '"' || ch === "'") && expectTokenStart) {
      quote = ch;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth++;
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if (ch === ']' || ch === '}') {
      if (depth === 0 && ch === '}') {
        parts.push(flowText.slice(start, i));
        closed = true;
        break;
      }
      if (depth > 0) depth--;
      expectTokenStart = false;
      justClosedQuote = false;
      continue;
    }
    if (ch === ',' && depth === 0) {
      parts.push(flowText.slice(start, i));
      start = i + 1;
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if (ch === ',' && depth > 0) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    if (
      ch === ':' &&
      (justClosedQuote || i + 1 === flowText.length || /[\s,[\]{}"']/.test(flowText[i + 1]!))
    ) {
      expectTokenStart = true;
      justClosedQuote = false;
      continue;
    }
    expectTokenStart = false;
    justClosedQuote = false;
  }

  if (!closed) {
    if (start < flowText.length) parts.push(flowText.slice(start));
    anomalies.push('Flow mapping in frontmatter is not cleanly closed.');
  }

  const entries: Array<[string, unknown]> = [];
  const anchorBodies = new Map<string, string>();
  const priorParts: string[] = [];

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const colonIdx = findMappingColon(part);
    const keyHint = colonIdx !== -1 ? stripLeadingYamlProperties(part.slice(0, colonIdx).trim()).trim() : null;
    const isMerge = keyHint === '<<';

    if (isMerge && colonIdx !== -1) {
      let resolvedMerge = false;
      const valueRest = part.slice(colonIdx + 1).trim();
      const mergeVal = stripLeadingYamlProperties(stripInlineComment(valueRest).trim());
      if (mergeVal.startsWith('{')) {
        entries.push(...parseFlowMappingEntries(mergeVal, anomalies));
        resolvedMerge = true;
      } else {
        const singleAlias = /^\*([^\s,[\]{}]+)$/.exec(mergeVal);
        if (singleAlias?.[1] && anchorBodies.has(singleAlias[1])) {
          entries.push(...parseFlowMappingEntries(anchorBodies.get(singleAlias[1])!, anomalies));
          resolvedMerge = true;
        } else {
          const rewritten = `__counsel_merge__: ${valueRest}`;
          let mergeObj: Record<string, unknown> | null = null;
          try {
            const direct = Bun.YAML.parse(`{ ${rewritten}\n}`);
            if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
              mergeObj = direct as Record<string, unknown>;
            }
          } catch {
            mergeObj = parseChunkWithAnchorContext(rewritten, priorParts);
          }
          const resolvedVal = mergeObj?.['__counsel_merge__'];
          if (Array.isArray(resolvedVal)) {
            for (const item of resolvedVal) {
              if (item && typeof item === 'object' && !Array.isArray(item)) {
                for (const entry of Object.entries(item as Record<string, unknown>)) entries.push(entry);
                resolvedMerge = true;
              }
            }
          } else if (resolvedVal && typeof resolvedVal === 'object') {
            for (const entry of Object.entries(resolvedVal as Record<string, unknown>)) entries.push(entry);
            resolvedMerge = true;
          }
        }
      }
      if (!resolvedMerge) {
        anomalies.push('YAML merge key ("<<") in flow frontmatter could not be resolved unambiguously.');
      }
      continue;
    }

    recordAnchorBody(part, anchorBodies);

    let parsedObj: Record<string, unknown> | null = null;
    try {
      const obj = Bun.YAML.parse(`{ ${part}\n}`);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedObj = obj as Record<string, unknown>;
      }
    } catch {
      parsedObj = parseChunkWithAnchorContext(part, priorParts);
    }

    priorParts.push(part);

    if (parsedObj !== null) {
      if (Object.hasOwn(parsedObj, '[object Object]')) {
        anomalies.push('Frontmatter contains a complex YAML key that could not be parsed cleanly.');
      }
      const partEntries = Object.entries(parsedObj);
      if (partEntries.length > 1) {
        anomalies.push('A single flow mapping entry parsed into multiple keys.');
      }
      for (const entry of partEntries) entries.push(entry);
      continue;
    }

    const simple = parseSimpleKeyValueLine(part);
    if (simple) entries.push(simple);
    else anomalies.push('Unparseable flow mapping entry in frontmatter.');
  }
  return entries;
}

/** Indents every line of `block` by `spaces` spaces (preserving empty lines). */
function indentBlock(block: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return block
    .split('\n')
    .map(line => (line.length > 0 ? `${pad}${line}` : line))
    .join('\n');
}

/** Evaluates a dedented YAML chunk with prior chunks in a sequence context so `*alias` references resolve. */
function parseChunkWithAnchorContext(
  targetDedented: string,
  priorDedentedChunks: string[],
): Record<string, unknown> | null {
  if (priorDedentedChunks.length === 0) return null;
  const ctxItems = priorDedentedChunks
    .map(chunk => {
      const indented = indentBlock(chunk, 4);
      const firstNonEmpty = indented.replace(/^ {4}/, '  - ');
      return firstNonEmpty;
    })
    .join('\n');
  const wrapped = `__counsel_ctx__:\n${ctxItems}\n__counsel_target__:\n${indentBlock(targetDedented, 2)}\n`;
  try {
    const parsed = Bun.YAML.parse(wrapped);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const target = (parsed as Record<string, unknown>)['__counsel_target__'];
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        return target as Record<string, unknown>;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Records any top-level anchor (`&name`) mapping body defined on a dedented chunk for merge expansion. */
function recordAnchorBody(dedented: string, anchorBodies: Map<string, string>): void {
  const lines = dedented.split('\n');
  const firstLine = lines[0] ?? '';
  const colonIdx = findMappingColon(firstLine.trimStart());
  if (colonIdx === -1) return;
  const trimmedFirst = firstLine.trimStart();
  const valuePart = trimmedFirst.slice(colonIdx + 1);
  const anchorMatch = /(?:^|\s)&([^\s,[\]{}]+)/.exec(valuePart);
  if (!anchorMatch?.[1]) return;
  const anchorName = anchorMatch[1];
  const afterAnchor = stripLeadingYamlProperties(
    stripInlineComment(valuePart.slice(anchorMatch.index + anchorMatch[0].length)).trim(),
  );
  if (afterAnchor.startsWith('{')) {
    const restLines = lines.slice(1).join('\n');
    anchorBodies.set(anchorName, restLines ? `${afterAnchor}\n${restLines}` : afterAnchor);
  } else if (afterAnchor === '' && lines.length > 1) {
    anchorBodies.set(anchorName, lines.slice(1).join('\n'));
  }
}

/**
 * Extracts all top-level `[key, value]` entries from a YAML frontmatter block in source order.
 * Unlike `Bun.YAML.parse(raw)` alone, this preserves exact duplicate keys (e.g. two `locality:`
 * lines), explicit keys (`? key`), anchored/tagged values, and merge keys (`<<: *b`) so the
 * privacy policy reader can enforce the strictest value and warn.
 */
function parseTopLevelYamlEntries(
  raw: string,
  parsedWhole: Record<string, unknown> | null,
  anomalies: string[],
  depth = 0,
): Array<[string, unknown]> {
  if (depth > 4) {
    anomalies.push('YAML merge nesting depth exceeded.');
    return [];
  }
  const lines = raw.split('\n');
  const firstMeaningfulIdx = lines.findIndex(line => !/^[ \t]*(?:#.*)?$/.test(line));
  if (firstMeaningfulIdx === -1) return [];

  // Handle top-level flow mapping, including anchored/tagged flow maps (`&a { ... }`, `!!map { ... }`).
  const restAfterLeading = stripLeadingYamlCommentsAndProperties(lines.slice(firstMeaningfulIdx).join('\n'));
  if (restAfterLeading.startsWith('{')) {
    return parseFlowMappingEntries(restAfterLeading, anomalies);
  }

  const baseIndent = /^ */.exec(lines[firstMeaningfulIdx]!)![0].length;
  interface YamlChunk {
    keyHint: string | null;
    lines: string[];
    isMerge: boolean;
    isExplicitKey: boolean;
  }
  const chunks: YamlChunk[] = [];
  let current: YamlChunk | null = null;
  let blockScalarMinIndent: number | null = null;
  let delimState: DelimState = CLOSED_DELIM_STATE;

  for (let i = firstMeaningfulIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const isBlank = /^[ \t]*$/.test(line);
    const indent = /^ */.exec(line)![0].length;

    if (blockScalarMinIndent === null && !isDelimOpen(delimState)) {
      if (indent === 0 && /^\.\.\.[ \t]*(?:#.*)?$/.test(line)) break;
    }

    if (blockScalarMinIndent !== null) {
      if (isBlank || indent > blockScalarMinIndent) {
        current?.lines.push(line);
        continue;
      }
      blockScalarMinIndent = null;
    }

    if (isDelimOpen(delimState)) {
      current?.lines.push(line);
      delimState = scanDelimitedLine(line, delimState);
      continue;
    }

    if (isBlank || /^[ \t]*#/.test(line)) {
      if (current) current.lines.push(line);
      continue;
    }

    if (indent <= baseIndent) {
      const trimmed = line.trim();
      // Explicit YAML mapping key (`? locality`) starts a new top-level chunk.
      if (trimmed === '?' || trimmed.startsWith('? ') || trimmed.startsWith('?\t')) {
        if (current) chunks.push(current);
        const keySpec = stripInlineComment(trimmed.slice(1)).trim();
        const cleanedKey = stripLeadingYamlProperties(keySpec).replace(/^["']|["']$/g, '');
        current = {
          keyHint: cleanedKey || null,
          lines: [line],
          isMerge: cleanedKey === '<<',
          isExplicitKey: true,
        };
        const inspected = inspectValueStart(trimmed.slice(1));
        if (inspected.isBlockScalar) {
          blockScalarMinIndent = indent;
          delimState = CLOSED_DELIM_STATE;
        } else {
          delimState = inspected.delimState;
        }
        continue;
      }

      const colonIdx = findMappingColon(trimmed);
      if (colonIdx !== -1) {
        if (current) chunks.push(current);
        const simple = parseSimpleKeyValueLine(trimmed);
        const keyHint = simple?.[0] ?? null;
        current = {
          keyHint,
          lines: [line],
          isMerge: keyHint === '<<',
          isExplicitKey: false,
        };
        const inspected = inspectValueStart(trimmed.slice(colonIdx + 1));
        if (inspected.isBlockScalar) {
          blockScalarMinIndent = baseIndent;
          delimState = CLOSED_DELIM_STATE;
        } else {
          delimState = inspected.delimState;
        }
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
      const inspected = inspectContinuationLine(line);
      if (inspected.isBlockScalar) {
        blockScalarMinIndent = indent;
        delimState = CLOSED_DELIM_STATE;
      } else {
        delimState = inspected.delimState;
      }
    }
  }
  if (current) chunks.push(current);

  const keyHintCounts = new Map<string, number>();
  for (const chunk of chunks) {
    if (chunk.keyHint !== null) {
      keyHintCounts.set(chunk.keyHint, (keyHintCounts.get(chunk.keyHint) ?? 0) + 1);
    }
  }

  const dedentedChunks = chunks.map(chunk =>
    chunk.lines
      .map((line, idx) => {
        const stripped = baseIndent > 0 && line.startsWith(' '.repeat(baseIndent)) ? line.slice(baseIndent) : line;
        return idx === 0 ? stripped.replace(/^\t+/, '') : stripped;
      })
      .join('\n'),
  );

  const anchorBodies = new Map<string, string>();
  const priorNonMergeChunks: string[] = [];
  const entries: Array<[string, unknown]> = [];

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx]!;
    const dedented = dedentedChunks[idx]!;

    if (chunk.isMerge) {
      let resolvedMerge = false;
      const firstLine = dedented.split('\n')[0] ?? '';
      const colonIdx = findMappingColon(firstLine.trimStart());
      const valueRest =
        colonIdx !== -1
          ? [firstLine.trimStart().slice(colonIdx + 1), ...dedented.split('\n').slice(1)].join('\n').trim()
          : '';
      const strippedVal = stripLeadingYamlProperties(stripInlineComment(valueRest).trim());

      // Case 1: Inline flow mapping `<<: { locality: local_only, locality: standard }`.
      if (strippedVal.startsWith('{')) {
        entries.push(...parseFlowMappingEntries(strippedVal, anomalies));
        resolvedMerge = true;
      } else {
        // Case 2: Single alias `<<: *b` whose anchor body we captured directly (preserves duplicates inside `&b`).
        const singleAlias = /^\*([^\s,[\]{}]+)$/.exec(strippedVal);
        if (singleAlias?.[1] && anchorBodies.has(singleAlias[1])) {
          entries.push(...parseTopLevelYamlEntries(anchorBodies.get(singleAlias[1])!, null, anomalies, depth + 1));
          resolvedMerge = true;
        } else {
          // Case 3: Sequence of aliases/maps `<<: [*a, *b]` or `- *a\n- *b`, or nested anchor.
          const aliasMatches = [...valueRest.matchAll(/\*([^\s,[\]{}]+)/g)]
            .map(m => m[1]!)
            .filter(name => anchorBodies.has(name));
          if (aliasMatches.length > 0 && /^\s*(?:\[|-)/.test(strippedVal)) {
            // Check whether every item in the sequence is a known anchor body.
            const rewritten = dedented.replace(/^([ \t]*)<<([ \t]*):/, '$1__counsel_merge__$2:');
            const parsedMerge = parseChunkWithAnchorContext(rewritten, priorNonMergeChunks);
            const mergeVal = parsedMerge?.['__counsel_merge__'];
            if (Array.isArray(mergeVal) && mergeVal.length === aliasMatches.length) {
              for (const name of aliasMatches) {
                entries.push(...parseTopLevelYamlEntries(anchorBodies.get(name)!, null, anomalies, depth + 1));
              }
              resolvedMerge = true;
            }
          }
          if (!resolvedMerge) {
            const rewritten = dedented.replace(/^([ \t]*)<<([ \t]*):/, '$1__counsel_merge__$2:');
            let mergeObj: Record<string, unknown> | null = null;
            try {
              const direct = Bun.YAML.parse(rewritten);
              if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
                mergeObj = direct as Record<string, unknown>;
              }
            } catch {
              mergeObj = parseChunkWithAnchorContext(rewritten, priorNonMergeChunks);
            }
            const mergeVal = mergeObj?.['__counsel_merge__'];
            if (Array.isArray(mergeVal)) {
              for (const item of mergeVal) {
                if (item && typeof item === 'object' && !Array.isArray(item)) {
                  for (const entry of Object.entries(item as Record<string, unknown>)) entries.push(entry);
                  resolvedMerge = true;
                }
              }
            } else if (mergeVal && typeof mergeVal === 'object') {
              for (const entry of Object.entries(mergeVal as Record<string, unknown>)) entries.push(entry);
              resolvedMerge = true;
            }
          }
        }
      }

      if (!resolvedMerge) {
        anomalies.push('YAML merge key ("<<") in frontmatter could not be resolved unambiguously.');
      }
      continue;
    }

    recordAnchorBody(dedented, anchorBodies);

    let parsedObj: Record<string, unknown> | null = null;
    try {
      const parsedChunk = Bun.YAML.parse(dedented);
      if (parsedChunk && typeof parsedChunk === 'object' && !Array.isArray(parsedChunk)) {
        parsedObj = parsedChunk as Record<string, unknown>;
      }
    } catch {
      parsedObj = parseChunkWithAnchorContext(dedented, priorNonMergeChunks);
    }

    priorNonMergeChunks.push(dedented);

    if (parsedObj !== null) {
      if (Object.hasOwn(parsedObj, '[object Object]')) {
        anomalies.push('Frontmatter contains a complex YAML key that could not be parsed cleanly.');
      }
      const chunkEntries = Object.entries(parsedObj);
      if (chunkEntries.length > 1) {
        anomalies.push('A single YAML frontmatter chunk parsed into multiple top-level keys.');
      }
      if (chunkEntries.length > 0) {
        for (const entry of chunkEntries) entries.push(entry);
        continue;
      }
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
  const entryAnomalies: string[] = [];
  const entries = parseTopLevelYamlEntries(raw, parsedWhole, entryAnomalies);
  const meta = {
    raw,
    ...(parsedWhole === null ? { yamlFallback: true as const } : {}),
    ...(entryAnomalies.length > 0 ? { entryAnomalies } : {}),
  };
  if (parsedWhole !== null) {
    return { frontmatter: parsedWhole, entries, body, ...meta };
  }
  const frontmatter: Record<string, unknown> = {};
  for (const [k, v] of entries) frontmatter[k] = v;
  for (const line of raw.split('\n')) {
    const m = /^\s*["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/.exec(line);
    if (m && !Object.hasOwn(frontmatter, m[1]!)) {
      frontmatter[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
    }
  }
  return { frontmatter, entries, body, ...meta };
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
