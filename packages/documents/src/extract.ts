/// <reference path="./pdfjs-worker.d.ts" />
/** Private parser entrypoint, receives original bytes only on stdin. Never open document URLs. */
import { unzipSync } from 'fflate';
import { DocumentError, type ExtractedDocument } from '@counsel-os/contracts';
import { openDocx } from './docx/package';
import { docxToMarkdown, type ChangesMode } from './docx/markdown';
import { extractRedlines, type ExtractResult } from './docx/extract';
import { descendants, W_NS } from './docx/model';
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

export interface DocxVerificationExtraction {
  document: ExtractedDocument;
  /** Clean accept-all body text with comments excluded (safe for contract-text verifiers). */
  cleanText: string | null;
  /** Structured tracked changes and comments kept separate from body text. */
  redlines: ExtractResult;
  /** True when the `.docx` contains any unresolved w:ins / w:del / w:moveFrom / w:moveTo markup (body or non-body). */
  hasUnresolvedChanges: boolean;
  /** Count of unresolved tracked change wrapper elements across document parts. */
  unresolvedChangeElementCount: number;
  /** Count of comments present in the `.docx`. */
  commentCount: number;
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

const TRACKED_CHANGE_WRAPPER_TAGS = new Set(['ins', 'del', 'moveFrom', 'moveTo']);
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
  opts: { changes: ChangesMode; comments: boolean },
): ExtractedDocument {
  const result = docxToMarkdown(pkg, { changes: opts.changes, comments: opts.comments });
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
    const document = buildDocxExtractedDocument(pkg, { changes: 'accept', comments: false });
    const redlines = extractRedlines(pkg, fileLabel);
    const unresolvedChangeElementCount = countTrackedChangeElements(pkg);
    const hasUnresolvedChanges =
      unresolvedChangeElementCount > 0 ||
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

function hasPdfAnnotationContent(annot: Record<string, unknown>): boolean {
  const subtype = typeof annot['subtype'] === 'string' ? annot['subtype'] : '';
  if (subtype === 'Widget') {
    return true;
  }
  const contentsObj = annot['contentsObj'] as { str?: unknown } | undefined;
  const contentsStr =
    (typeof contentsObj?.str === 'string' ? contentsObj.str : '') ||
    (typeof annot['contents'] === 'string' ? annot['contents'] : '');
  if (contentsStr.trim().length > 0) return true;
  if (annot['richText']) return true;
  const fieldValue = annot['fieldValue'];
  if (typeof fieldValue === 'string' && fieldValue.trim().length > 0) return true;
  if (Array.isArray(fieldValue) && fieldValue.length > 0) return true;
  if (
    subtype === 'Text' ||
    subtype === 'FreeText' ||
    subtype === 'Stamp' ||
    subtype === 'Ink' ||
    subtype === 'FileAttachment' ||
    subtype === 'Sound'
  ) {
    return true;
  }
  return false;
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
  if (extension !== 'pdf' || !new TextDecoder().decode(bytes.slice(0, 1024)).includes('%PDF-'))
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
    data: bytes,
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
      hasText = false;
    const sections: ExtractedDocument['extraction']['sections'] = [],
      missing: number[] = [],
      annotatedPages: number[] = [],
      imageHeavyPages: number[] = [],
      pdfOmissions: string[] = [];

    let hasAcroFormFields = false;
    try {
      const fields = await pdf.getFieldObjects();
      if (fields && Object.keys(fields).length > 0) {
        hasAcroFormFields = true;
      }
    } catch {
      /* ignore if PDF has no field objects */
    }

    const imageOps = new Set<number>(
      [
        OPS?.paintImageXObject,
        OPS?.paintInlineImageXObject,
        OPS?.paintImageXObjectRepeat,
        OPS?.paintImageMaskXObject,
      ].filter((op): op is number => typeof op === 'number'),
    );

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : ''))
        .join('')
        .trim();
      if (text) hasText = true;
      else missing.push(n);

      // Inspect annotations and interactive form widgets on the page
      try {
        const annots = await page.getAnnotations({ intent: 'display' });
        if (
          Array.isArray(annots) &&
          annots.some((a) => a && typeof a === 'object' && hasPdfAnnotationContent(a as Record<string, unknown>))
        ) {
          annotatedPages.push(n);
        }
      } catch {
        /* ignore annotation read failure on non-annotated pages */
      }

      // Detect pages with large embedded images (e.g. scanned page with stamped page number)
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

          for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i]!;
            const args = opList.argsArray[i];
            if (fn === OPS.save) {
              stack.push([...ctm]);
            } else if (fn === OPS.restore) {
              ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
              ctm = multiplyPdfMatrix(ctm, args as number[]);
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
          /* ignore operator list errors */
        }
      }

      const start = body.length;
      body += `Page ${n}\n${text}\n\n`;
      sections.push({ label: `Page ${n}`, start, end: body.length });
      if (body.length > 1_000_000)
        throw new ImportFailure(
          'The extracted text exceeds one million characters. Import a smaller PDF.',
        );
      page.cleanup();
    }

    if (hasAcroFormFields || annotatedPages.length > 0) {
      const pageDesc = annotatedPages.length > 0 ? ` on pages ${annotatedPages.join(', ')}` : '';
      pdfOmissions.push(
        `PDF contains interactive form fields or annotations with content${pageDesc} that are not included in plain text extraction.`,
      );
    }
    if (imageHeavyPages.length > 0) {
      pdfOmissions.push(
        `Pages ${imageHeavyPages.join(', ')} contain substantial unanalyzed images alongside text (possibly scanned pages with headers/page numbers); OCR is not connected yet.`,
      );
    }

    return {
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
