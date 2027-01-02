/// <reference path="./pdfjs-worker.d.ts" />
/** Private parser entrypoint, receives original bytes only on stdin. Never open document URLs. */
import { unzipSync } from 'fflate';
import { DocumentError, type ExtractedDocument } from '@counsel-os/contracts';
import { openDocx } from './docx/package';
import { docxToMarkdown, type ChangesMode } from './docx/markdown';
import { extractRedlines, type ExtractResult } from './docx/extract';
import { descendants, modelOf, W_NS } from './docx/model';
import { stripInvisibleFormatCharsForVerification } from './invisible-text';
import { readPdfResource } from './pdf-resources';

export class ImportFailure extends DocumentError {}
const workerWarnings: string[] = [];
// PDF.js diagnostics may contain extracted material. Keep only a generic coverage warning.
function restrictWorker(): void {
console.log =
  console.warn =
  console.error =
    () => {
      if (!workerWarnings.length)
        workerWarnings.push(
          'The parser reported a warning. Check the original before relying on this extraction.',
        );
    };
globalThis.fetch = Object.assign(
  async () => {
    throw new ImportFailure('External document resources are not fetched.');
  },
  { preconnect: () => {} },
);
}

export interface ExtractDocumentOptions {
  /** For `.docx`: tracked-change view (`all`, `accept`, or `reject`). Defaults to `all`. */
  docxChanges?: ChangesMode;
  /** For `.docx`: whether to inline review comments (`{>>...<<}`). Defaults to `true`. */
  docxComments?: boolean;
}

export interface DocxStyledRunNote {
  location: string;
  text: string;
  kind: 'strike' | 'dstrike' | 'vanish' | 'webHidden' | 'specVanish' | 'whiteText' | 'microText';
}

export interface DocxCellChangeNote {
  location: string;
  kind: 'cellIns' | 'cellDel' | 'cellMerge';
  text: string;
}

export interface DocxVerificationExtraction {
  document: ExtractedDocument;
  /** Clean accept-all body text with comments, struck runs, hidden runs, and deleted cells excluded (safe for contract-text verifiers). */
  cleanText: string | null;
  /** Structured tracked changes and comments kept separate from body text. */
  redlines: ExtractResult;
  /** True when the `.docx` contains any unresolved tracked change markup (w:ins / w:del / w:moveFrom / w:moveTo / w:cellIns / w:cellDel / w:cellMerge). */
  hasUnresolvedChanges: boolean;
  /** Count of unresolved tracked change elements across document parts. */
  unresolvedChangeElementCount: number;
  /** Count of comments present in the `.docx`. */
  commentCount: number;
  /** Non-empty runs carrying manual strikethrough (`w:strike` / `w:dstrike`, direct or style-inherited). */
  struckRuns: DocxStyledRunNote[];
  /** Non-empty runs carrying hidden text (`w:vanish` / `w:webHidden`, direct or style-inherited). */
  hiddenRuns: DocxStyledRunNote[];
  /** Table-cell tracked changes (`w:cellIns` / `w:cellDel` / `w:cellMerge`). */
  cellChanges: DocxCellChangeNote[];
  struckRunCount: number;
  hiddenRunCount: number;
}

export interface PdfStruckOrRedactedItem {
  page: number;
  subtype: string;
  text: string;
}

export interface PdfPageOffset {
  /** 1-based PDF page number. */
  page: number;
  /** Inclusive character offset in the extracted text where this page begins. */
  start: number;
  /** Exclusive character offset in the extracted text where this page ends. */
  end: number;
}

export interface PdfVerificationExtraction {
  document: ExtractedDocument;
  /** Extracted PDF text with text spatially covered by StrikeOut or Redact annotations excluded. */
  cleanText: string | null;
  /** Authoritative 1-based page character ranges into `cleanText`. */
  cleanPageOffsets?: PdfPageOffset[];
  /** Per-page clean text prior to invisible-character stripping (used to preserve exact offsets). */
  cleanPages?: Array<{ page: number; text: string }>;
  /** Text items removed from `cleanText` because a StrikeOut or Redact annotation overlapped them. */
  struckOrRedactedItems: PdfStruckOrRedactedItem[];
  /** Distinct non-Link/Popup annotation subtypes observed in the PDF. */
  annotationSubtypes: string[];
  /** True when digital signature (`/Sig`) fields were detected. */
  hasSignatureFields: boolean;
}

function validateAndOpenDocx(bytes: Uint8Array) {
  let total = 0;
  let count = 0;
  const names = new Set<string>();
  unzipSync(bytes, {
    filter: (entry) => {
      total += entry.originalSize;
      count++;
      if (total > 40_000_000 || entry.originalSize > 12_000_000 || count > 2000)
        throw new ImportFailure(
          'This Word package expands beyond the import limits. Save a smaller copy.',
        );
      if (names.has(entry.name) || /(^\/|\\|(^|\/)\.\.(\/|$))/.test(entry.name))
        throw new ImportFailure(
          'This Word package has ambiguous or unsafe part names. Save a new .docx copy.',
        );
      names.add(entry.name);
      return false;
    },
  });
  return openDocx(bytes);
}

const TRACKED_CHANGE_WRAPPER_TAGS = new Set([
  'ins',
  'del',
  'moveFrom',
  'moveTo',
  'cellIns',
  'cellDel',
  'cellMerge',
]);
const DOC_PART_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;

function countTrackedChangeElements(pkg: ReturnType<typeof openDocx>): number {
  let count = 0;
  for (const name of pkg.partNames()) {
    if (!DOC_PART_RE.test(name)) continue;
    try {
      const root = pkg.part(name).documentElement;
      if (!root) continue;
      for (const el of descendants(root)) {
        if (el.namespaceURI === W_NS && TRACKED_CHANGE_WRAPPER_TAGS.has(el.localName ?? '')) {
          count += 1;
        }
      }
    } catch {
      /* handled separately by extractRedlines warnings */
    }
  }
  return count;
}

function buildDocxExtractedDocument(
  pkg: ReturnType<typeof openDocx>,
  opts: { changes: ChangesMode; comments: boolean; excludeStruckAndHidden?: boolean },
): ExtractedDocument {
  const result = docxToMarkdown(pkg, {
    changes: opts.changes,
    comments: opts.comments,
    excludeStruckAndHidden: opts.excludeStruckAndHidden,
  });
  const omissions = [...new Set(result.warnings)];
  if (
    pkg
      .partNames()
      .some((name) =>
        /^word\/(header|footer|footnotes|endnotes|embeddings|vbaProject)/.test(name),
      )
  )
    omissions.push(
      'Headers, footers, footnotes, endnotes and embedded objects are not included in the body extraction.',
    );
  if (result.markdown.length > 1_000_000)
    throw new ImportFailure(
      'The extracted text exceeds one million characters. Import a smaller copy.',
    );
  const body = result.markdown.trim() ? result.markdown : null;
  return {
    body,
    textStatus: body === null ? 'unavailable' : omissions.length ? 'partial' : 'ready',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extraction: {
      parser: 'counsel-docx-v1',
      notes: [
        'Body text, numbering and tables are extracted. Visual layout is not reproduced.',
        opts.changes === 'all' && opts.comments
          ? 'Tracked insertions use {++…++}, deletions {--…--}, and comments {>>…<<}. Changes have not been accepted or rejected.'
          : `Extracted using "${opts.changes}" tracked-changes view with comments ${opts.comments ? 'included' : 'excluded'}.`,
        ...omissions.slice(0, 90).map((n) => n.slice(0, 1000)),
        ...(body ? [] : ['No readable body text was found. Images are not OCRed.']),
      ],
      sections: [],
    },
  };
}

/**
 * Extracts a `.docx` specifically for deterministic verification pipelines:
 * returns a clean accept-all text view (comments excluded so comments never satisfy
 * contract-text verifiers) plus separate, structured tracked-change and comment data.
 */
export async function extractDocxForVerification(
  bytes: Uint8Array,
  fileLabel = 'document.docx',
): Promise<DocxVerificationExtraction> {
  if (!bytes.length || bytes.length > 25_000_000)
    throw new ImportFailure('Choose a nonempty document of 25 MB or less.');
  try {
    const pkg = validateAndOpenDocx(bytes);
    const document = buildDocxExtractedDocument(pkg, {
      changes: 'accept',
      comments: false,
      excludeStruckAndHidden: true,
    });
    const redlines = extractRedlines(pkg, fileLabel);
    const model = modelOf(pkg);
    const struckRuns: DocxStyledRunNote[] = [];
    const hiddenRuns: DocxStyledRunNote[] = [];
    const cellChanges: DocxCellChangeNote[] = [];

    for (const p of model.paragraphs) {
      if (p.cellChange !== null) {
        const cellText = p.runs.map(r => r.text).join('').trim();
        if (cellText.length > 0) {
          cellChanges.push({
            location: p.location,
            kind: p.cellChange === 'del' ? 'cellDel' : p.cellChange === 'ins' ? 'cellIns' : 'cellMerge',
            text: cellText.slice(0, 400),
          });
        }
      }
      for (const r of p.runs) {
        if (r.change?.kind === 'del') continue;
        if (r.text.trim().length === 0) continue;
        if (r.struck && r.strikeKind) {
          struckRuns.push({ location: p.location, text: r.text.trim().slice(0, 400), kind: r.strikeKind });
        }
        if (r.hidden && r.hiddenKind) {
          hiddenRuns.push({ location: p.location, text: r.text.trim().slice(0, 400), kind: r.hiddenKind });
        }
      }
    }

    const unresolvedChangeElementCount = countTrackedChangeElements(pkg);
    const hasUnresolvedChanges =
      unresolvedChangeElementCount > 0 ||
      cellChanges.length > 0 ||
      redlines.changes.length > 0 ||
      redlines.summary.non_body_insertions > 0 ||
      redlines.summary.non_body_deletions > 0;
    return {
      document,
      cleanText: document.body,
      redlines,
      hasUnresolvedChanges,
      unresolvedChangeElementCount,
      commentCount: redlines.summary.comments,
      struckRuns,
      hiddenRuns,
      cellChanges,
      struckRunCount: struckRuns.length,
      hiddenRunCount: hiddenRuns.length,
    };
  } catch (e) {
    if (e instanceof ImportFailure) throw e;
    throw new ImportFailure(
      'This Word file could not be safely read. It may be damaged, encrypted, or not a .docx. Save a new .docx copy.',
    );
  }
}

function multiplyPdfMatrix(m1: readonly number[], m2: readonly number[]): number[] {
  return [
    m1[0]! * m2[0]! + m1[2]! * m2[1]!,
    m1[1]! * m2[0]! + m1[3]! * m2[1]!,
    m1[0]! * m2[2]! + m1[2]! * m2[3]!,
    m1[1]! * m2[2]! + m1[3]! * m2[3]!,
    m1[0]! * m2[4]! + m1[2]! * m2[5]! + m1[4]!,
    m1[1]! * m2[4]! + m1[3]! * m2[5]! + m1[5]!,
  ];
}

function transformPdfPoint(ctm: readonly number[], x: number, y: number): [number, number] {
  return [
    ctm[0]! * x + ctm[2]! * y + ctm[4]!,
    ctm[1]! * x + ctm[3]! * y + ctm[5]!,
  ];
}

interface PdfBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  subtype: string;
}

interface PdfHiddenTextMark {
  x: number;
  y: number;
  text: string;
  reason: 'HiddenLayer' | 'InvisibleText' | 'TransparentText' | 'WhiteText';
  matched: boolean;
}

interface PdfRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const PDF_DRAW_MOVE_TO = 0;
const PDF_DRAW_LINE_TO = 1;
const PDF_DRAW_CURVE_TO = 2;
const PDF_DRAW_QUADRATIC_TO = 3;
const PDF_DRAW_CLOSE_PATH = 4;

function parsePdfFillLuminance(
  fn: number,
  args: unknown,
  ops: Record<string, number>,
): number | null {
  const arr = Array.isArray(args) ? args : null;
  if (!arr || arr.length === 0) return null;

  if (fn === ops['setFillRGBColor']) {
    if (typeof arr[0] === 'string') {
      const hex = arr[0].trim().replace(/^#/, '');
      if (/^[0-9a-fA-F]{6}$/.test(hex)) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      }
      return null;
    }
    if (arr.length >= 3 && arr.slice(0, 3).every(v => typeof v === 'number' && Number.isFinite(v))) {
      const [r, g, b] = arr as [number, number, number];
      const scale = r > 1 || g > 1 || b > 1 ? 255 : 1;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / scale;
    }
    return null;
  }

  if (fn === ops['setFillGray']) {
    if (typeof arr[0] === 'number' && Number.isFinite(arr[0])) {
      return arr[0] > 1 ? arr[0] / 255 : arr[0];
    }
    return null;
  }

  if (fn === ops['setFillCMYKColor'] && arr.length >= 4) {
    if (arr.slice(0, 4).every(v => typeof v === 'number' && Number.isFinite(v))) {
      const [c, m, y, k] = arr as [number, number, number, number];
      const r = (1 - c) * (1 - k);
      const g = (1 - m) * (1 - k);
      const b = (1 - y) * (1 - k);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }

  return null;
}

function extractGlyphRunText(rawArgs: unknown): string {
  if (!Array.isArray(rawArgs) || rawArgs.length === 0) return '';
  const candidate = rawArgs[0];
  if (typeof candidate === 'string') return candidate;
  if (!Array.isArray(candidate)) return '';
  let out = '';
  for (const g of candidate) {
    if (g && typeof g === 'object' && typeof (g as { unicode?: unknown }).unicode === 'string') {
      out += (g as { unicode: string }).unicode;
    } else if (typeof g === 'string') {
      out += g;
    }
  }
  return out;
}

/**
 * Walks a `pdfjs-dist` `OPS.constructPath` path buffer under `ctm` and collects:
 * - thin horizontal stroked lines (`m/l/S`) and thin filled bars (`re/f`) as drawn strike candidates,
 * - larger non-white filled rectangles as background boxes (so white text on a dark banner is preserved).
 */
function inspectConstructedPath(
  paintOp: number,
  pathBuf: ArrayLike<number> | null | undefined,
  ctm: readonly number[],
  lineWidth: number,
  fillColorLum: number,
  strokeOps: ReadonlySet<number>,
  fillOps: ReadonlySet<number>,
  drawnStrikeBoxes: PdfBox[],
  filledDarkBgBoxes: PdfRect[],
): void {
  const isStroke = strokeOps.has(paintOp);
  const isFill = fillOps.has(paintOp);
  if ((!isStroke && !isFill) || !pathBuf || typeof pathBuf.length !== 'number' || pathBuf.length === 0) {
    return;
  }

  const scaleY = Math.hypot(ctm[2]!, ctm[3]!) || 1;
  const strokeHalfW = Math.max(0.25, (Math.max(0.1, lineWidth) * scaleY) / 2);

  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let hasSubpath = false;
  let subHasCurve = false;
  let subPoints: Array<[number, number]> = [];
  let subSegments: Array<[number, number, number, number]> = [];

  const flushSubpath = () => {
    if (!hasSubpath) return;
    if (isStroke && strokeHalfW * 2 <= 6) {
      for (const [x0, y0, x1, y1] of subSegments) {
        const dx = Math.abs(x1 - x0);
        const dy = Math.abs(y1 - y0);
        if (dx >= 4 && dy <= Math.max(1.5, dx * 0.05)) {
          drawnStrikeBoxes.push({
            x0: Math.min(x0, x1),
            x1: Math.max(x0, x1),
            y0: Math.min(y0, y1) - strokeHalfW,
            y1: Math.max(y0, y1) + strokeHalfW,
            subtype: 'DrawnStrike',
          });
        }
      }
    }
    if (isFill && !subHasCurve && subPoints.length >= 3) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [px, py] of subPoints) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      const w = maxX - minX;
      const h = maxY - minY;
      if (w >= 4 && h > 0 && h <= 4.5 && w >= h * 2.5) {
        drawnStrikeBoxes.push({
          x0: minX,
          x1: maxX,
          y0: minY,
          y1: maxY,
          subtype: 'DrawnStrike',
        });
      } else if (w >= 4 && h > 4.5 && fillColorLum < 0.92) {
        filledDarkBgBoxes.push({ x0: minX, y0: minY, x1: maxX, y1: maxY });
      }
    }
    hasSubpath = false;
    subHasCurve = false;
    subPoints = [];
    subSegments = [];
  };

  for (let i = 0, len = pathBuf.length; i < len; ) {
    const cmd = pathBuf[i++]!;
    if (cmd === PDF_DRAW_MOVE_TO) {
      if (i + 1 >= len) break;
      flushSubpath();
      const [tx, ty] = transformPdfPoint(ctm, pathBuf[i++]!, pathBuf[i++]!);
      curX = tx;
      curY = ty;
      startX = tx;
      startY = ty;
      hasSubpath = true;
      subPoints.push([tx, ty]);
    } else if (cmd === PDF_DRAW_LINE_TO) {
      if (i + 1 >= len) break;
      const [tx, ty] = transformPdfPoint(ctm, pathBuf[i++]!, pathBuf[i++]!);
      if (hasSubpath) {
        subSegments.push([curX, curY, tx, ty]);
        subPoints.push([tx, ty]);
      }
      curX = tx;
      curY = ty;
    } else if (cmd === PDF_DRAW_CURVE_TO) {
      if (i + 5 >= len) break;
      const [tx, ty] = transformPdfPoint(ctm, pathBuf[i + 4]!, pathBuf[i + 5]!);
      i += 6;
      subHasCurve = true;
      curX = tx;
      curY = ty;
    } else if (cmd === PDF_DRAW_QUADRATIC_TO) {
      if (i + 3 >= len) break;
      const [tx, ty] = transformPdfPoint(ctm, pathBuf[i + 2]!, pathBuf[i + 3]!);
      i += 4;
      subHasCurve = true;
      curX = tx;
      curY = ty;
    } else if (cmd === PDF_DRAW_CLOSE_PATH) {
      if (hasSubpath && (curX !== startX || curY !== startY)) {
        subSegments.push([curX, curY, startX, startY]);
      }
      curX = startX;
      curY = startY;
    } else {
      break;
    }
  }
  flushSubpath();
}

/**
 * Checks whether a drawn horizontal strike line/bar crosses the middle band
 * (x-height strikeout zone) of a PDF text item. Underlines (below baseline)
 * and table rules (outside the middle band) do NOT match.
 */
function findOverlappingDrawnStrike(
  item: { str: string; transform?: unknown; width?: unknown; height?: unknown },
  boxes: readonly PdfBox[],
): PdfBox | null {
  if (boxes.length === 0 || !item.str.trim()) return null;
  const t = Array.isArray(item.transform) ? (item.transform as number[]) : null;
  if (!t || t.length < 6) return null;
  const tx = t[4]!;
  const ty = t[5]!;
  const rawH = typeof item.height === 'number' && item.height > 0 ? item.height : Math.hypot(t[2]!, t[3]!) || 10;
  const rawW =
    typeof item.width === 'number' && item.width > 0 ? item.width : Math.max(1, item.str.length * rawH * 0.5);
  const ix0 = tx;
  const ix1 = tx + rawW;
  const bandY0 = ty + rawH * 0.18;
  const bandY1 = ty + rawH * 0.72;
  const maxStrikeH = Math.max(4.5, rawH * 0.45);

  for (const b of boxes) {
    const bh = b.y1 - b.y0;
    if (bh > maxStrikeH) continue;
    const overlapX = Math.min(ix1, b.x1) - Math.max(ix0, b.x0);
    if (overlapX < Math.min(rawW * 0.2, 4)) continue;
    const midY = (b.y0 + b.y1) / 2;
    if (midY >= bandY0 && midY <= bandY1) {
      return b;
    }
  }
  return null;
}

function findMatchingHiddenTextMark(
  item: { str: string; transform?: unknown; width?: unknown; height?: unknown },
  marks: PdfHiddenTextMark[],
): PdfHiddenTextMark | null {
  const trimmed = item.str.trim();
  if (!trimmed || marks.length === 0) return null;
  const t = Array.isArray(item.transform) ? (item.transform as number[]) : null;
  if (!t || t.length < 6) return null;
  const tx = t[4]!;
  const ty = t[5]!;
  const rawH = typeof item.height === 'number' && item.height > 0 ? item.height : Math.hypot(t[2]!, t[3]!) || 10;
  const rawW =
    typeof item.width === 'number' && item.width > 0 ? item.width : Math.max(1, trimmed.length * rawH * 0.5);

  for (const mark of marks) {
    if (Math.abs(mark.y - ty) > Math.max(3, rawH * 0.4)) continue;
    const withinX = mark.x >= tx - 8 && mark.x <= tx + rawW + 8;
    const textMatch =
      trimmed === mark.text ||
      (mark.text.length >= 4 && trimmed.includes(mark.text)) ||
      (trimmed.length >= 4 && mark.text.includes(trimmed));
    if (withinX || textMatch) {
      mark.matched = true;
      return mark;
    }
  }
  return null;
}

/**
 * Reversed fail-closed PDF annotation rule: EVERY annotation makes the PDF `'partial'`
 * except `Link` and `Popup` (and even `Link`/`Popup` triggers `'partial'` if it carries
 * substantive text contents or rich text).
 */
function isPartialPdfAnnotation(annot: Record<string, unknown>): boolean {
  const subtype = typeof annot['subtype'] === 'string' ? annot['subtype'] : '';
  if (subtype !== 'Link' && subtype !== 'Popup') {
    return true;
  }
  const contentsObj = annot['contentsObj'] as { str?: unknown } | undefined;
  const contentsStr =
    (typeof contentsObj?.str === 'string' ? contentsObj.str : '') ||
    (typeof annot['contents'] === 'string' ? annot['contents'] : '');
  if (contentsStr.trim().length > 0) return true;
  if (annot['richText']) return true;
  return false;
}

function extractStrikeOrRedactBoxes(annot: Record<string, unknown>): PdfBox[] {
  const subtype = typeof annot['subtype'] === 'string' ? annot['subtype'] : '';
  if (subtype !== 'StrikeOut' && subtype !== 'Redact') return [];
  const boxes: PdfBox[] = [];

  const quadRaw = annot['quadPoints'];
  if (quadRaw && typeof (quadRaw as ArrayLike<number>).length === 'number') {
    const qp = Array.from(quadRaw as ArrayLike<number>).filter(n => typeof n === 'number' && Number.isFinite(n));
    for (let i = 0; i + 7 < qp.length; i += 8) {
      const xs = [qp[i]!, qp[i + 2]!, qp[i + 4]!, qp[i + 6]!];
      const ys = [qp[i + 1]!, qp[i + 3]!, qp[i + 5]!, qp[i + 7]!];
      boxes.push({
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys),
        subtype,
      });
    }
  }
  if (boxes.length > 0) return boxes;

  const rectRaw = annot['rect'];
  if (rectRaw && typeof (rectRaw as ArrayLike<number>).length === 'number' && (rectRaw as ArrayLike<number>).length >= 4) {
    const r = Array.from(rectRaw as ArrayLike<number>);
    if (r.slice(0, 4).every(n => typeof n === 'number' && Number.isFinite(n))) {
      boxes.push({
        x0: Math.min(r[0]!, r[2]!),
        y0: Math.min(r[1]!, r[3]!),
        x1: Math.max(r[0]!, r[2]!),
        y1: Math.max(r[1]!, r[3]!),
        subtype,
      });
    }
  }
  return boxes;
}

function findOverlappingStrikeOrRedact(
  item: { str: string; transform?: unknown; width?: unknown; height?: unknown },
  boxes: readonly PdfBox[],
): PdfBox | null {
  if (boxes.length === 0 || !item.str.trim()) return null;
  const t = Array.isArray(item.transform) ? (item.transform as number[]) : null;
  if (!t || t.length < 6) return null;
  const tx = t[4]!;
  const ty = t[5]!;
  const rawH = typeof item.height === 'number' && item.height > 0 ? item.height : Math.hypot(t[2]!, t[3]!) || 10;
  const rawW =
    typeof item.width === 'number' && item.width > 0 ? item.width : Math.max(1, item.str.length * rawH * 0.5);
  const ix0 = tx;
  const ix1 = tx + rawW;
  const iy0 = ty - rawH * 0.2;
  const iy1 = ty + rawH;
  const midY = ty + rawH * 0.35;

  for (const b of boxes) {
    const overlapX = Math.min(ix1, b.x1) - Math.max(ix0, b.x0);
    const overlapY = Math.min(iy1, b.y1) - Math.max(iy0, b.y0);
    if (overlapX <= 0 || overlapY <= 0) continue;
    const verticalMatch = overlapY >= rawH * 0.25 || (midY >= b.y0 && midY <= b.y1);
    const horizontalMatch = overlapX >= Math.min(rawW * 0.2, 4);
    if (verticalMatch && horizontalMatch) return b;
  }
  return null;
}

async function extractPdfInternal(bytes: Uint8Array): Promise<PdfVerificationExtraction> {
  if (!bytes.length || bytes.length > 25_000_000)
    throw new ImportFailure('Choose a nonempty document of 25 MB or less.');
  if (!new TextDecoder().decode(bytes.slice(0, 1024)).includes('%PDF-'))
    throw new ImportFailure('This file is not a readable PDF.');

  const { getDocument, OPS, version } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Explicitly bundle the PDF.js worker implementation. Its default dynamic
  // sibling-file import otherwise depends on node_modules after compilation.
  const { WorkerMessageHandler } = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  (globalThis as typeof globalThis & { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler };
  class BundledData {
    async fetch({ kind, filename }: { kind: string; filename: string }) {
      return readPdfResource(kind, filename);
    }
  }
  const task = getDocument({
    data: bytes.slice(),
    stopAtErrors: true,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
    BinaryDataFactory: BundledData,
    verbosity: 1,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 300)
      throw new ImportFailure(
        'PDFs up to 300 pages are supported. Split this document into smaller files.',
      );
    let body = '',
      cleanBody = '',
      hasText = false,
      hasCleanText = false;
    const sections: ExtractedDocument['extraction']['sections'] = [],
      cleanPageOffsets: PdfPageOffset[] = [],
      cleanPages: Array<{ page: number; text: string }> = [],
      missing: number[] = [],
      annotatedPages: number[] = [],
      signaturePages: number[] = [],
      imageHeavyPages: number[] = [],
      drawnStrikePages: number[] = [],
      hiddenTextPages: number[] = [],
      pdfOmissions: string[] = [],
      struckOrRedactedItems: PdfStruckOrRedactedItem[] = [],
      annotationSubtypes = new Set<string>();

    let ocConfig: { isVisible?: (props: unknown) => boolean } | null = null;
    try {
      ocConfig = (await pdf.getOptionalContentConfig()) ?? null;
    } catch {
      pdfOmissions.push(
        'Could not inspect PDF optional-content layers; hidden layer text may be omitted or misclassified.',
      );
    }

    let hasAcroFormFields = false;
    let hasSignatureFields = false;
    try {
      const fields = await pdf.getFieldObjects();
      if (fields && Object.keys(fields).length > 0) {
        for (const entries of Object.values(fields)) {
          if (!Array.isArray(entries)) {
            hasAcroFormFields = true;
            continue;
          }
          for (const entry of entries) {
            const rec = entry as Record<string, unknown> | null;
            const fieldType = typeof rec?.['type'] === 'string' ? rec['type'].toLowerCase() : '';
            if (fieldType === 'signature') {
              hasSignatureFields = true;
            } else {
              hasAcroFormFields = true;
            }
          }
        }
      }
    } catch {
      pdfOmissions.push(
        'Could not inspect PDF form fields; interactive form values or signatures may be omitted from text extraction.',
      );
    }

    const opsMap = (OPS ?? {}) as unknown as Record<string, number>;
    const imageOps = new Set<number>(
      [
        OPS?.paintImageXObject,
        OPS?.paintInlineImageXObject,
        OPS?.paintImageXObjectRepeat,
        OPS?.paintImageMaskXObject,
        OPS?.paintImageMaskXObjectGroup,
        OPS?.paintInlineImageXObjectGroup,
        OPS?.paintImageMaskXObjectRepeat,
        OPS?.paintSolidColorImageMask,
      ].filter((op): op is number => typeof op === 'number'),
    );
    const strokePathOps = new Set<number>(
      [
        OPS?.stroke,
        OPS?.closeStroke,
        OPS?.fillStroke,
        OPS?.eoFillStroke,
        OPS?.closeFillStroke,
        OPS?.closeEOFillStroke,
      ].filter((op): op is number => typeof op === 'number'),
    );
    const fillPathOps = new Set<number>(
      [
        OPS?.fill,
        OPS?.eoFill,
        OPS?.fillStroke,
        OPS?.eoFillStroke,
        OPS?.closeFillStroke,
        OPS?.closeEOFillStroke,
      ].filter((op): op is number => typeof op === 'number'),
    );

    const toMatrix6 = (raw: unknown): number[] | null => {
      if (!raw || typeof raw !== 'object') return null;
      const len = (raw as ArrayLike<number>).length;
      if (typeof len !== 'number' || len < 6) return null;
      const arr = Array.from(raw as ArrayLike<number>).slice(0, 6);
      return arr.every(v => typeof v === 'number' && Number.isFinite(v)) ? arr : null;
    };

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);

      // 1. Inspect annotations and interactive form widgets on the page first (also captures StrikeOut/Redact geometry)
      const strikeOrRedactBoxes: PdfBox[] = [];
      try {
        const annots = await page.getAnnotations({ intent: 'display' });
        if (Array.isArray(annots)) {
          let pageHasNonSigAnnotation = false;
          let pageHasSignature = false;
          for (const rawAnnot of annots) {
            if (!rawAnnot || typeof rawAnnot !== 'object') continue;
            const annot = rawAnnot as Record<string, unknown>;
            if (!isPartialPdfAnnotation(annot)) continue;
            const subtype = typeof annot['subtype'] === 'string' && annot['subtype'] ? annot['subtype'] : 'Unknown';
            annotationSubtypes.add(subtype);
            const fieldType = typeof annot['fieldType'] === 'string' ? annot['fieldType'] : '';
            if (subtype === 'Widget' && fieldType === 'Sig') {
              hasSignatureFields = true;
              pageHasSignature = true;
            } else {
              pageHasNonSigAnnotation = true;
            }
            strikeOrRedactBoxes.push(...extractStrikeOrRedactBoxes(annot));
          }
          if (pageHasNonSigAnnotation) annotatedPages.push(n);
          if (pageHasSignature) signaturePages.push(n);
        }
      } catch {
        pdfOmissions.push(
          `Could not inspect annotations on page ${n}; markup, comments, or form values may be omitted from text extraction.`,
        );
      }

      // 2. Inspect operator list for drawn strikethrough paths, invisible/hidden-layer/transparent/white text, and embedded images
      const drawnStrikeBoxes: PdfBox[] = [];
      const hiddenTextMarks: PdfHiddenTextMark[] = [];
      let imageCount = 0;
      let maxImageCoverage = 0;
      let totalImageCoverage = 0;

      if (typeof OPS?.save === 'number') {
        try {
          const viewport = page.getViewport({ scale: 1 });
          const pageArea = Math.max(1, Math.abs(viewport.width * viewport.height));
          const opList = await page.getOperatorList();
          interface PdfGraphicsState {
            ctm: number[];
            lineWidth: number;
            textRenderingMode: number;
            fillAlpha: number;
            fillColorLum: number;
          }
          const gStack: PdfGraphicsState[] = [];
          const ocVisibleStack: boolean[] = [];
          const filledDarkBgBoxes: PdfRect[] = [];
          let state: PdfGraphicsState = {
            ctm: [1, 0, 0, 1, 0, 0],
            lineWidth: 1,
            textRenderingMode: 0,
            fillAlpha: 1,
            fillColorLum: 0,
          };
          let tm = [1, 0, 0, 1, 0, 0];
          let tlm = [1, 0, 0, 1, 0, 0];
          let textLeading = 0;

          const isOcVisible = () => ocVisibleStack.every(Boolean);

          const isInsideDarkBg = (px: number, py: number) =>
            filledDarkBgBoxes.some(b => px >= b.x0 - 2 && px <= b.x1 + 2 && py >= b.y0 - 4 && py <= b.y1 + 4);

          const recordHiddenIfNeeded = (rawArgs: unknown) => {
            const visibleOc = isOcVisible();
            const invisibleMode = state.textRenderingMode === 3 || state.textRenderingMode === 7;
            const transparent = state.fillAlpha < 0.05;
            const m = multiplyPdfMatrix(state.ctm, tm);
            const px = m[4]!;
            const py = m[5]!;
            const whiteOnWhite = state.fillColorLum >= 0.96 && !isInsideDarkBg(px, py);
            if (visibleOc && !invisibleMode && !transparent && !whiteOnWhite) return;
            const runStr = extractGlyphRunText(rawArgs).trim();
            if (!runStr) return;
            const reason: PdfHiddenTextMark['reason'] = !visibleOc
              ? 'HiddenLayer'
              : invisibleMode
                ? 'InvisibleText'
                : transparent
                  ? 'TransparentText'
                  : 'WhiteText';
            hiddenTextMarks.push({
              x: px,
              y: py,
              text: runStr.slice(0, 400),
              reason,
              matched: false,
            });
          };

          for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i]!;
            const args = opList.argsArray[i];
            if (fn === OPS.save) {
              gStack.push({ ...state, ctm: [...state.ctm] });
            } else if (fn === OPS.restore) {
              state = gStack.pop() ?? {
                ctm: [1, 0, 0, 1, 0, 0],
                lineWidth: 1,
                textRenderingMode: 0,
                fillAlpha: 1,
                fillColorLum: 0,
              };
            } else if (fn === OPS.transform) {
              const mat = toMatrix6(args);
              if (mat) state.ctm = multiplyPdfMatrix(state.ctm, mat);
            } else if (fn === OPS.paintFormXObjectBegin) {
              gStack.push({ ...state, ctm: [...state.ctm] });
              const formMatrix = Array.isArray(args) ? toMatrix6(args[0]) : null;
              if (formMatrix) {
                state.ctm = multiplyPdfMatrix(state.ctm, formMatrix);
              }
            } else if (fn === OPS.paintFormXObjectEnd) {
              state = gStack.pop() ?? {
                ctm: [1, 0, 0, 1, 0, 0],
                lineWidth: 1,
                textRenderingMode: 0,
                fillAlpha: 1,
                fillColorLum: 0,
              };
            } else if (fn === OPS.setLineWidth) {
              if (Array.isArray(args) && typeof args[0] === 'number' && Number.isFinite(args[0])) {
                state.lineWidth = args[0];
              }
            } else if (fn === OPS.setTextRenderingMode) {
              if (Array.isArray(args) && typeof args[0] === 'number' && Number.isFinite(args[0])) {
                state.textRenderingMode = args[0];
              }
            } else if (fn === OPS.setGState) {
              const pairs = Array.isArray(args) && Array.isArray(args[0]) ? args[0] : null;
              if (pairs) {
                for (const pair of pairs) {
                  if (Array.isArray(pair) && pair[0] === 'ca' && typeof pair[1] === 'number' && Number.isFinite(pair[1])) {
                    state.fillAlpha = pair[1];
                  }
                }
              }
            } else if (
              fn === OPS.setFillRGBColor ||
              fn === OPS.setFillGray ||
              fn === OPS.setFillCMYKColor
            ) {
              const lum = parsePdfFillLuminance(fn, args, opsMap);
              if (lum !== null) state.fillColorLum = lum;
            } else if (fn === OPS.beginMarkedContentProps) {
              const tag = Array.isArray(args) ? args[0] : null;
              const props = Array.isArray(args) ? args[1] : null;
              if (tag === 'OC' && ocConfig?.isVisible && props) {
                ocVisibleStack.push(Boolean(ocConfig.isVisible(props)));
              } else {
                ocVisibleStack.push(true);
              }
            } else if (fn === OPS.beginMarkedContent) {
              ocVisibleStack.push(true);
            } else if (fn === OPS.endMarkedContent) {
              ocVisibleStack.pop();
            } else if (fn === OPS.beginText) {
              tm = [1, 0, 0, 1, 0, 0];
              tlm = [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.endText) {
              tm = [1, 0, 0, 1, 0, 0];
              tlm = [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.setTextMatrix) {
              const mat = toMatrix6(args);
              if (mat) {
                tm = [...mat];
                tlm = [...mat];
              }
            } else if (fn === OPS.moveText) {
              if (Array.isArray(args) && typeof args[0] === 'number' && typeof args[1] === 'number') {
                tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, args[0], args[1]]);
                tm = [...tlm];
              }
            } else if (fn === OPS.setLeadingMoveText) {
              if (Array.isArray(args) && typeof args[0] === 'number' && typeof args[1] === 'number') {
                textLeading = -args[1];
                tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, args[0], args[1]]);
                tm = [...tlm];
              }
            } else if (fn === OPS.setLeading) {
              if (Array.isArray(args) && typeof args[0] === 'number') {
                textLeading = args[0];
              }
            } else if (fn === OPS.nextLine) {
              tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, 0, -textLeading]);
              tm = [...tlm];
            } else if (fn === OPS.nextLineShowText || fn === OPS.nextLineSetSpacingShowText) {
              tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, 0, -textLeading]);
              tm = [...tlm];
              recordHiddenIfNeeded(args);
            } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
              recordHiddenIfNeeded(args);
            } else if (fn === OPS.constructPath) {
              if (isOcVisible() && state.fillAlpha >= 0.05 && Array.isArray(args) && typeof args[0] === 'number') {
                const paintOp = args[0];
                const pathBuffers = Array.isArray(args[1]) ? args[1] : null;
                const buf = pathBuffers?.[0] as ArrayLike<number> | null | undefined;
                inspectConstructedPath(
                  paintOp,
                  buf,
                  state.ctm,
                  state.lineWidth,
                  state.fillColorLum,
                  strokePathOps,
                  fillPathOps,
                  drawnStrikeBoxes,
                  filledDarkBgBoxes,
                );
              }
            } else if (imageOps.has(fn)) {
              imageCount += 1;
              const imgW = Math.hypot(state.ctm[0]!, state.ctm[1]!);
              const imgH = Math.hypot(state.ctm[2]!, state.ctm[3]!);
              const cov = (imgW * imgH) / pageArea;
              if (cov > maxImageCoverage) maxImageCoverage = cov;
              totalImageCoverage += cov;
            }
          }
        } catch {
          pdfOmissions.push(
            `Could not inspect embedded graphics/images/paths on page ${n}; drawn strikethroughs, hidden layers, or scanned content may be omitted from text extraction.`,
          );
        }
      }

      // 3. Extract text items and exclude struck, redacted, drawn-struck, hidden-layer, invisible, transparent, white, and micro text
      const content = await page.getTextContent();
      const rawParts: string[] = [];
      const cleanParts: string[] = [];
      let pageHasDrawnStrike = false;
      let pageHasHiddenText = false;

      for (const item of content.items) {
        if (!('str' in item)) continue;
        const piece = item.str + (item.hasEOL ? '\n' : ' ');
        rawParts.push(piece);
        const trimmedStr = item.str.trim();

        const annotOverlap = findOverlappingStrikeOrRedact(item, strikeOrRedactBoxes);
        if (annotOverlap) {
          struckOrRedactedItems.push({
            page: n,
            subtype: annotOverlap.subtype,
            text: trimmedStr.slice(0, 400),
          });
          continue;
        }

        const drawnOverlap = findOverlappingDrawnStrike(item, drawnStrikeBoxes);
        if (drawnOverlap) {
          pageHasDrawnStrike = true;
          struckOrRedactedItems.push({
            page: n,
            subtype: drawnOverlap.subtype,
            text: trimmedStr.slice(0, 400),
          });
          continue;
        }

        const hiddenMatch = findMatchingHiddenTextMark(item, hiddenTextMarks);
        if (hiddenMatch) {
          pageHasHiddenText = true;
          struckOrRedactedItems.push({
            page: n,
            subtype: hiddenMatch.reason,
            text: trimmedStr.slice(0, 400),
          });
          continue;
        }

        const t = Array.isArray(item.transform) ? (item.transform as number[]) : null;
        const effectiveH =
          typeof item.height === 'number' && item.height > 0
            ? item.height
            : t && t.length >= 4
              ? Math.hypot(t[2]!, t[3]!)
              : 10;
        if (trimmedStr.length > 0 && effectiveH > 0 && effectiveH < 1.5) {
          pageHasHiddenText = true;
          struckOrRedactedItems.push({
            page: n,
            subtype: 'MicroText',
            text: trimmedStr.slice(0, 400),
          });
          continue;
        }

        cleanParts.push(piece);
      }

      // Record any hidden-layer or invisible text marks that did not match a TextContent item coordinate directly
      for (const mark of hiddenTextMarks) {
        if (!mark.matched) {
          pageHasHiddenText = true;
          struckOrRedactedItems.push({
            page: n,
            subtype: mark.reason,
            text: mark.text,
          });
        }
      }

      if (pageHasDrawnStrike) drawnStrikePages.push(n);
      if (pageHasHiddenText) hiddenTextPages.push(n);

      const text = rawParts.join('').trim();
      const cleanPageText = cleanParts.join('').trim();
      if (text) hasText = true;
      else missing.push(n);
      if (cleanPageText) hasCleanText = true;

      if (
        text &&
        imageCount > 0 &&
        (maxImageCoverage >= 0.25 || totalImageCoverage >= 0.3 || text.length < 80)
      ) {
        imageHeavyPages.push(n);
      }

      const start = body.length;
      body += `Page ${n}\n${text}\n\n`;
      if (cleanPageText) {
        const cleanStart = cleanBody.length;
        cleanBody += `Page ${n}\n${cleanPageText}\n\n`;
        cleanPageOffsets.push({ page: n, start: cleanStart, end: cleanBody.length });
        cleanPages.push({ page: n, text: cleanPageText });
      }
      sections.push({ label: `Page ${n}`, start, end: body.length });
      if (body.length > 1_000_000)
        throw new ImportFailure(
          'The extracted text exceeds one million characters. Import a smaller PDF.',
        );
      page.cleanup();
    }

    if (hasAcroFormFields || annotatedPages.length > 0) {
      const pageDesc = annotatedPages.length > 0 ? ` on pages ${annotatedPages.join(', ')}` : '';
      const subtypesList = [...annotationSubtypes].filter(s => s !== 'Widget').sort();
      const subtypeDesc = subtypesList.length > 0 ? ` (${subtypesList.join(', ')})` : '';
      pdfOmissions.push(
        `PDF contains interactive form fields or markup annotations${subtypeDesc}${pageDesc} that are not included in plain text extraction.`,
      );
    }
    if (drawnStrikePages.length > 0) {
      pdfOmissions.push(
        `PDF contains drawn strikethrough lines or bars across text on pages ${drawnStrikePages.join(', ')}; struck text was excluded from clean verification text.`,
      );
    }
    if (hiddenTextPages.length > 0) {
      pdfOmissions.push(
        `PDF contains hidden, invisible, off-layer, or micro-sized text on pages ${hiddenTextPages.join(', ')}; hidden text was excluded from clean verification text.`,
      );
    }
    if (hasSignatureFields) {
      const pageDesc = signaturePages.length > 0 ? ` on pages ${signaturePages.join(', ')}` : '';
      pdfOmissions.push(
        `PDF contains digital signature fields${pageDesc} that are not verified by plain text extraction.`,
      );
    }
    if (imageHeavyPages.length > 0) {
      pdfOmissions.push(
        `Pages ${imageHeavyPages.join(', ')} contain substantial unanalyzed images alongside text (possibly scanned pages with headers/page numbers); OCR is not connected yet.`,
      );
    }

    const document: ExtractedDocument = {
      body: hasText ? body : null,
      textStatus: !hasText
        ? 'unavailable'
        : missing.length || pdfOmissions.length || workerWarnings.length
          ? 'partial'
          : 'ready',
      mediaType: 'application/pdf',
      extraction: {
        parser: `pdfjs-${version}`,
        pages: pdf.numPages,
        sections: hasText ? sections : [],
        notes: [
          'Text extraction only. Images, handwriting, signatures, annotations, form values and visual layout are not analyzed. Reading order may differ from the original.',
          ...(missing.length
            ? [
                `No extractable text on pages ${missing.join(', ')}. They may be blank or require OCR; OCR is not connected yet.`.slice(
                  0,
                  1000,
                ),
              ]
            : []),
          ...pdfOmissions.map((n) => n.slice(0, 1000)),
          ...workerWarnings,
        ],
      },
    };

    return {
      document,
      cleanText: hasCleanText ? cleanBody : null,
      cleanPageOffsets: hasCleanText ? cleanPageOffsets : [],
      cleanPages: hasCleanText ? cleanPages : [],
      struckOrRedactedItems,
      annotationSubtypes: [...annotationSubtypes].sort(),
      hasSignatureFields,
    };
  } catch (e) {
    if (e instanceof ImportFailure) throw e;
    if (e instanceof Error && e.name === 'PasswordException')
      throw new ImportFailure(
        'This PDF requires a password. Save an unlocked copy and import it; Counsel OS does not retain PDF passwords.',
      );
    throw new ImportFailure(
      'This PDF could not be read completely. It may be damaged or use unsupported features. Try exporting a new PDF.',
    );
  } finally {
    await task.destroy();
  }
}

/**
 * Extracts a `.pdf` specifically for deterministic verification pipelines:
 * returns full PDF metadata plus a `cleanText` view that excludes text items
 * spatially covered by `StrikeOut` or `Redact` annotations so struck clauses
 * never satisfy contract-text verifiers.
 */
export async function extractPdfForVerification(bytes: Uint8Array): Promise<PdfVerificationExtraction> {
  return extractPdfInternal(bytes);
}

export interface PdfModelText {
  /** Text a reader can see. Hidden, struck, and redacted text and invisible characters are removed. */
  text: string | null;
  textStatus: ExtractedDocument['textStatus'];
  notes: string[];
  /** Authoritative 1-based page character offsets into `text`. */
  pageOffsets: PdfPageOffset[];
  /** Removed text, grouped by reason. It has no document text, so it is safe to show to a model. */
  removed: Array<{ reason: string; count: number; pages: number[] }>;
  /** One sentence that describes `removed`, or `null` when nothing was removed. */
  suspiciousContentWarning: string | null;
}

/**
 * Extracts PDF text for a language model. A PDF can carry text that the lawyer cannot see (white,
 * micro-sized, off-layer, or covered text) and that gives instructions to the model, so the model gets only
 * the same clean text that the verifiers use.
 */
export async function extractPdfForModel(bytes: Uint8Array): Promise<PdfModelText> {
  if (!bytes.length || bytes.length > 25_000_000)
    throw new ImportFailure('Choose a nonempty document of 25 MB or less.');
  const { document, cleanText, cleanPages, struckOrRedactedItems } = await extractPdfInternal(bytes);

  let finalText: string | null = null;
  let suspiciousCount = 0;
  const pageOffsets: PdfPageOffset[] = [];

  if (cleanText !== null) {
    if (cleanPages && cleanPages.length > 0) {
      let built = '';
      for (const cp of cleanPages) {
        const sanitized = stripInvisibleFormatCharsForVerification(cp.text);
        suspiciousCount += sanitized.suspiciousCount;
        const start = built.length;
        built += `Page ${cp.page}\n${sanitized.cleanText}\n\n`;
        pageOffsets.push({ page: cp.page, start, end: built.length });
      }
      finalText = built;
    } else {
      const sanitized = stripInvisibleFormatCharsForVerification(cleanText);
      finalText = sanitized.cleanText;
      suspiciousCount = sanitized.suspiciousCount;
    }
  }

  const byReason = new Map<string, { count: number; pages: Set<number> }>();
  for (const item of struckOrRedactedItems) {
    const group = byReason.get(item.subtype) ?? { count: 0, pages: new Set<number>() };
    group.count += 1;
    group.pages.add(item.page);
    byReason.set(item.subtype, group);
  }
  const removed = [...byReason].map(([reason, g]) => ({ reason, count: g.count, pages: [...g.pages] }));
  if (finalText !== null && suspiciousCount > 0) {
    removed.push({ reason: 'InvisibleCharacters', count: suspiciousCount, pages: [] });
  }

  return {
    text: finalText,
    textStatus: finalText === null ? 'unavailable' : removed.length > 0 ? 'partial' : document.textStatus,
    notes: document.extraction.notes,
    pageOffsets,
    removed,
    suspiciousContentWarning:
      removed.length === 0
        ? null
        : `This PDF contains text that is hidden, struck, or redacted (${removed
            .map(r => `${r.reason}: ${r.count}${r.pages.length > 0 ? ` on page ${r.pages.join(', ')}` : ''}`)
            .join('; ')}). That text was removed before the model read the file. Open the original to examine it.`,
  };
}

export async function extractDocument(
  bytes: Uint8Array,
  extension: string,
  options: ExtractDocumentOptions = {},
): Promise<ExtractedDocument> {
  if (!bytes.length || bytes.length > 25_000_000)
    throw new ImportFailure('Choose a nonempty document of 25 MB or less.');
  if (extension === 'docx') {
    try {
      const pkg = validateAndOpenDocx(bytes);
      return buildDocxExtractedDocument(pkg, {
        changes: options.docxChanges ?? 'all',
        comments: options.docxComments ?? true,
      });
    } catch (e) {
      if (e instanceof ImportFailure) throw e;
      throw new ImportFailure(
        'This Word file could not be safely read. It may be damaged, encrypted, or not a .docx. Save a new .docx copy.',
      );
    }
  }
  if (extension !== 'pdf')
    throw new ImportFailure('This file is not a readable PDF.');
  const extracted = await extractPdfInternal(bytes);
  return extracted.document;
}

export async function runFileWorker(extension: string): Promise<void> {
  restrictWorker();
  try {
    const bytes = new Uint8Array(await Bun.stdin.arrayBuffer());
    await Bun.write(Bun.stdout, JSON.stringify(await extractDocument(bytes, extension)));
  } catch (e) {
    await Bun.write(
      Bun.stdout,
      JSON.stringify({
        error:
          e instanceof ImportFailure
            ? e.message
            : 'This document could not be extracted safely. Try a new copy.',
      }),
    );
  }
}
if (import.meta.main) await runFileWorker(process.argv[2] ?? '');
