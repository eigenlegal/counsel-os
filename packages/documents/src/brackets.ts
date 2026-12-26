import type { DocxPackage } from './docx/package';
import { paragraphViews } from './docx/rounds';

export interface BracketItem {
  /** Full bracketed text including `[` and `]`. */
  text: string;
  /** Inner text inside brackets, trimmed. */
  inner: string;
  /** Nearest section heading if detected. */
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

const BENIGN_BRACKET_RE =
  /^(?:\d{1,3}|[a-z]|[ivxlcdm]{1,5}|sic|emphasis\s+added|emphasis\s+supplied|emphasis\s+omitted|internal\s+citations?\s+omitted|citations?\s+omitted|footnotes?\s+omitted|alteration\s+in\s+original|intentionally\s+(?:left\s+)?blank|intentionally\s+omitted|reserved|x|\s)$/i;

const HEADING_RE = /^(?:#{1,4}\s+|(?:section|article)\s+\d+|\d+(?:\.\d+)*\.?\s+[A-Z])/i;

function snippetAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 55);
  const to = Math.min(text.length, end + 55);
  const prefix = from > 0 ? '…' : '';
  const suffix = to < text.length ? '…' : '';
  return `${prefix}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${suffix}`;
}

function scanParagraph(
  text: string,
  index: number,
  section: string,
  isMarkdown: boolean,
  out: BracketItem[],
): void {
  const re = /\[([^\]\r\n]{1,180})\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const full = m[0];
    const inner = m[1]!.trim();
    if (!inner) continue;
    // Skip markdown links `[label](url)` and reference links `[label][ref]`
    if (isMarkdown) {
      const nextChar = text[m.index + full.length];
      if (nextChar === '(' || nextChar === '[') continue;
    }
    // Skip benign footnote numbers, roman numerals, legal editorial marks
    if (BENIGN_BRACKET_RE.test(inner)) continue;
    out.push({
      text: full,
      inner,
      section,
      context: snippetAround(text, m.index, m.index + full.length),
      index,
    });
  }
}

/**
 * Deterministically scans plain text or Markdown for unresolved `[bracketed]`
 * drafting placeholders (e.g. `[INSERT DATE]`, `[●]`, `[TBD]`, `[Client to confirm]`).
 */
export function scanTextBrackets(text: string, path = '', isMarkdown = true): BracketScanReport {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const items: BracketItem[] = [];
  let section = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (HEADING_RE.test(line) && line.length <= 120) {
      section = line.replace(/^#+\s*/, '').slice(0, 80);
    }
    scanParagraph(line, i, section, isMarkdown, items);
  }

  return { path, count: items.length, items };
}

/**
 * Deterministically scans a Word `.docx` document's accepted (`revised`) view
 * for unresolved `[bracketed]` placeholders so deleted tracked-change brackets
 * never produce false positives.
 */
export function scanDocxBrackets(pkg: DocxPackage, path = ''): BracketScanReport {
  const views = paragraphViews(pkg);
  const items: BracketItem[] = [];

  for (const v of views) {
    if (!v.revised) continue;
    scanParagraph(v.revised, v.paragraph_index, v.section_context, false, items);
  }

  return { path, count: items.length, items };
}
