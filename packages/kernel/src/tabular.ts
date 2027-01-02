import { createHash } from 'node:crypto';
import type {
  TabularCell,
  TabularCellConfidence,
  TabularCellGrounding,
  TabularCellVerificationStatus,
  TabularCitation,
  TabularReviewTable,
  TabularTableSummary,
} from '@counsel-os/contracts';

/** Letters and digits of scripts that separate words with whitespace/punctuation. */
const WORD_CHAR_RE =
  /(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{N}]/u;

/** Invisible format characters stripped before deterministic substring grounding. */
const INVISIBLE_FORMAT_RE = /[\u00AD\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]|\uDB40[\uDC00-\uDC7F]/g;

/** Minimum non-whitespace characters required for a quote to verify grounding. */
export const MIN_TABULAR_QUOTE_COMPACT_CHARS = 4;

/** Strips invisible format characters so hidden control chars never break or spoof grounding. */
export function stripInvisibleForGrounding(raw: string): string {
  return raw.replace(INVISIBLE_FORMAT_RE, '');
}

/**
 * True when `text[start, end)` does not cut through the middle of a word or number.
 * Prevents false grounding such as matching "limited liability" inside "unlimited liability"
 * or "90 days" inside "190 days".
 */
function isTokenBounded(text: string, start: number, end: number): boolean {
  const cuts = (left: number): boolean => {
    const a = text[left] ?? '';
    const b = text[left + 1] ?? '';
    if (WORD_CHAR_RE.test(a) && WORD_CHAR_RE.test(b)) return true;
    if (/[.,]/.test(a) && /\d/.test(b) && /\d/.test(text[left - 1] ?? '')) return true;
    return /\d/.test(a) && /[.,]/.test(b) && /\d/.test(text[left + 2] ?? '');
  };
  return !cuts(start - 1) && !cuts(end - 1);
}

/** Returns start offsets of every token-bounded occurrence of `needle` in `text`. */
export function findTokenBoundedOccurrences(text: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    if (isTokenBounded(text, i, i + needle.length)) out.push(i);
  }
  return out;
}

/**
 * Normalizes whitespace to single spaces while building a mapping from each normalized
 * character offset back to its original character offset in `raw`.
 */
function normalizeWhitespaceWithIndexMap(raw: string): { text: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let inWs = true; // trims leading whitespace
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      if (!inWs) {
        chars.push(' ');
        map.push(i);
        inWs = true;
      }
    } else {
      chars.push(ch);
      map.push(i);
      inWs = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    map.pop();
  }
  return { text: chars.join(''), map };
}

/** Authoritative 1-based page character range emitted by a document extractor (e.g. PDF). */
export interface TabularPageOffset {
  page: number;
  start: number;
  end: number;
}

/**
 * Derives deterministic 1-based page and 1-based paragraph index for a character offset
 * in the extracted document text.
 *
 * When `pageOffsets` from the PDF extractor are provided, they are used authoritatively
 * (immune to contract body text imitating a page marker). When omitted, falls back to
 * explicit synthetic markers (`--- Page N ---`, `## Page N`, `[Page N]`).
 */
export function computeDeterministicLocator(
  documentText: string,
  charOffset: number,
  pageOffsets?: readonly TabularPageOffset[],
): { page?: number; paragraph?: number; label: string } {
  const clampedOffset = Math.max(0, Math.min(charOffset, documentText.length));
  const prefix = documentText.slice(0, clampedOffset);

  let page: number | undefined;
  if (pageOffsets && pageOffsets.length > 0) {
    for (const seg of pageOffsets) {
      if (clampedOffset >= seg.start && clampedOffset < seg.end) {
        page = seg.page;
        break;
      }
      if (seg.start <= clampedOffset) {
        page = seg.page;
      }
    }
  } else {
    const pageRe = /(?:^|\n)(?:---\s*Page\s+(\d+)\s*---|##\s*Page\s+(\d+)|\[Page\s+(\d+)\])(?=\s|$)/gi;
    let m: RegExpExecArray | null;
    while ((m = pageRe.exec(prefix)) !== null) {
      const n = Number(m[1] ?? m[2] ?? m[3]);
      if (Number.isInteger(n) && n > 0) page = n;
    }
  }

  // Count non-empty paragraphs (blank-line separated blocks) before charOffset
  const blocks = prefix.replace(/\r\n/g, '\n').split(/\n\s*\n/).filter(b => b.trim().length > 0);
  const paragraph = Math.max(1, blocks.length);

  const label = page ? `Page ${page}, ¶${paragraph}` : `¶${paragraph}`;
  return { ...(page ? { page } : {}), paragraph, label };
}

export interface RawTabularQuoteInput {
  quote: string;
  location?: string;
}

export interface RawTabularExtractionInput {
  value: string | null;
  notFound?: boolean;
  confidence?: TabularCellConfidence | null;
  citations?: readonly RawTabularQuoteInput[];
  needsReviewReason?: string;
}

export interface VerifiedTabularCellResult {
  value: string | null;
  verificationStatus: TabularCellVerificationStatus;
  confidence: TabularCellConfidence | null;
  citations: TabularCitation[];
  grounding: TabularCellGrounding;
}

export interface VerifyTabularCellGroundingOptions {
  textStatus?: 'ready' | 'partial' | 'unavailable';
  /** True when the document text sent to the model was truncated before extraction. */
  truncated?: boolean;
  /** Human-readable coverage reason explaining why extraction was partial or truncated. */
  coverageNote?: string;
  /** Authoritative 1-based page character offsets into `documentText` (from PDF extractor). */
  pageOffsets?: readonly TabularPageOffset[];
}

/**
 * Deterministically verifies a single extracted tabular cell against the clean extracted
 * document text.
 *
 * Hard Kernel Invariants:
 * 1. A cell is marked `'green'` ONLY when:
 *    - `documentText` is non-empty and readable (`textStatus !== 'unavailable'`),
 *    - `notFound` is false and `value` is non-empty,
 *    - at least 1 citation quote is provided, AND
 *    - EVERY provided citation quote token-bounded substring-matches the document text
 *      (exact or whitespace-normalized after stripping invisible format chars).
 * 2. When `notFound` is true (or `value` is null/empty):
 *    - If document text is `'partial'` or `truncated` is true, status MUST be `'needs_review'`
 *      with an explicit coverage reason (honest coverage: absence cannot be asserted over unread text).
 *    - Otherwise status is `'not_found'` — NEVER `'green'`.
 * 3. When any quote fails verbatim verification, no quotes are supplied for an extracted value,
 *    or the document had no extractable text, status is `'needs_review'` with an explicit reason.
 */
export function verifyTabularCellGrounding(
  raw: RawTabularExtractionInput,
  documentText: string | null | undefined,
  opts: VerifyTabularCellGroundingOptions = {},
): VerifiedTabularCellResult {
  const confidence: TabularCellConfidence | null = raw.confidence ?? null;
  const trimmedValue = typeof raw.value === 'string' ? raw.value.trim() : '';
  const cleanDoc = typeof documentText === 'string' ? stripInvisibleForGrounding(documentText) : '';

  if (opts.textStatus === 'unavailable' || cleanDoc.trim().length === 0) {
    return {
      value: trimmedValue || null,
      verificationStatus: 'needs_review',
      confidence,
      citations: [],
      grounding: {
        checkedCount: 0,
        groundedCount: 0,
        ungroundedCount: 0,
        reason: 'Document contains no extractable text to verify cell grounding.',
      },
    };
  }

  if (raw.notFound || !trimmedValue) {
    if (opts.truncated || opts.textStatus === 'partial') {
      const coverageReason =
        opts.coverageNote?.trim() ||
        (opts.truncated
          ? 'Document text was truncated before extraction; clause may appear in unread text.'
          : 'Document text extraction was partial; absence of this clause cannot be confirmed.');
      return {
        value: trimmedValue || null,
        verificationStatus: 'needs_review',
        confidence,
        citations: [],
        grounding: {
          checkedCount: 0,
          groundedCount: 0,
          ungroundedCount: 0,
          reason: (raw.needsReviewReason
            ? `${raw.needsReviewReason} (${coverageReason})`
            : coverageReason
          ).slice(0, 600),
        },
      };
    }
    return {
      value: trimmedValue || null,
      verificationStatus: 'not_found',
      confidence,
      citations: [],
      grounding: {
        checkedCount: 0,
        groundedCount: 0,
        ungroundedCount: 0,
        reason: raw.needsReviewReason || 'Clause or fact not found in document.',
      },
    };
  }

  const rawCitations = (raw.citations ?? []).filter(
    c => typeof c.quote === 'string' && c.quote.trim().length > 0,
  );

  if (rawCitations.length === 0) {
    return {
      value: trimmedValue,
      verificationStatus: 'needs_review',
      confidence,
      citations: [],
      grounding: {
        checkedCount: 0,
        groundedCount: 0,
        ungroundedCount: 0,
        reason: 'Model returned a value without any verbatim source quote.',
      },
    };
  }

  const normalizedDoc = normalizeWhitespaceWithIndexMap(cleanDoc);
  const verifiedCitations: TabularCitation[] = [];
  let groundedCount = 0;
  let ungroundedCount = 0;
  const failureReasons: string[] = [];

  for (const item of rawCitations.slice(0, 12)) {
    const cleanQuote = stripInvisibleForGrounding(item.quote).trim();
    const compactLen = cleanQuote.replace(/\s+/g, '').length;
    if (compactLen < MIN_TABULAR_QUOTE_COMPACT_CHARS) {
      ungroundedCount += 1;
      const reason = `Quote "${cleanQuote}" is too short (< ${MIN_TABULAR_QUOTE_COMPACT_CHARS} chars) to verify.`;
      failureReasons.push(reason);
      verifiedCitations.push({
        quote: cleanQuote.slice(0, 2000),
        ...(item.location?.trim() ? { location: item.location.trim().slice(0, 240) } : {}),
        matched: false,
        reason,
      });
      continue;
    }

    const exactOffsets = findTokenBoundedOccurrences(cleanDoc, cleanQuote);
    if (exactOffsets.length > 0) {
      groundedCount += 1;
      const charOffset = exactOffsets[0]!;
      const loc = computeDeterministicLocator(cleanDoc, charOffset, opts.pageOffsets);
      const location = item.location?.trim()
        ? `${item.location.trim()} (${loc.label})`
        : loc.label;
      verifiedCitations.push({
        quote: cleanQuote.slice(0, 2000),
        location: location.slice(0, 240),
        matched: true,
        matchMode: 'exact',
        charOffset,
        ...(loc.page ? { page: loc.page } : {}),
        ...(loc.paragraph ? { paragraph: loc.paragraph } : {}),
      });
      continue;
    }

    const normalizedQuote = cleanQuote.replace(/\s+/g, ' ').trim();
    const normOffsets = findTokenBoundedOccurrences(normalizedDoc.text, normalizedQuote);
    if (normOffsets.length > 0) {
      groundedCount += 1;
      const normIdx = normOffsets[0]!;
      const charOffset = normalizedDoc.map[normIdx] ?? 0;
      const loc = computeDeterministicLocator(cleanDoc, charOffset, opts.pageOffsets);
      const location = item.location?.trim()
        ? `${item.location.trim()} (${loc.label})`
        : loc.label;
      verifiedCitations.push({
        quote: cleanQuote.slice(0, 2000),
        location: location.slice(0, 240),
        matched: true,
        matchMode: 'normalized_whitespace',
        charOffset,
        ...(loc.page ? { page: loc.page } : {}),
        ...(loc.paragraph ? { paragraph: loc.paragraph } : {}),
      });
      continue;
    }

    ungroundedCount += 1;
    const reason = `Quote "${cleanQuote.slice(0, 80)}" did not match extracted document text verbatim.`;
    failureReasons.push(reason);
    verifiedCitations.push({
      quote: cleanQuote.slice(0, 2000),
      ...(item.location?.trim() ? { location: item.location.trim().slice(0, 240) } : {}),
      matched: false,
      reason,
    });
  }

  const allGrounded = groundedCount >= 1 && ungroundedCount === 0;
  const verificationStatus: TabularCellVerificationStatus =
    allGrounded && !raw.needsReviewReason ? 'green' : 'needs_review';

  const reason =
    verificationStatus === 'green'
      ? undefined
      : raw.needsReviewReason ||
        failureReasons[0] ||
        'Verbatim quote grounding could not be confirmed.';

  return {
    value: trimmedValue,
    verificationStatus,
    confidence,
    citations: verifiedCitations,
    grounding: {
      checkedCount: verifiedCitations.length,
      groundedCount,
      ungroundedCount,
      ...(reason ? { reason: reason.slice(0, 600) } : {}),
    },
  };
}

/** Deterministic SHA-256 digest of a cell's extracted value, citations, and verification state. */
export function computeTabularCellSha256(
  docPath: string,
  cell: Pick<TabularCell, 'columnId' | 'value' | 'verificationStatus' | 'citations'>,
): string {
  const canonical = JSON.stringify({
    docPath,
    columnId: cell.columnId,
    value: cell.value ?? null,
    verificationStatus: cell.verificationStatus,
    citations: cell.citations.map(c => ({
      quote: c.quote,
      location: c.location ?? null,
      matched: c.matched,
    })),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Computes aggregate verification & lawyer review counts for a table summary. */
export function summarizeTabularTable(table: TabularReviewTable): TabularTableSummary {
  let greenCount = 0;
  let needsReviewCount = 0;
  let notFoundCount = 0;
  let flaggedCount = 0;
  let reviewedCount = 0;

  const colIds = new Set(table.columns.map(c => c.id));
  for (const row of table.rows) {
    for (const [colId, cell] of Object.entries(row.cells)) {
      if (!colIds.has(colId)) continue;
      if (cell.verificationStatus === 'green') greenCount += 1;
      else if (cell.verificationStatus === 'needs_review' || cell.verificationStatus === 'error') {
        needsReviewCount += 1;
      } else if (cell.verificationStatus === 'not_found') {
        notFoundCount += 1;
      }
      if (cell.reviewStatus === 'flagged') flaggedCount += 1;
      else if (cell.reviewStatus === 'reviewed') reviewedCount += 1;
    }
  }

  return {
    id: table.id,
    matterId: table.matterId,
    title: table.title,
    ...(table.presetId ? { presetId: table.presetId } : {}),
    rowCount: table.rows.length,
    columnCount: table.columns.length,
    greenCount,
    needsReviewCount,
    notFoundCount,
    flaggedCount,
    reviewedCount,
    updatedAt: table.updatedAt,
    ...(table.lastRunAt ? { lastRunAt: table.lastRunAt } : {}),
  };
}
