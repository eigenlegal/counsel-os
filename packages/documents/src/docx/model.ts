/**
 * One document model for every reader of a `.docx`: paragraphs in document
 * order (body paragraphs and table-cell paragraphs alike), their runs, and
 * two text views — accept-all (the document as it reads once changes are
 * accepted) and reject-all (as it read before them). The three Python
 * scripts each walked the XML their own way; this is the one walk they all
 * port onto.
 *
 * The accept-all run walk is `apply_redlines.get_runs` exactly: a run counts
 * when it is a direct child of the paragraph, inside a `w:hyperlink`, or
 * inside a `w:ins`; a run under `w:del` (or `w:moveFrom`) does not. The
 * reject-all view flips that. `w:moveTo`/`w:moveFrom` are treated as
 * `w:ins`/`w:del`, as `extract_redlines` does.
 */
import type { Document, Element, Node } from '@xmldom/xmldom';
import { COMMENTS_PART, NUMBERING_PART, STYLES_PART, type DocxPackage } from './package';

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export type TextView = 'accept' | 'reject';

export interface ChangeMark {
  kind: 'ins' | 'del';
  author: string | null;
  date: string | null;
  /** The wrapper element (`w:ins`, `w:del`, `w:moveTo`, `w:moveFrom`). */
  element: Element;
}

export interface DocxRun {
  element: Element;
  /** Visible text: `w:t` and `w:delText`, with tab/br/cr as one space. */
  text: string;
  change: ChangeMark | null;
  inHyperlink: boolean;
  /** `true` when the run holds something the text views drop — a drawing,
   * an object, a field instruction, a footnote/endnote reference. */
  dropped: string | null;
  /** `true` when the run has manual strikethrough (`w:strike` or `w:dstrike`), direct or style-inherited. */
  struck: boolean;
  /** `true` when the run is hidden (`w:vanish`, `w:webHidden`, `w:specVanish`, white/same-as-bg text, or micro-text), direct or style-inherited. */
  hidden: boolean;
  strikeKind: 'strike' | 'dstrike' | null;
  hiddenKind: 'vanish' | 'webHidden' | 'specVanish' | 'whiteText' | 'microText' | null;
}

export interface Numbering {
  numId: string;
  level: number;
}

export interface DocxParagraph {
  element: Element;
  /** Global index over every paragraph the walk reaches, in document order. */
  index: number;
  /** `body[N]` or `table[i].row[j].cell[k].p[m]` — the grammar the Python
   * scripts' `match.location` selectors use. */
  location: string;
  /** `null` outside any table; otherwise the table/row/cell coordinates. */
  cell: { table: number; row: number; cell: number } | null;
  style: string | null;
  numbering: Numbering | null;
  /** The rendered number ("3.2.") when numbering.xml defines it; else null. */
  numberLabel: string | null;
  runs: DocxRun[];
  /** Comment ids anchored in this paragraph (range starts + references). */
  commentIds: string[];
  /** Tracked table-cell or table-row change affecting this paragraph (`w:cellDel`, `w:cellIns`, `w:cellMerge`, `w:trPr/w:del`). */
  cellChange: 'ins' | 'del' | 'merge' | null;
}

export interface DocxTable {
  index: number;
  element: Element;
  /** rows → cells → paragraph indices into `paragraphs`. */
  rows: number[][][];
}

const INS_TAGS = new Set(['ins', 'moveTo']);
const DEL_TAGS = new Set(['del', 'moveFrom']);

function isW(el: Node | null, local: string): el is Element {
  return el !== null && el.nodeType === 1 && (el as Element).localName === local && (el as Element).namespaceURI === W_NS;
}

function children(el: Element): Element[] {
  const out: Element[] = [];
  for (let n = el.firstChild; n !== null; n = n.nextSibling) if (n.nodeType === 1) out.push(n as Element);
  return out;
}

function attr(el: Element, local: string): string | null {
  const v = el.getAttributeNS(W_NS, local);
  return v === '' ? null : v;
}

/** Every descendant element, depth-first, in document order. */
function* descendants(el: Element): Generator<Element> {
  for (const child of children(el)) {
    yield child;
    yield* descendants(child);
  }
}

/** The text of one run, as `extract_redlines.run_text` reads it. */
export function runText(r: Element): string {
  const parts: string[] = [];
  for (const node of descendants(r)) {
    if (node.namespaceURI !== W_NS) continue;
    if (node.localName === 't' || node.localName === 'delText') parts.push(node.textContent ?? '');
    else if (node.localName === 'tab' || node.localName === 'br' || node.localName === 'cr') parts.push(' ');
  }
  return parts.join('');
}

function droppedContent(r: Element): string | null {
  for (const node of descendants(r)) {
    if (node.namespaceURI !== W_NS) continue;
    if (node.localName === 'drawing' || node.localName === 'pict' || node.localName === 'object') return 'drawing';
    if (node.localName === 'footnoteReference' || node.localName === 'endnoteReference') return 'footnote reference';
    if (node.localName === 'instrText' || node.localName === 'fldChar') return 'field';
  }
  return null;
}

/** The nearest tracked-change wrapper above `el`, stopping at `stop`. */
export function changeAncestor(el: Element, stop: Element): ChangeMark | null {
  let cur = el.parentNode;
  while (cur !== null && cur !== stop) {
    if (cur.nodeType === 1 && (cur as Element).namespaceURI === W_NS) {
      const e = cur as Element;
      if (INS_TAGS.has(e.localName ?? "")) return { kind: 'ins', author: attr(e, 'author'), date: attr(e, 'date'), element: e };
      if (DEL_TAGS.has(e.localName ?? "")) return { kind: 'del', author: attr(e, 'author'), date: attr(e, 'date'), element: e };
    }
    cur = cur.parentNode;
  }
  return null;
}

function hyperlinkAncestor(el: Element, stop: Element): boolean {
  let cur = el.parentNode;
  while (cur !== null && cur !== stop) {
    if (isW(cur, 'hyperlink')) return true;
    cur = cur.parentNode;
  }
  return false;
}

interface RunFormatFlags {
  strike?: boolean;
  dstrike?: boolean;
  vanish?: boolean;
  webHidden?: boolean;
  specVanish?: boolean;
  color?: string | null;
  shdFill?: string | null;
  highlight?: string | null;
  sz?: number | null;
  charScale?: number | null;
}

interface ResolvedRunFormat {
  struck: boolean;
  hidden: boolean;
  strikeKind: 'strike' | 'dstrike' | null;
  hiddenKind: 'vanish' | 'webHidden' | 'specVanish' | 'whiteText' | 'microText' | null;
}

interface StyleDef {
  id: string;
  type: string | null;
  basedOn: string | null;
  flags: RunFormatFlags;
}

interface StyleFormattingContext {
  defaults: RunFormatFlags;
  styles: Map<string, StyleDef>;
  defaultTableStyleId: string | null;
  defaultParagraphStyleId: string | null;
  defaultCharacterStyleId: string | null;
}

const HEX6_RE = /^[0-9A-Fa-f]{6}$/;

const HIGHLIGHT_RGB: Record<string, string> = {
  black: '000000',
  blue: '0000FF',
  cyan: '00FFFF',
  darkBlue: '00008B',
  darkCyan: '008B8B',
  darkGray: 'A9A9A9',
  darkGreen: '006400',
  darkMagenta: '8B008B',
  darkRed: '8B0000',
  darkYellow: '808000',
  green: '00FF00',
  lightGray: 'D3D3D3',
  magenta: 'FF00FF',
  red: 'FF0000',
  white: 'FFFFFF',
  yellow: 'FFFF00',
};

function parseHexRgb(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^#/, '');
  if (!HEX6_RE.test(cleaned)) return null;
  return [
    parseInt(cleaned.slice(0, 2), 16),
    parseInt(cleaned.slice(2, 4), 16),
    parseInt(cleaned.slice(4, 6), 16),
  ];
}

function rgbLuminance(rgb: readonly [number, number, number]): number {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

function rgbDistance(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function normalizeColorVal(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === 'auto' || trimmed.toLowerCase() === 'none') return null;
  const hex = trimmed.replace(/^#/, '').toUpperCase();
  return HEX6_RE.test(hex) ? hex : undefined;
}

function readToggleProp(rPr: Element, local: string): boolean | undefined {
  for (const child of children(rPr)) {
    if (!isW(child, local)) continue;
    const raw = attr(child, 'val');
    if (raw === null) return true;
    const lower = raw.trim().toLowerCase();
    return !(lower === '0' || lower === 'false' || lower === 'off');
  }
  return undefined;
}

function readRPrFlags(rPr: Element | null): RunFormatFlags {
  if (rPr === null) return {};
  const flags: RunFormatFlags = {};
  const strike = readToggleProp(rPr, 'strike');
  if (strike !== undefined) flags.strike = strike;
  const dstrike = readToggleProp(rPr, 'dstrike');
  if (dstrike !== undefined) flags.dstrike = dstrike;
  const vanish = readToggleProp(rPr, 'vanish');
  if (vanish !== undefined) flags.vanish = vanish;
  const webHidden = readToggleProp(rPr, 'webHidden');
  if (webHidden !== undefined) flags.webHidden = webHidden;
  const specVanish = readToggleProp(rPr, 'specVanish');
  if (specVanish !== undefined) flags.specVanish = specVanish;

  for (const child of children(rPr)) {
    if (isW(child, 'color')) {
      const c = normalizeColorVal(attr(child, 'val'));
      if (c !== undefined) flags.color = c;
    } else if (isW(child, 'shd')) {
      const fill = normalizeColorVal(attr(child, 'fill'));
      if (fill !== undefined) flags.shdFill = fill;
    } else if (isW(child, 'highlight')) {
      const val = attr(child, 'val')?.trim();
      if (val) flags.highlight = val.toLowerCase() === 'none' ? null : val;
    } else if (isW(child, 'sz')) {
      const raw = Number(attr(child, 'val'));
      if (Number.isFinite(raw) && raw > 0) flags.sz = raw;
    } else if (isW(child, 'w')) {
      const raw = Number(attr(child, 'val'));
      if (Number.isFinite(raw) && raw >= 0) flags.charScale = raw;
    }
  }
  return flags;
}

function overlayFlags(base: RunFormatFlags, override: RunFormatFlags): RunFormatFlags {
  return {
    ...(override.strike !== undefined ? { strike: override.strike } : base.strike !== undefined ? { strike: base.strike } : {}),
    ...(override.dstrike !== undefined ? { dstrike: override.dstrike } : base.dstrike !== undefined ? { dstrike: base.dstrike } : {}),
    ...(override.vanish !== undefined ? { vanish: override.vanish } : base.vanish !== undefined ? { vanish: base.vanish } : {}),
    ...(override.webHidden !== undefined ? { webHidden: override.webHidden } : base.webHidden !== undefined ? { webHidden: base.webHidden } : {}),
    ...(override.specVanish !== undefined ? { specVanish: override.specVanish } : base.specVanish !== undefined ? { specVanish: base.specVanish } : {}),
    ...(override.color !== undefined ? { color: override.color } : base.color !== undefined ? { color: base.color } : {}),
    ...(override.shdFill !== undefined ? { shdFill: override.shdFill } : base.shdFill !== undefined ? { shdFill: base.shdFill } : {}),
    ...(override.highlight !== undefined ? { highlight: override.highlight } : base.highlight !== undefined ? { highlight: base.highlight } : {}),
    ...(override.sz !== undefined ? { sz: override.sz } : base.sz !== undefined ? { sz: base.sz } : {}),
    ...(override.charScale !== undefined ? { charScale: override.charScale } : base.charScale !== undefined ? { charScale: base.charScale } : {}),
  };
}

function parseStyleFormatting(pkg: DocxPackage): StyleFormattingContext {
  const empty: StyleFormattingContext = {
    defaults: {},
    styles: new Map(),
    defaultTableStyleId: null,
    defaultParagraphStyleId: null,
    defaultCharacterStyleId: null,
  };
  if (!pkg.hasPart(STYLES_PART)) return empty;
  let root: Element | null;
  try {
    root = pkg.part(STYLES_PART).documentElement;
  } catch {
    return empty;
  }
  if (root === null) return empty;

  let defaults: RunFormatFlags = {};
  const styles = new Map<string, StyleDef>();
  let defaultTableStyleId: string | null = null;
  let defaultParagraphStyleId: string | null = null;
  let defaultCharacterStyleId: string | null = null;

  for (const child of children(root)) {
    if (isW(child, 'docDefaults')) {
      for (const d of children(child)) {
        if (!isW(d, 'rPrDefault')) continue;
        for (const rPr of children(d)) {
          if (isW(rPr, 'rPr')) defaults = overlayFlags(defaults, readRPrFlags(rPr));
        }
      }
    } else if (isW(child, 'style')) {
      const id = attr(child, 'styleId');
      if (id === null) continue;
      const type = attr(child, 'type');
      const defAttr = attr(child, 'default')?.trim().toLowerCase();
      const isDefault = defAttr === '1' || defAttr === 'true';
      let basedOn: string | null = null;
      let flags: RunFormatFlags = {};
      for (const sc of children(child)) {
        if (isW(sc, 'basedOn')) basedOn = attr(sc, 'val');
        else if (isW(sc, 'rPr')) flags = overlayFlags(flags, readRPrFlags(sc));
        else if (isW(sc, 'tblStylePr') && attr(sc, 'type') === 'wholeTable') {
          for (const tsp of children(sc)) {
            if (isW(tsp, 'rPr')) flags = overlayFlags(flags, readRPrFlags(tsp));
          }
        }
      }
      styles.set(id, { id, type, basedOn, flags });
      if (isDefault && type === 'table') defaultTableStyleId = id;
      if (isDefault && type === 'paragraph') defaultParagraphStyleId = id;
      if (isDefault && type === 'character') defaultCharacterStyleId = id;
    }
  }

  return { defaults, styles, defaultTableStyleId, defaultParagraphStyleId, defaultCharacterStyleId };
}

function resolveStyleChainFlags(ctx: StyleFormattingContext, styleId: string | null): RunFormatFlags {
  if (!styleId) return {};
  const chain: StyleDef[] = [];
  const visited = new Set<string>();
  let cur: string | null = styleId;
  while (cur && !visited.has(cur) && chain.length < 32) {
    visited.add(cur);
    const def = ctx.styles.get(cur);
    if (!def) break;
    chain.push(def);
    cur = def.basedOn;
  }
  let merged: RunFormatFlags = {};
  for (let i = chain.length - 1; i >= 0; i--) {
    merged = overlayFlags(merged, chain[i]!.flags);
  }
  return merged;
}

function resolveRunFormatting(
  r: Element,
  pStyleId: string | null,
  styleCtx?: StyleFormattingContext,
  tblStyleId: string | null = null,
  inheritedBgFill: string | null = null,
): ResolvedRunFormat {
  let merged: RunFormatFlags = {};
  if (styleCtx) {
    merged = overlayFlags(merged, styleCtx.defaults);
    if (tblStyleId !== null || styleCtx.defaultTableStyleId !== null) {
      if (tblStyleId !== null) {
        merged = overlayFlags(merged, resolveStyleChainFlags(styleCtx, tblStyleId));
      }
    }
    merged = overlayFlags(merged, resolveStyleChainFlags(styleCtx, pStyleId ?? styleCtx.defaultParagraphStyleId));
  }
  let directRPr: Element | null = null;
  let rStyleId: string | null = null;
  for (const child of children(r)) {
    if (!isW(child, 'rPr')) continue;
    directRPr = child;
    for (const rc of children(child)) {
      if (isW(rc, 'rStyle')) rStyleId = attr(rc, 'val');
    }
    break;
  }
  if (styleCtx) {
    merged = overlayFlags(merged, resolveStyleChainFlags(styleCtx, rStyleId ?? styleCtx.defaultCharacterStyleId));
  }
  merged = overlayFlags(merged, readRPrFlags(directRPr));

  const strikeKind = merged.dstrike ? 'dstrike' : merged.strike ? 'strike' : null;
  let hiddenKind: ResolvedRunFormat['hiddenKind'] = merged.vanish
    ? 'vanish'
    : merged.webHidden
      ? 'webHidden'
      : merged.specVanish
        ? 'specVanish'
        : null;

  if (hiddenKind === null && merged.color) {
    const fgRgb = parseHexRgb(merged.color);
    if (fgRgb) {
      const highlightHex = merged.highlight ? (HIGHLIGHT_RGB[merged.highlight] ?? null) : null;
      const bgHex = highlightHex ?? merged.shdFill ?? inheritedBgFill ?? 'FFFFFF';
      const bgRgb = parseHexRgb(bgHex) ?? [255, 255, 255];
      const fgLum = rgbLuminance(fgRgb);
      const bgLum = rgbLuminance(bgRgb);
      if (bgLum >= 0.92 && fgLum >= 0.95) {
        hiddenKind = 'whiteText';
      } else if (Math.abs(fgLum - bgLum) <= 0.04 && rgbDistance(fgRgb, bgRgb) <= 18) {
        hiddenKind = 'whiteText';
      }
    }
  }

  if (hiddenKind === null) {
    if (
      (merged.sz !== undefined && merged.sz !== null && merged.sz <= 2) ||
      (merged.charScale !== undefined && merged.charScale !== null && merged.charScale <= 5)
    ) {
      hiddenKind = 'microText';
    }
  }

  return {
    struck: strikeKind !== null,
    hidden: hiddenKind !== null,
    strikeKind,
    hiddenKind,
  };
}

/** All runs of a paragraph — every `w:r` beneath it, in order, wherever it
 * sits (direct, in a hyperlink, in a change wrapper, in a field). */
export function runsOf(
  p: Element,
  styleCtx?: StyleFormattingContext,
  pStyleId: string | null = null,
  tblStyleId: string | null = null,
  inheritedBgFill: string | null = null,
): DocxRun[] {
  const out: DocxRun[] = [];
  for (const node of descendants(p)) {
    if (!isW(node, 'r')) continue;
    const fmt = resolveRunFormatting(node, pStyleId, styleCtx, tblStyleId, inheritedBgFill);
    out.push({
      element: node,
      text: runText(node),
      change: changeAncestor(node, p),
      inHyperlink: hyperlinkAncestor(node, p),
      dropped: droppedContent(node),
      struck: fmt.struck,
      hidden: fmt.hidden,
      strikeKind: fmt.strikeKind,
      hiddenKind: fmt.hiddenKind,
    });
  }
  return out;
}

/** The runs the given view keeps. Accept-all is `get_runs`: not under a
 * deletion. Reject-all: not under an insertion. */
export function runsFor(p: DocxParagraph, view: TextView): DocxRun[] {
  return p.runs.filter(r => (view === 'accept' ? r.change?.kind !== 'del' : r.change?.kind !== 'ins'));
}

export function textOf(p: DocxParagraph, view: TextView): string {
  return runsFor(p, view)
    .map(r => r.text)
    .join('');
}

function styleOf(p: Element): string | null {
  for (const pPr of children(p)) {
    if (!isW(pPr, 'pPr')) continue;
    for (const child of children(pPr)) if (isW(child, 'pStyle')) return attr(child, 'val');
  }
  return null;
}

function numberingOf(p: Element): Numbering | null {
  for (const pPr of children(p)) {
    if (!isW(pPr, 'pPr')) continue;
    for (const child of children(pPr)) {
      if (!isW(child, 'numPr')) continue;
      let numId: string | null = null;
      let level = 0;
      for (const n of children(child)) {
        if (isW(n, 'numId')) numId = attr(n, 'val');
        if (isW(n, 'ilvl')) level = Number(attr(n, 'val') ?? '0') || 0;
      }
      return numId === null ? null : { numId, level };
    }
  }
  return null;
}

/** `w:tcPr/w:gridSpan/@w:val`, at least 1. */
function gridSpanOf(tc: Element): number {
  for (const tcPr of children(tc)) {
    if (!isW(tcPr, 'tcPr')) continue;
    for (const c of children(tcPr)) {
      if (!isW(c, 'gridSpan')) continue;
      const n = Number(attr(c, 'val') ?? '1');
      return Number.isInteger(n) && n > 1 ? n : 1;
    }
  }
  return 1;
}

function commentIdsOf(p: Element): string[] {
  const ids = new Set<string>();
  for (const node of descendants(p)) {
    if (node.namespaceURI !== W_NS) continue;
    if (node.localName === 'commentRangeStart' || node.localName === 'commentReference') {
      const id = attr(node, 'id');
      if (id !== null) ids.add(id);
    }
  }
  return [...ids].sort();
}

// ── Numbering ──────────────────────────────────────────────────────────────

interface Level {
  start: number;
  numFmt: string;
  lvlText: string;
}

interface NumberingDefs {
  /** numId → levels by ilvl. */
  nums: Map<string, Level[]>;
}

function parseNumbering(pkg: DocxPackage): NumberingDefs {
  const nums = new Map<string, Level[]>();
  if (!pkg.hasPart(NUMBERING_PART)) return { nums };
  const root = pkg.part(NUMBERING_PART).documentElement;
  if (root === null) return { nums };
  const abstracts = new Map<string, Level[]>();
  for (const abs of children(root)) {
    if (!isW(abs, 'abstractNum')) continue;
    const id = attr(abs, 'abstractNumId');
    if (id === null) continue;
    const levels: Level[] = [];
    for (const lvl of children(abs)) {
      if (!isW(lvl, 'lvl')) continue;
      const ilvl = Number(attr(lvl, 'ilvl') ?? '0') || 0;
      let start = 1;
      let numFmt = 'decimal';
      let lvlText = '';
      for (const c of children(lvl)) {
        if (isW(c, 'start')) start = Number(attr(c, 'val') ?? '1') || 1;
        else if (isW(c, 'numFmt')) numFmt = attr(c, 'val') ?? 'decimal';
        else if (isW(c, 'lvlText')) lvlText = attr(c, 'val') ?? '';
      }
      levels[ilvl] = { start, numFmt, lvlText };
    }
    abstracts.set(id, levels);
  }
  for (const num of children(root)) {
    if (!isW(num, 'num')) continue;
    const numId = attr(num, 'numId');
    if (numId === null) continue;
    let absId: string | null = null;
    for (const c of children(num)) if (isW(c, 'abstractNumId')) absId = attr(c, 'val');
    const levels = absId === null ? undefined : abstracts.get(absId);
    if (levels !== undefined) nums.set(numId, levels);
  }
  return { nums };
}

const ROMAN: Array<[number, string]> = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];

export function formatNumber(n: number, fmt: string): string {
  switch (fmt) {
    case 'lowerLetter':
      return String.fromCharCode(96 + ((n - 1) % 26) + 1).repeat(Math.ceil(n / 26));
    case 'upperLetter':
      return String.fromCharCode(64 + ((n - 1) % 26) + 1).repeat(Math.ceil(n / 26));
    case 'lowerRoman':
    case 'upperRoman': {
      let rest = n;
      let out = '';
      for (const [value, sym] of ROMAN) while (rest >= value) {
        out += sym;
        rest -= value;
      }
      return fmt === 'lowerRoman' ? out.toLowerCase() : out;
    }
    case 'bullet':
      return '•';
    case 'none':
      return '';
    default:
      return String(n);
  }
}

/** Renders `lvlText` (`%1.%2.`) with the counters for each level. */
function renderLabel(levels: Level[], counters: number[], level: number): string {
  const def = levels[level];
  if (def === undefined) return '';
  if (def.numFmt === 'bullet') return '•';
  return def.lvlText.replace(/%(\d)/g, (_m, d: string) => {
    const l = Number(d) - 1;
    const c = counters[l];
    const fmt = levels[l]?.numFmt ?? 'decimal';
    return c === undefined ? '' : formatNumber(c, fmt);
  });
}

// ── The model ──────────────────────────────────────────────────────────────

export class DocxModel {
  readonly paragraphs: DocxParagraph[] = [];
  readonly tables: DocxTable[] = [];
  /** Non-metadata XML elements encountered in body/tables/rows/cells that the model does not walk. */
  readonly unhandledElements: string[] = [];
  readonly pkg: DocxPackage;

  constructor(pkg: DocxPackage) {
    this.pkg = pkg;
    const body = this.bodyElement();
    let bodyIndex = 0;

    const COMMON_METADATA_TAGS = new Set([
      'bookmarkStart',
      'bookmarkEnd',
      'proofErr',
      'permStart',
      'permEnd',
      'commentRangeStart',
      'commentRangeEnd',
      'moveFromRangeStart',
      'moveFromRangeEnd',
      'customXmlInsRangeStart',
      'customXmlInsRangeEnd',
      'customXmlDelRangeStart',
      'customXmlDelRangeEnd',
      'customXmlMoveFromRangeStart',
      'customXmlMoveFromRangeEnd',
      'customXmlMoveToRangeStart',
      'customXmlMoveToRangeEnd',
    ]);
    const BLOCK_METADATA_TAGS = new Set([...COMMON_METADATA_TAGS, 'sectPr']);
    const TABLE_METADATA_TAGS = new Set([...COMMON_METADATA_TAGS, 'tblPr', 'tblGrid']);
    const ROW_METADATA_TAGS = new Set([...COMMON_METADATA_TAGS, 'trPr', 'tblPrEx']);
    const CELL_METADATA_TAGS = new Set([...COMMON_METADATA_TAGS, 'tcPr']);
    const INLINE_WRAPPER_TAGS = new Set([
      'hyperlink',
      'ins',
      'del',
      'moveTo',
      'moveFrom',
      'customXml',
      'smartTag',
      'fldSimple',
      'dir',
      'bdo',
    ]);
    const INLINE_METADATA_TAGS = new Set([
      ...COMMON_METADATA_TAGS,
      'pPr',
      'sdtPr',
      'sdtEndPr',
      'customXmlPr',
      'smartTagPr',
    ]);

    const ALLOWED_RPR_TAGS = new Set([
      'rStyle',
      'rFonts',
      'b',
      'bCs',
      'i',
      'iCs',
      'caps',
      'smallCaps',
      'strike',
      'dstrike',
      'outline',
      'shadow',
      'emboss',
      'imprint',
      'noProof',
      'snapToGrid',
      'vanish',
      'webHidden',
      'color',
      'spacing',
      'w',
      'kern',
      'position',
      'sz',
      'szCs',
      'highlight',
      'u',
      'effect',
      'bdr',
      'shd',
      'fitText',
      'vertAlign',
      'rtl',
      'cs',
      'em',
      'lang',
      'eastAsianLayout',
      'specVanish',
      'oMath',
    ]);
    const ALLOWED_RUN_CHILD_TAGS = new Set([
      'rPr',
      't',
      'delText',
      'tab',
      'br',
      'cr',
      'noBreakHyphen',
      'softHyphen',
      'sym',
      'lastRenderedPageBreak',
      'commentReference',
      'pgNum',
      'ptab',
      'drawing',
      'pict',
      'object',
      'footnoteReference',
      'endnoteReference',
      'instrText',
      'delInstrText',
      'fldChar',
      'separator',
      'continuationSeparator',
      'footnoteRef',
      'endnoteRef',
      'year',
      'month',
      'day',
      'annotationRef',
    ]);

    const styleCtx = parseStyleFormatting(pkg);

    const hasWTag = (el: Element, local: string): boolean =>
      el.namespaceURI === W_NS && el.localName === local;

    const tblStyleOf = (tbl: Element): string | null => {
      for (const c of children(tbl)) {
        if (!hasWTag(c, 'tblPr')) continue;
        for (const pr of children(c)) {
          if (hasWTag(pr, 'tblStyle')) return attr(pr, 'val');
        }
      }
      return styleCtx.defaultTableStyleId;
    };

    const shdFillOf = (el: Element, prTag: 'pPr' | 'tcPr'): string | null => {
      for (const c of children(el)) {
        if (!hasWTag(c, prTag)) continue;
        for (const pr of children(c)) {
          if (hasWTag(pr, 'shd')) {
            const fill = normalizeColorVal(attr(pr, 'fill'));
            if (fill !== undefined) return fill;
          }
        }
      }
      return null;
    };

    const recordUnhandled = (el: Element, context: string): void => {
      const name = el.nodeName || el.localName || 'unknown';
      if (hasWTag(el, 'altChunk')) {
        this.unhandledElements.push(`${context}: w:altChunk embedded document chunk was not extracted`);
        return;
      }
      this.unhandledElements.push(`${context}: unhandled element <${name}> was not extracted`);
    };

    const scanRunUnhandledChildren = (r: Element, location: string): void => {
      for (const c of children(r)) {
        if (hasWTag(c, 'rPr')) {
          for (const prop of children(c)) {
            if (prop.namespaceURI !== W_NS || !ALLOWED_RPR_TAGS.has(prop.localName ?? '')) {
              recordUnhandled(prop, `${location}/w:rPr`);
            }
          }
        } else if (c.namespaceURI !== W_NS || !ALLOWED_RUN_CHILD_TAGS.has(c.localName ?? '')) {
          recordUnhandled(c, `${location}/w:r`);
        }
      }
    };

    const rowChangeOf = (tr: Element): 'ins' | 'del' | null => {
      for (const c of children(tr)) {
        if (!hasWTag(c, 'trPr')) continue;
        for (const pr of children(c)) {
          if (hasWTag(pr, 'del')) return 'del';
          if (hasWTag(pr, 'ins')) return 'ins';
        }
      }
      return null;
    };

    const cellChangeOf = (tc: Element, inheritedRowChange: 'ins' | 'del' | null): 'ins' | 'del' | 'merge' | null => {
      let own: 'ins' | 'del' | 'merge' | null = null;
      for (const c of children(tc)) {
        if (!hasWTag(c, 'tcPr')) continue;
        for (const pr of children(c)) {
          if (hasWTag(pr, 'cellDel')) own = 'del';
          else if (hasWTag(pr, 'cellIns') && own !== 'del') own = 'ins';
          else if (hasWTag(pr, 'cellMerge') && own === null) own = 'merge';
        }
      }
      if (own === 'del' || inheritedRowChange === 'del') return 'del';
      return own ?? inheritedRowChange;
    };

    const scanParagraphUnhandledChildren = (container: Element, location: string): void => {
      for (const c of children(container)) {
        if (hasWTag(c, 'r')) {
          scanRunUnhandledChildren(c, location);
          continue;
        }
        if (hasWTag(c, 'sdt')) {
          walkSdtChildren(c, location, sdtContent => {
            scanParagraphUnhandledChildren(sdtContent, location);
          });
        } else if (c.namespaceURI === W_NS && INLINE_WRAPPER_TAGS.has(c.localName ?? '')) {
          scanParagraphUnhandledChildren(c, location);
        } else if (c.namespaceURI === W_NS && INLINE_METADATA_TAGS.has(c.localName ?? '')) {
          continue;
        } else {
          recordUnhandled(c, location);
        }
      }
    };

    const walkSdtChildren = (
      sdt: Element,
      context: string,
      onContent: (sdtContent: Element) => void,
    ): void => {
      let sawContent = false;
      for (const c of children(sdt)) {
        if (hasWTag(c, 'sdtContent')) {
          sawContent = true;
          onContent(c);
        } else if (hasWTag(c, 'sdtPr') || hasWTag(c, 'sdtEndPr')) {
          continue;
        } else if (c.namespaceURI === W_NS && COMMON_METADATA_TAGS.has(c.localName ?? '')) {
          continue;
        } else {
          recordUnhandled(c, `${context}/w:sdt`);
        }
      }
      if (!sawContent) {
        this.unhandledElements.push(`${context}: w:sdt without w:sdtContent was not extracted`);
      }
    };

    const walkRowCells = (
      container: Element,
      tableIndex: number,
      rowIndex: number,
      row: number[][],
      cellIndexRef: { value: number },
      context: string,
      rowChange: 'ins' | 'del' | null,
      tblStyleId: string | null,
    ): void => {
      for (const tc of children(container)) {
        if (hasWTag(tc, 'tc')) {
          const paras: number[] = [];
          const effectiveCellChange = cellChangeOf(tc, rowChange);
          const cellBgFill = shdFillOf(tc, 'tcPr');
          walkBlocks(
            tc,
            { table: tableIndex, row: rowIndex, cell: cellIndexRef.value },
            paras,
            { value: 0 },
            effectiveCellChange,
            tblStyleId,
            cellBgFill,
          );
          row.push(paras);
          // python-docx numbers cells by GRID column: a cell spanning two
          // columns occupies two indices, so the cell after it is
          // `cell[2]`. The location grammar follows that, or a
          // `match.location` written for the Python script would miss.
          cellIndexRef.value += gridSpanOf(tc);
        } else if (hasWTag(tc, 'sdt')) {
          walkSdtChildren(tc, context, sdtContent => {
            walkRowCells(sdtContent, tableIndex, rowIndex, row, cellIndexRef, `${context}/w:sdt`, rowChange, tblStyleId);
          });
        } else if (hasWTag(tc, 'customXml')) {
          walkRowCells(tc, tableIndex, rowIndex, row, cellIndexRef, `${context}/w:customXml`, rowChange, tblStyleId);
        } else if (
          tc.namespaceURI === W_NS &&
          (ROW_METADATA_TAGS.has(tc.localName ?? '') || tc.localName === 'customXmlPr')
        ) {
          continue;
        } else {
          recordUnhandled(tc, context);
        }
      }
    };

    const walkTableRows = (
      container: Element,
      table: DocxTable,
      rowIndexRef: { value: number },
      context: string,
      tblStyleId: string | null,
    ): void => {
      for (const tr of children(container)) {
        if (hasWTag(tr, 'tr')) {
          const rowIndex = rowIndexRef.value;
          const row: number[][] = [];
          const cellIndexRef = { value: 0 };
          walkRowCells(
            tr,
            table.index,
            rowIndex,
            row,
            cellIndexRef,
            `table[${table.index}].row[${rowIndex}]`,
            rowChangeOf(tr),
            tblStyleId,
          );
          table.rows.push(row);
          rowIndexRef.value += 1;
        } else if (hasWTag(tr, 'sdt')) {
          walkSdtChildren(tr, context, sdtContent => {
            walkTableRows(sdtContent, table, rowIndexRef, `${context}/w:sdt`, tblStyleId);
          });
        } else if (hasWTag(tr, 'customXml')) {
          walkTableRows(tr, table, rowIndexRef, `${context}/w:customXml`, tblStyleId);
        } else if (
          tr.namespaceURI === W_NS &&
          (TABLE_METADATA_TAGS.has(tr.localName ?? '') || tr.localName === 'customXmlPr')
        ) {
          continue;
        } else {
          recordUnhandled(tr, context);
        }
      }
    };

    const walkBlocks = (
      container: Element,
      inCell: { table: number; row: number; cell: number } | null,
      cellParas: number[] | null,
      cellPRef: { value: number } = { value: 0 },
      cellChange: 'ins' | 'del' | 'merge' | null = null,
      tblStyleId: string | null = null,
      cellBgFill: string | null = null,
    ): void => {
      const context =
        inCell === null ? 'body' : `table[${inCell.table}].row[${inCell.row}].cell[${inCell.cell}]`;
      const ignoredTags = inCell === null ? BLOCK_METADATA_TAGS : CELL_METADATA_TAGS;
      for (const child of children(container)) {
        if (hasWTag(child, 'p')) {
          const location =
            inCell === null
              ? `body[${bodyIndex++}]`
              : `table[${inCell.table}].row[${inCell.row}].cell[${inCell.cell}].p[${cellPRef.value++}]`;
          const index = this.paragraphs.length;
          const pStyle = styleOf(child);
          const pBgFill = shdFillOf(child, 'pPr') ?? cellBgFill;
          scanParagraphUnhandledChildren(child, location);
          this.paragraphs.push({
            element: child,
            index,
            location,
            cell: inCell,
            style: pStyle,
            numbering: numberingOf(child),
            numberLabel: null,
            runs: runsOf(child, styleCtx, pStyle, tblStyleId, pBgFill),
            commentIds: commentIdsOf(child),
            cellChange,
          });
          cellParas?.push(index);
        } else if (hasWTag(child, 'tbl')) {
          const tableIndex = this.tables.length;
          const table: DocxTable = { index: tableIndex, element: child, rows: [] };
          this.tables.push(table);
          const rowIndexRef = { value: 0 };
          walkTableRows(child, table, rowIndexRef, `table[${tableIndex}]`, tblStyleOf(child));
        } else if (hasWTag(child, 'sdt')) {
          // A content control: its `w:sdtContent` holds ordinary blocks.
          walkSdtChildren(child, context, sdtContent => {
            walkBlocks(sdtContent, inCell, cellParas, cellPRef, cellChange, tblStyleId, cellBgFill);
          });
        } else if (hasWTag(child, 'customXml')) {
          // A customXml wrapper around blocks (w:customXmlPr holds metadata).
          walkBlocks(child, inCell, cellParas, cellPRef, cellChange, tblStyleId, cellBgFill);
        } else if (
          child.namespaceURI === W_NS &&
          (ignoredTags.has(child.localName ?? '') || child.localName === 'customXmlPr')
        ) {
          continue;
        } else {
          recordUnhandled(child, context);
        }
      }
    };
    walkBlocks(body, null, null);
    this.applyNumbering();
  }

  private bodyElement(): Element {
    const root = this.pkg.document.documentElement;
    if (root === null) throw new Error('word/document.xml has no root');
    for (const c of children(root)) if (isW(c, 'body')) return c;
    throw new Error('word/document.xml has no w:body');
  }

  /** Walks the paragraphs in order, keeping a counter per (numId, level)
   * the way Word does: a paragraph at level L bumps L and resets everything
   * deeper; a level that has not started yet begins at its `start`. */
  private applyNumbering(): void {
    const defs = parseNumbering(this.pkg);
    if (defs.nums.size === 0) return;
    const counters = new Map<string, number[]>();
    for (const p of this.paragraphs) {
      if (p.numbering === null) continue;
      const levels = defs.nums.get(p.numbering.numId);
      if (levels === undefined) continue;
      const key = p.numbering.numId;
      const state = counters.get(key) ?? [];
      const level = p.numbering.level;
      for (let l = 0; l < level; l += 1) if (state[l] === undefined) state[l] = levels[l]?.start ?? 1;
      state[level] = state[level] === undefined ? (levels[level]?.start ?? 1) : state[level]! + 1;
      state.length = level + 1;
      counters.set(key, state);
      p.numberLabel = renderLabel(levels, state, level);
    }
  }

  /** Every element, for callers that need the raw tree (extract's comment
   * anchors, the non-body scans). */
  get document(): Document {
    return this.pkg.document;
  }
}

export function modelOf(pkg: DocxPackage): DocxModel {
  return new DocxModel(pkg);
}

export interface DocxComment {
  id: string;
  author: string;
  date: string;
  initials: string;
  /** The comment's paragraphs' `w:t` text, joined with single spaces and
   * trimmed — `extract_redlines` reads it this way. */
  text: string;
}

/** The comments part, in file order; empty when the document has none. */
export function commentsOf(pkg: DocxPackage): DocxComment[] {
  if (!pkg.hasPart(COMMENTS_PART)) return [];
  const root = pkg.part(COMMENTS_PART).documentElement;
  if (root === null) return [];
  const out: DocxComment[] = [];
  for (const c of children(root)) {
    if (!isW(c, 'comment')) continue;
    const texts: string[] = [];
    for (const node of descendants(c)) if (isW(node, 't')) texts.push(node.textContent ?? '');
    out.push({
      id: attr(c, 'id') ?? '',
      author: attr(c, 'author') ?? '',
      date: attr(c, 'date') ?? '',
      initials: attr(c, 'initials') ?? '',
      text: texts.join(' ').trim(),
    });
  }
  return out;
}

export { children, descendants, isW, attr };
