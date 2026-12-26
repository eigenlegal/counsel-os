import type { Document, Element, Node } from '@xmldom/xmldom';
import type { DocxPackage } from './docx/package';
import { paragraphViews } from './docx/rounds';

export interface BracketItem {
  /** Full bracketed text including `[` and `]`. */
  text: string;
  /** Inner text inside brackets, trimmed. */
  inner: string;
  /** Nearest section heading or part name (e.g. header1, footer1, footnotes). */
  section: string;
  /** Surrounding sentence/snippet for immediate lawyer orientation. */
  context: string;
  /** 0-based paragraph or line index. */
  index: number;
}

export interface BracketScanReport {
  path: string;
  count: number;
  items: BracketItem[];
}

const EDITORIAL_BENIGN_RE =
  /^(?:sic|emphasis\s+added|emphasis\s+supplied|emphasis\s+omitted|internal\s+citations?\s+omitted|citations?\s+omitted|footnotes?\s+omitted|alteration\s+in\s+original|intentionally\s+(?:left\s+)?blank|intentionally\s+omitted|reserved)$/i;

const FOOTNOTE_INDEX_RE = /^(?:\d{1,3}|[a-z]|[ivxlcdm]{1,5})$/i;
const CONTRACT_UNIT_AFTER_RE =
  /^\s*(?:business\s+days?|calendar\s+days?|days?|months?|years?|weeks?|hours?|%|percent|dollars?|usd|eur|gbp|times?|x\b)/i;

const HEADING_RE = /^(?:#{1,4}\s+|(?:section|article)\s+\d+|\d+(?:\.\d+)*\.?\s+[A-Z])/i;

function snippetAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 55);
  const to = Math.min(text.length, end + 55);
  const prefix = from > 0 ? '…' : '';
  const suffix = to < text.length ? '…' : '';
  return `${prefix}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${suffix}`;
}

/**
 * Balanced-bracket scanner supporting nested brackets (`[Insert [Party] name]`),
 * blank placeholders (`[   ]`, `[___]`, `[●]`, `[X]`), numeric blanks (`[30] days`),
 * and long placeholders (>180 chars) while skipping Markdown links and benign legal marks (H5).
 */
function scanParagraph(
  text: string,
  index: number,
  section: string,
  isMarkdown: boolean,
  out: BracketItem[],
): void {
  // L6: Single-pass O(n) stack scan so 60,000+ unclosed `[` chars run in <1ms (zero quadratic blowup).
  const openStack: number[] = [];
  const spans: Array<{ start: number; end: number }> = [];

  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx];
    if (ch === '[') {
      openStack.push(idx);
    } else if (ch === ']' && openStack.length > 0) {
      const start = openStack.pop()!;
      const end = idx + 1;
      while (spans.length > 0 && spans[spans.length - 1]!.start > start) {
        spans.pop();
      }
      spans.push({ start, end });
    }
  }

  for (const { start: startIdx, end: endIdx } of spans) {
    const full = text.slice(startIdx, endIdx);
    const rawInner = text.slice(startIdx + 1, endIdx - 1);
    const inner = rawInner.trim();
    const after = text.slice(endIdx);

    // Empty `[]` with zero chars inside is not a drafting blank; `[   ]` WITH spaces IS a blank!
    if (rawInner.length === 0) continue;

    // Skip Markdown links `[label](url)` and reference links `[label][ref]`
    if (isMarkdown && (after.startsWith('(') || after.startsWith('['))) {
      continue;
    }
    // Skip Markdown task list checkboxes `- [ ]` / `- [x]` at line start
    if (isMarkdown && startIdx <= 4 && /^\s*[-*]\s*$/.test(text.slice(0, startIdx)) && /^[ xX]$/.test(rawInner)) {
      continue;
    }

    // Skip legal editorial marks like `[sic]`, `[emphasis added]`, `[intentionally omitted]`
    if (inner && EDITORIAL_BENIGN_RE.test(inner)) continue;

    // Skip single-letter `[a]` or footnote `[1]` ONLY when NOT `[X]` placeholder and NOT followed by contract units like `[30] days`
    if (
      inner &&
      FOOTNOTE_INDEX_RE.test(inner) &&
      inner.toLowerCase() !== 'x' &&
      !CONTRACT_UNIT_AFTER_RE.test(after)
    ) {
      continue;
    }

    out.push({
      text: full,
      inner: inner || '(blank)',
      section,
      context: snippetAround(text, startIdx, endIdx),
      index,
    });
  }
}

/**
 * Deterministically scans plain text or Markdown for unresolved `[bracketed]`
 * drafting placeholders (e.g. `[INSERT DATE]`, `[●]`, `[30] days`, `[   ]`, `[X]`).
 */
export function scanTextBrackets(text: string, path = '', isMarkdown = true): BracketScanReport {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const items: BracketItem[] = [];
  let section = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (HEADING_RE.test(trimmed) && trimmed.length <= 120) {
      section = trimmed.replace(/^#+\s*/, '').slice(0, 80);
    }
    scanParagraph(line, i, section, isMarkdown, items);
  }

  return { path, count: items.length, items };
}

function extractAcceptedXmlPartText(xmlPart: Document): string[] {
  // Walk all `<w:p>` elements, collecting text from `<w:t>` NOT inside `<w:del>` so deleted brackets are excluded
  const paragraphs: string[] = [];
  const pNodes = xmlPart.getElementsByTagNameNS('*', 'p');
  for (let i = 0; i < pNodes.length; i++) {
    const p = pNodes.item(i);
    if (!p) continue;
    const chunks: string[] = [];
    const walk = (node: Node) => {
      const local = (node as Element).localName ?? node.nodeName;
      if (local === 'del' || local === 'delText' || local === 'instrText') return;
      if (local === 't') {
        chunks.push(node.textContent ?? '');
        return;
      }
      if (local === 'tab') {
        chunks.push(' ');
        return;
      }
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(p);
    const text = chunks.join('');
    if (text.trim()) paragraphs.push(text);
  }
  return paragraphs;
}

/**
 * Deterministically scans a Word `.docx` document's accepted (`revised`) view —
 * including body, tables, headers, footers, and footnotes — for unresolved
 * `[bracketed]` placeholders so deleted tracked-change brackets never false-positive (H5).
 */
export function scanDocxBrackets(pkg: DocxPackage, path = ''): BracketScanReport {
  const views = paragraphViews(pkg);
  const items: BracketItem[] = [];

  for (const v of views) {
    if (!v.revised) continue;
    scanParagraph(v.revised, v.paragraph_index, v.section_context, false, items);
  }

  // Also scan headers, footers, and footnotes parts (H5)
  const extraParts = pkg
    .partNames()
    .filter(name => /^word\/(?:header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(name));

  for (const partName of extraParts) {
    try {
      const dom = pkg.part(partName);
      if (!dom) continue;
      const label = partName.replace(/^word\/|\.xml$/gi, '');
      const paras = extractAcceptedXmlPartText(dom);
      for (let i = 0; i < paras.length; i++) {
        scanParagraph(paras[i]!, i, label, false, items);
      }
    } catch {
      /* skip hostile/unparseable extra part without failing body scan */
    }
  }

  return { path, count: items.length, items };
}
