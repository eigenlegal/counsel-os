import { z } from 'zod';

export const BriefRecommendation = z.enum([
  'Sign as-is',
  'Sign with minor edits',
  'Push back on key terms',
  'Escalate / Do not sign',
]);
export type BriefRecommendation = z.infer<typeof BriefRecommendation>;

export const BriefDecisionItem = z.object({
  topic: z.string().min(1).max(160),
  impact: z.enum(['low', 'medium', 'high']).default('medium'),
  plainEnglishRisk: z.string().min(1).max(800),
  ourRecommendation: z.string().min(1).max(800),
  fallbackOption: z.string().max(600).optional(),
});
export type BriefDecisionItem = z.infer<typeof BriefDecisionItem>;

export const ClientDecisionBrief = z.object({
  title: z.string().min(1).max(200),
  matterTitle: z.string().max(200).optional(),
  counterparty: z.string().max(200).optional(),
  audience: z.string().max(120).default('Executive / Business Stakeholder'),
  recommendation: BriefRecommendation,
  dealSummary: z.string().min(1).max(2000),
  keyCommercialTerms: z
    .array(
      z.object({
        label: z.string().min(1).max(120),
        value: z.string().min(1).max(400),
      }),
    )
    .max(15)
    .default([]),
  decisions: z.array(BriefDecisionItem).max(15).default([]),
  nextStep: z.string().max(600).optional(),
  preparedDate: z.string().max(30).optional(),
});
export type ClientDecisionBrief = z.infer<typeof ClientDecisionBrief>;

function localDateIso(d: Date = new Date()): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function briefFileName(title: string, date: Date = new Date()): string {
  const safeStem = title
    .replace(/\.pdf$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 75);
  const stem = safeStem || 'Client Decision Brief';
  const hasBriefWord = /brief/i.test(stem);
  return `${stem}${hasBriefWord ? '' : ' - Client Decision Brief'} (${localDateIso(date)}).pdf`;
}

/**
 * Plain-English Markdown version of a Client Decision Brief for 1-click copy into
 * Slack, email, or executive memos.
 */
export function renderClientBriefMarkdown(brief: ClientDecisionBrief): string {
  const lines: string[] = [];
  lines.push(`**${brief.title}**`);
  const metaParts: string[] = [];
  if (brief.counterparty) metaParts.push(`Counterparty: ${brief.counterparty}`);
  metaParts.push(`Audience: ${brief.audience}`);
  metaParts.push(`Date: ${brief.preparedDate ?? localDateIso()}`);
  lines.push(metaParts.join(' · '));
  lines.push('');
  lines.push(`**Recommendation:** ${brief.recommendation}`);
  lines.push('');
  lines.push(brief.dealSummary);

  if (brief.keyCommercialTerms.length > 0) {
    lines.push('');
    lines.push('**Key Commercial Terms**');
    for (const term of brief.keyCommercialTerms) {
      lines.push(`- **${term.label}:** ${term.value}`);
    }
  }

  if (brief.decisions.length > 0) {
    lines.push('');
    lines.push('**Decisions & Plain-English Risk Summary**');
    for (const [idx, d] of brief.decisions.entries()) {
      lines.push(
        `- **${idx + 1}. ${d.topic} (${d.impact.toUpperCase()} impact):** ${d.plainEnglishRisk} Recommendation: ${d.ourRecommendation}${d.fallbackOption ? ` Fallback: ${d.fallbackOption}` : ''}`,
      );
    }
  }

  if (brief.nextStep) {
    lines.push('');
    lines.push(`**Next Step:** ${brief.nextStep}`);
  }
  return lines.join('\n');
}

// ── Pure Zero-Dependency WinAnsi Editorial PDF 1.4 Renderer ──────────────────

/**
 * Windows-1252 (WinAnsiEncoding) map for code points outside ISO-8859-1 (0x80..0x9F).
 * Preserves £, €, ×, §, accents (é, ü, ñ), smart quotes, em-dashes, and ™ faithfully (H4).
 */
const CP1252_EXTRA = new Map<number, number>([
  [0x20ac, 0x80], // €
  [0x201a, 0x82], // ‚
  [0x0192, 0x83], // ƒ
  [0x201e, 0x84], // „
  [0x2026, 0x85], // …
  [0x2020, 0x86], // †
  [0x2021, 0x87], // ‡
  [0x02c6, 0x88], // ˆ
  [0x2030, 0x89], // ‰
  [0x0160, 0x8a], // Š
  [0x2039, 0x8b], // ‹
  [0x0152, 0x8c], // Œ
  [0x017d, 0x8e], // Ž
  [0x2018, 0x91], // ‘
  [0x2019, 0x92], // ’
  [0x201c, 0x93], // “
  [0x201d, 0x94], // ”
  [0x2022, 0x95], // •
  [0x2013, 0x96], // –
  [0x2014, 0x97], // —
  [0x02dc, 0x98], // ˜
  [0x2122, 0x99], // ™
  [0x0161, 0x9a], // š
  [0x203a, 0x9b], // ›
  [0x0153, 0x9c], // œ
  [0x017e, 0x9e], // ž
  [0x0178, 0x9f], // Ÿ
]);

/**
 * Normalizes common legal/math Unicode characters to WinAnsi-representable text while
 * preserving newlines (`\n`) for paragraph wrapping (M5), and fails closed if any
 * character cannot be represented in WinAnsi (e.g. CJK/Cyrillic/Arabic) instead of
 * silently blanking client names or deal terms (H4).
 */
function normalizeForWinAnsi(input: string): string {
  const normalized = input
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\u2264/g, '<=') // ≤
    .replace(/\u2265/g, '>=') // ≥
    .replace(/\u2212/g, '-') // − (minus sign)
    .replace(/\u2260/g, '!=') // ≠
    .replace(/\u2248/g, '~') // ≈
    .replace(/\u00a0/g, ' ') // NBSP
    .replace(/\t/g, '  ');

  for (const ch of normalized) {
    if (ch === '\n') continue;
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) || CP1252_EXTRA.has(cp)) {
      continue;
    }
    throw new Error(
      `PDF export supports Latin/Western European characters (WinAnsi), but found unsupported character "${ch}" (U+${cp.toString(16).toUpperCase().padStart(4, '0')}). Use "Copy Client Brief" to copy full Unicode text.`,
    );
  }
  return normalized;
}

/** Encodes a single WinAnsi-validated line into a PDF literal string `(...)` using octal escapes for bytes >= 0x80. */
function encodePdfWinAnsiLiteral(line: string): string {
  let out = '';
  for (const ch of line) {
    const cp = ch.codePointAt(0)!;
    let byte: number;
    if (cp >= 0x20 && cp <= 0x7e) {
      byte = cp;
    } else if (cp >= 0xa0 && cp <= 0xff) {
      byte = cp;
    } else {
      byte = CP1252_EXTRA.get(cp) ?? 0x20;
    }
    if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x28) out += '\\(';
    else if (byte === 0x29) out += '\\)';
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return out;
}

// Adobe Standard Type1 Helvetica & Helvetica-Bold glyph widths (in 1/1000 em units, H5).
const HELV_WIDTHS: Record<string, number> = {
  ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667, "'": 191,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
  '8': 556, '9': 556, ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556,
  '@': 1015, A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278,
  J: 500, K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667,
  T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611, '[': 278, '\\': 278, ']': 278,
  '^': 469, _: 556, '`': 333, a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556,
  h: 556, i: 222, j: 222, k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556,
  r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500, '{': 334,
  '|': 260, '}': 334, '~': 584, '€': 556, '£': 556, '§': 556, '×': 584, '—': 1000,
  '–': 556, '…': 1000, '•': 350, '™': 1000, '‘': 222, '’': 222, '“': 333, '”': 333,
};

const HELV_BOLD_WIDTHS: Record<string, number> = {
  ' ': 278, '!': 333, '"': 474, '#': 556, '$': 556, '%': 889, '&': 722, "'": 238,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
  '8': 556, '9': 556, ':': 333, ';': 333, '<': 584, '=': 584, '>': 584, '?': 611,
  '@': 975, A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278,
  J: 556, K: 722, L: 611, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667,
  T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611, '[': 333, '\\': 278, ']': 333,
  '^': 584, _: 556, '`': 333, a: 556, b: 611, c: 556, d: 611, e: 556, f: 333, g: 611,
  h: 611, i: 278, j: 278, k: 556, l: 278, m: 889, n: 611, o: 611, p: 611, q: 611,
  r: 389, s: 556, t: 333, u: 611, v: 556, w: 778, x: 556, y: 556, z: 500, '{': 389,
  '|': 280, '}': 389, '~': 584, '€': 556, '£': 556, '§': 556, '×': 584, '—': 1000,
  '–': 556, '…': 1000, '•': 350, '™': 1000, '‘': 278, '’': 278, '“': 500, '”': 500,
};

function measureTextPt(text: string, size: number, bold: boolean): number {
  const table = bold ? HELV_BOLD_WIDTHS : HELV_WIDTHS;
  const fallback = bold ? 680 : 620;
  let units = 0;
  for (const ch of text) {
    units += table[ch] ?? fallback;
  }
  return (units / 1000) * size;
}

function splitLongWordToWidth(word: string, maxWidthPt: number, size: number, bold: boolean): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const ch of word) {
    const candidate = current + ch;
    if (current && measureTextPt(candidate, size, bold) > maxWidthPt) {
      chunks.push(current);
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Wraps WinAnsi text accurately to `maxWidthPt` using Helvetica/Helvetica-Bold glyph metrics,
 * preserving paragraph breaks (`\n`, M5) and splitting long unbroken tokens/URLs in ALL branches (H5).
 */
function wrapTextToWidth(text: string, maxWidthPt: number, size: number, bold: boolean): string[] {
  const safe = normalizeForWinAnsi(text);
  const out: string[] = [];
  for (const para of safe.split('\n')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (measureTextPt(candidate, size, bold) <= maxWidthPt) {
        line = candidate;
      } else {
        if (line) {
          out.push(line);
          line = '';
        }
        if (measureTextPt(word, size, bold) <= maxWidthPt) {
          line = word;
        } else {
          // H5: Split overly long tokens (e.g. URLs) in BOTH empty and non-empty branches!
          const pieces = splitLongWordToWidth(word, maxWidthPt, size, bold);
          for (let i = 0; i < pieces.length - 1; i++) {
            out.push(pieces[i]!);
          }
          line = pieces[pieces.length - 1] ?? '';
        }
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/**
 * Generates a crisp, multi-page, zero-dependency editorial PDF 1.4 document of a
 * Plain-English Client Decision Brief using built-in Type1 Helvetica fonts with
 * full WinAnsiEncoding and exact glyph-width wrapping.
 */
export function renderClientBriefPdf(brief: ClientDecisionBrief): Uint8Array {
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 54;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;
  const TOP_Y = PAGE_H - 56;
  const BOTTOM_Y = 58;
  const MAX_SINGLE_BOX_HEIGHT = TOP_Y - BOTTOM_Y - 36;

  // Validate ALL fields upfront so unsupported scripts fail cleanly before layout (H4)
  normalizeForWinAnsi(brief.title);
  if (brief.counterparty) normalizeForWinAnsi(brief.counterparty);
  normalizeForWinAnsi(brief.audience);
  normalizeForWinAnsi(brief.recommendation);
  normalizeForWinAnsi(brief.dealSummary);
  if (brief.nextStep) normalizeForWinAnsi(brief.nextStep);
  if (brief.preparedDate) normalizeForWinAnsi(brief.preparedDate);
  for (const t of brief.keyCommercialTerms) {
    normalizeForWinAnsi(t.label);
    normalizeForWinAnsi(t.value);
  }
  for (const d of brief.decisions) {
    normalizeForWinAnsi(d.topic);
    normalizeForWinAnsi(d.plainEnglishRisk);
    normalizeForWinAnsi(d.ourRecommendation);
    if (d.fallbackOption) normalizeForWinAnsi(d.fallbackOption);
  }

  const pages: string[][] = [[]];
  let y = TOP_Y;

  const curPage = () => pages[pages.length - 1]!;
  const ensureSpace = (needed: number) => {
    if (y - needed < BOTTOM_Y) {
      pages.push([]);
      y = TOP_Y;
    }
  };

  const drawTextAt = (
    text: string,
    opts: { x?: number; yPos?: number; size?: number; bold?: boolean; color?: [number, number, number] } = {},
  ) => {
    const x = opts.x ?? MARGIN_X;
    const yPos = opts.yPos ?? y;
    const size = opts.size ?? 10.5;
    const font = opts.bold ? 'F2' : 'F1';
    const [r, g, b] = opts.color ?? [0.12, 0.13, 0.15];
    curPage().push(
      `BT /${font} ${size.toFixed(1)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 1 0 0 1 ${x.toFixed(1)} ${yPos.toFixed(1)} Tm (${encodePdfWinAnsiLiteral(text)}) Tj ET`,
    );
  };

  const drawText = (
    text: string,
    opts: { x?: number; size?: number; bold?: boolean; color?: [number, number, number]; leading?: number } = {},
  ) => {
    const size = opts.size ?? 10.5;
    const leading = opts.leading ?? size * 1.45;
    ensureSpace(leading);
    drawTextAt(text, opts);
    y -= leading;
  };

  const drawRule = (gapBefore = 4, gapAfter = 12) => {
    y -= gapBefore;
    ensureSpace(gapAfter + 4);
    curPage().push(
      `0.820 0.810 0.785 RG 0.75 w ${MARGIN_X} ${y.toFixed(1)} m ${PAGE_W - MARGIN_X} ${y.toFixed(1)} l S`,
    );
    y -= gapAfter;
  };

  const drawWrapped = (
    text: string,
    opts: { x?: number; maxWidth?: number; size?: number; bold?: boolean; color?: [number, number, number]; leading?: number } = {},
  ) => {
    const size = opts.size ?? 10.5;
    const x = opts.x ?? MARGIN_X;
    const bold = Boolean(opts.bold);
    const maxWidth = opts.maxWidth ?? PAGE_W - MARGIN_X - x;
    const leading = opts.leading ?? size * 1.45;
    for (const line of wrapTextToWidth(text, maxWidth, size, bold)) {
      if (!line) {
        y -= leading * 0.55;
      } else {
        drawText(line, { x, size, bold, color: opts.color, leading });
      }
    }
  };

  // Masthead
  drawText('COUNSEL OS  |  CLIENT DECISION BRIEF', {
    size: 8.5,
    bold: true,
    color: [0.14, 0.34, 0.25],
    leading: 16,
  });
  drawWrapped(brief.title, { size: 17.5, bold: true, color: [0.10, 0.11, 0.13], leading: 22.5 });

  const metaParts: string[] = [];
  if (brief.counterparty) metaParts.push(`Counterparty: ${brief.counterparty}`);
  metaParts.push(`Prepared for: ${brief.audience}`);
  metaParts.push(`Date: ${brief.preparedDate ?? localDateIso()}`);
  drawWrapped(metaParts.join('   |   '), { size: 9.5, color: [0.40, 0.41, 0.44], leading: 14 });
  drawRule(4, 14);

  // Executive Recommendation Box (full thin perimeter, warm paper fill — paginates cleanly if oversized, L1!)
  const recInnerWidth = CONTENT_W - 28;
  const recHeading = `RECOMMENDATION: ${brief.recommendation.toUpperCase()}`;
  const recHeadingLines = wrapTextToWidth(recHeading, recInnerWidth, 10, true);
  const recSummaryLines = wrapTextToWidth(brief.dealSummary, recInnerWidth, 10.5, false);
  const summaryHeight = recSummaryLines.reduce((acc, l) => acc + (l ? 15 : 8), 0);
  const boxHeight = 24 + recHeadingLines.length * 16 + summaryHeight;

  if (boxHeight <= MAX_SINGLE_BOX_HEIGHT) {
    ensureSpace(boxHeight + 14);
    const boxBottom = y - boxHeight + 10;
    curPage().push(
      `0.969 0.961 0.941 rg 0.850 0.835 0.805 RG 0.8 w ${MARGIN_X} ${boxBottom.toFixed(1)} ${CONTENT_W.toFixed(1)} ${boxHeight.toFixed(1)} re B`,
    );
    y -= 8;
    for (const hl of recHeadingLines) {
      drawText(hl, { x: MARGIN_X + 14, size: 10, bold: true, color: [0.14, 0.34, 0.25], leading: 16 });
    }
    for (const rl of recSummaryLines) {
      if (!rl) y -= 8;
      else drawText(rl, { x: MARGIN_X + 14, size: 10.5, color: [0.14, 0.15, 0.17], leading: 15 });
    }
    y = boxBottom - 18;
  } else {
    // L1: Multi-page fallback for extraordinarily long summaries so text never crosses page footers
    drawWrapped(recHeading, { size: 10, bold: true, color: [0.14, 0.34, 0.25], leading: 16 });
    drawWrapped(brief.dealSummary, { size: 10.5, color: [0.14, 0.15, 0.17], leading: 15 });
    drawRule(6, 14);
  }

  // Key Commercial Terms (H5: wrap BOTH label column AND value column cleanly with zero overlap!)
  if (brief.keyCommercialTerms.length > 0) {
    ensureSpace(40);
    drawText('KEY COMMERCIAL TERMS', { size: 9.5, bold: true, color: [0.35, 0.36, 0.39], leading: 16 });
    drawRule(0, 10);
    const LABEL_COL_W = 152;
    const COL_GAP = 14;
    const VAL_X = MARGIN_X + LABEL_COL_W + COL_GAP;
    const VAL_COL_W = PAGE_W - MARGIN_X - VAL_X;
    const ROW_LEADING = 14;

    for (const term of brief.keyCommercialTerms) {
      const labelLines = wrapTextToWidth(`${term.label}:`, LABEL_COL_W, 10, true);
      const valLines = wrapTextToWidth(term.value, VAL_COL_W, 10, false);
      const rowLines = Math.max(labelLines.length, valLines.length);
      const rowHeight = rowLines * ROW_LEADING + 6;
      ensureSpace(rowHeight);
      const rowTop = y;
      for (let i = 0; i < labelLines.length; i++) {
        if (labelLines[i]) {
          drawTextAt(labelLines[i]!, { x: MARGIN_X, yPos: rowTop - i * ROW_LEADING, size: 10, bold: true, color: [0.14, 0.15, 0.17] });
        }
      }
      for (let i = 0; i < valLines.length; i++) {
        if (valLines[i]) {
          drawTextAt(valLines[i]!, { x: VAL_X, yPos: rowTop - i * ROW_LEADING, size: 10, bold: false, color: [0.18, 0.19, 0.21] });
        }
      }
      y = rowTop - rowHeight;
    }
    y -= 6;
  }

  // Executive Decisions & Plain-English Risk Summary
  if (brief.decisions.length > 0) {
    ensureSpace(44);
    drawText('KEY DECISIONS & PLAIN-ENGLISH RISK SUMMARY', {
      size: 9.5,
      bold: true,
      color: [0.35, 0.36, 0.39],
      leading: 16,
    });
    drawRule(0, 10);

    for (const [idx, item] of brief.decisions.entries()) {
      ensureSpace(64);
      const impactColor: [number, number, number] =
        item.impact === 'high'
          ? [0.64, 0.19, 0.18]
          : item.impact === 'medium'
            ? [0.58, 0.41, 0.12]
            : [0.14, 0.34, 0.25];
      drawWrapped(`${idx + 1}. ${item.topic}   [${item.impact.toUpperCase()} IMPACT]`, {
        size: 11,
        bold: true,
        color: impactColor,
        leading: 16,
      });
      drawWrapped(`Plain-English Risk: ${item.plainEnglishRisk}`, {
        x: MARGIN_X + 10,
        size: 10,
        color: [0.18, 0.19, 0.21],
        leading: 14.5,
      });
      drawWrapped(`Recommended Position: ${item.ourRecommendation}`, {
        x: MARGIN_X + 10,
        size: 10,
        bold: true,
        color: [0.12, 0.13, 0.15],
        leading: 14.5,
      });
      if (item.fallbackOption) {
        drawWrapped(`Fallback Option: ${item.fallbackOption}`, {
          x: MARGIN_X + 10,
          size: 9.8,
          color: [0.35, 0.36, 0.39],
          leading: 14,
        });
      }
      y -= 8;
    }
  }

  // Next Step
  if (brief.nextStep) {
    ensureSpace(44);
    drawRule(2, 10);
    drawText('NEXT STEP', { size: 9.5, bold: true, color: [0.14, 0.34, 0.25], leading: 15 });
    drawWrapped(brief.nextStep, { size: 10.5, color: [0.12, 0.13, 0.15], leading: 15 });
  }

  // Add running footers to every page
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i++) {
    const footer = `Counsel OS  |  Plain-English Client Decision Brief  |  Page ${i + 1} of ${totalPages}`;
    pages[i]!.push(
      `0.850 0.840 0.820 RG 0.5 w ${MARGIN_X} 42 m ${PAGE_W - MARGIN_X} 42 l S`,
      `BT /F1 8.5 Tf 0.45 0.46 0.48 rg 1 0 0 1 ${MARGIN_X} 28 Tm (${encodePdfWinAnsiLiteral(footer)}) Tj ET`,
    );
  }

  // Assemble PDF 1.4 objects & byte-accurate xref table with /Encoding /WinAnsiEncoding (H4)
  const encoder = new TextEncoder();
  const objects: string[] = [];
  const pageObjStart = 5;
  const pageObjNums: number[] = [];
  for (let i = 0; i < totalPages; i++) {
    pageObjNums.push(pageObjStart + i * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>\nendobj\n`,
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
  );
  objects.push(
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
  );

  for (let i = 0; i < totalPages; i++) {
    const pageNum = pageObjStart + i * 2;
    const contentNum = pageNum + 1;
    const stream = pages[i]!.join('\n');
    const streamLen = encoder.encode(stream).byteLength;
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }

  const headerBytes = new Uint8Array([
    ...encoder.encode('%PDF-1.4\n'),
    0x25,
    0xe2,
    0xe3,
    0xcf,
    0xd3,
    0x0a,
  ]);
  const chunks: Uint8Array[] = [headerBytes];
  let offset = headerBytes.byteLength;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const bytes = encoder.encode(obj);
    chunks.push(bytes);
    offset += bytes.byteLength;
  }

  const xrefStart = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );
  chunks.push(encoder.encode(xrefLines.join('')));

  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const pdf = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    pdf.set(c, pos);
    pos += c.byteLength;
  }
  return pdf;
}
