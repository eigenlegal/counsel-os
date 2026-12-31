/// <reference path="./pdfjs-worker.d.ts" />
/** Private parser entrypoint, receives original bytes only on stdin. Never open document URLs. */
import { unzipSync } from 'fflate';
import { DocumentError, type ExtractedDocument } from '@counsel-os/contracts';
import { openDocx } from './docx/package';
import { docxToMarkdown, type ChangesMode } from './docx/markdown';
import { extractRedlines, type ExtractResult } from './docx/extract';
import { descendants, modelOf, W_NS } from './docx/model';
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
  kind: 'strike' | 'dstrike' | 'vanish' | 'webHidden';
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

export interface PdfVerificationExtraction {
  document: ExtractedDocument;
  /** Extracted PDF text with text spatially covered by StrikeOut or Redact annotations excluded. */
  cleanText: string | null;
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

interface PdfBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  subtype: string;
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
      missing: number[] = [],
      annotatedPages: number[] = [],
      signaturePages: number[] = [],
      imageHeavyPages: number[] = [],
      pdfOmissions: string[] = [],
      struckOrRedactedItems: PdfStruckOrRedactedItem[] = [],
      annotationSubtypes = new Set<string>();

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

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);

      // Inspect annotations and interactive form widgets on the page first (also captures StrikeOut/Redact geometry)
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

      const content = await page.getTextContent();
      const rawParts: string[] = [];
      const cleanParts: string[] = [];
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const piece = item.str + (item.hasEOL ? '\n' : ' ');
        rawParts.push(piece);
        const overlap = findOverlappingStrikeOrRedact(item, strikeOrRedactBoxes);
        if (overlap) {
          struckOrRedactedItems.push({
            page: n,
            subtype: overlap.subtype,
            text: item.str.trim().slice(0, 400),
          });
        } else {
          cleanParts.push(piece);
        }
      }

      const text = rawParts.join('').trim();
      const cleanPageText = cleanParts.join('').trim();
      if (text) hasText = true;
      else missing.push(n);
      if (cleanPageText) hasCleanText = true;

      // Detect pages with large embedded images (including images drawn inside Form XObjects)
      if (text && imageOps.size > 0 && typeof OPS?.save === 'number') {
        try {
          const viewport = page.getViewport({ scale: 1 });
          const pageArea = Math.max(1, Math.abs(viewport.width * viewport.height));
          const opList = await page.getOperatorList();
          const stack: number[][] = [];
          let ctm = [1, 0, 0, 1, 0, 0];
          let maxImageCoverage = 0;
          let totalImageCoverage = 0;
          let imageCount = 0;

          const toMatrix6 = (raw: unknown): number[] | null => {
            if (!raw || typeof raw !== 'object') return null;
            const len = (raw as ArrayLike<number>).length;
            if (typeof len !== 'number' || len < 6) return null;
            const arr = Array.from(raw as ArrayLike<number>).slice(0, 6);
            return arr.every(v => typeof v === 'number' && Number.isFinite(v)) ? arr : null;
          };

          for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i]!;
            const args = opList.argsArray[i];
            if (fn === OPS.save) {
              stack.push([...ctm]);
            } else if (fn === OPS.restore) {
              ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.transform) {
              const mat = toMatrix6(args);
              if (mat) ctm = multiplyPdfMatrix(ctm, mat);
            } else if (fn === OPS.paintFormXObjectBegin) {
              stack.push([...ctm]);
              const formMatrix = Array.isArray(args) ? toMatrix6(args[0]) : null;
              if (formMatrix) {
                ctm = multiplyPdfMatrix(ctm, formMatrix);
              }
            } else if (fn === OPS.paintFormXObjectEnd) {
              ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
            } else if (imageOps.has(fn)) {
              imageCount += 1;
              const imgW = Math.hypot(ctm[0]!, ctm[1]!);
              const imgH = Math.hypot(ctm[2]!, ctm[3]!);
              const cov = (imgW * imgH) / pageArea;
              if (cov > maxImageCoverage) maxImageCoverage = cov;
              totalImageCoverage += cov;
            }
          }

          if (
            imageCount > 0 &&
            (maxImageCoverage >= 0.25 || totalImageCoverage >= 0.3 || text.length < 80)
          ) {
            imageHeavyPages.push(n);
          }
        } catch {
          pdfOmissions.push(
            `Could not inspect embedded graphics/images on page ${n}; scanned or image content may be omitted from text extraction.`,
          );
        }
      }

      const start = body.length;
      body += `Page ${n}\n${text}\n\n`;
      if (cleanPageText) {
        cleanBody += `Page ${n}\n${cleanPageText}\n\n`;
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
