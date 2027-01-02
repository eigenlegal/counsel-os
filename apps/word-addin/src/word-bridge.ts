import type { WordScope } from '@counsel-os/contracts';
import type { WordRangeLike, WordRequestContext } from './office-types';

/** Word's Office.js `range.search()` API rejects query strings longer than 255 characters. */
export const WORD_SEARCH_MAX_CHARS = 240;

const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const INVISIBLE_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

export interface WordDocumentSnapshot {
  scope: WordScope;
  text: string;
  paragraphs: string[];
  selectionText: string;
  documentName: string;
  isLiveWord: boolean;
}

export interface WordTrackedEditRequest {
  /** Exact quote from the open Word document to locate and replace. */
  targetQuote: string;
  /** Replacement clause text (only applied on explicit lawyer click). */
  replacementText: string;
  /** Optional margin comment anchored to the replaced range. */
  commentText?: string;
  /** Enable Word native Track Changes before applying (default true). */
  trackChanges?: boolean;
  /** Use OOXML tracked-change markup when inserting directly (optional). */
  useOoxml?: boolean;
  /** Author name for OOXML tracked-change markup when `useOoxml` is true. */
  author?: string;
  /** Optional 0-based occurrence index when explicitly choosing among duplicate matches. */
  occurrenceIndex?: number;
}

export interface WordMutationResult {
  applied: boolean;
  trackedChangesEnabled: boolean;
  commentInserted: boolean;
  duplicateMatches?: number;
  message: string;
}

export interface WordBatchReplacementItem {
  id: string;
  find: string;
  replace: string;
  approved: boolean;
  /** Previewed occurrence count; when supplied, apply fails closed if live Word disagrees. */
  expectedOccurrences?: number;
}

export interface WordBatchMutationReport {
  appliedCount: number;
  skippedCount: number;
  mismatchCount: number;
  trackedChangesEnabled: boolean;
  error?: string;
  items: Array<{
    id: string;
    find: string;
    replace: string;
    applied: boolean;
    occurrencesReplaced: number;
    expectedOccurrences?: number;
    mismatch?: boolean;
    reason?: string;
  }>;
}

export interface WordHostBridge {
  isWordHost(): boolean;
  getDocumentSnapshot(scope: WordScope): Promise<WordDocumentSnapshot>;
  locateText(quote: string): Promise<{ found: boolean; matchCount?: number; message: string }>;
  applyTrackedEdit(edit: WordTrackedEditRequest): Promise<WordMutationResult>;
  insertComment(anchorQuote: string, commentText: string): Promise<WordMutationResult>;
  applyBatchReplacements(
    items: readonly WordBatchReplacementItem[],
    opts?: { trackChanges?: boolean },
  ): Promise<WordBatchMutationReport>;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Normalizes invisible characters, line endings, smart punctuation, and runs of
 * whitespace so loaded Word range text can be verified strictly against the
 * full target quote before any mutation occurs.
 */
export function normalizeRangeText(raw: string): string {
  return raw
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Shared token-boundary rule (identical to `@counsel-os/engine`): word characters
 * at the start or end of `needle` cannot be immediately adjacent to another word
 * character, preventing partial-word corruption (e.g., "Ann" inside "Annex").
 */
export function hasTokenBoundaries(haystack: string, index: number, length: number): boolean {
  if (index < 0 || length <= 0 || index + length > haystack.length) return false;
  const first = haystack[index]!;
  const last = haystack[index + length - 1]!;
  if (WORD_CHAR_RE.test(first) && index > 0 && WORD_CHAR_RE.test(haystack[index - 1]!)) {
    return false;
  }
  if (
    WORD_CHAR_RE.test(last) &&
    index + length < haystack.length &&
    WORD_CHAR_RE.test(haystack[index + length]!)
  ) {
    return false;
  }
  return true;
}

export function findTokenBoundedMatches(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const indices: number[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    if (hasTokenBoundaries(haystack, idx, needle.length)) {
      indices.push(idx);
      pos = idx + needle.length;
    } else {
      pos = idx + 1;
    }
  }
  return indices;
}

function findRawOccurrenceBoundaryFlags(paragraphs: readonly string[], needle: string): boolean[] {
  if (!needle) return [];
  const flags: boolean[] = [];
  for (const para of paragraphs) {
    let pos = 0;
    while (pos <= para.length - needle.length) {
      const idx = para.indexOf(needle, pos);
      if (idx === -1) break;
      const ok = hasTokenBoundaries(para, idx, needle.length);
      flags.push(ok);
      pos = idx + needle.length;
    }
  }
  return flags;
}

function isPureSingleWord(needle: string): boolean {
  return /^[A-Za-z0-9_]+$/.test(needle);
}

/**
 * Builds a minimal, valid WordprocessingML package XML fragment containing a
 * native `<w:del>` + `<w:ins>` tracked-change pair for `range.insertOoxml(...)`.
 */
export function buildTrackedChangeOoxml(params: {
  deletedText: string;
  insertedText: string;
  author?: string;
  dateIso?: string;
}): string {
  const author = escapeXml(params.author?.trim() || 'Counsel OS');
  const date = escapeXml(params.dateIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  const delText = escapeXml(params.deletedText);
  const insText = escapeXml(params.insertedText);

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<pkg:package xmlns:pkg="http://schemas.microsoft.com/office/2006/xmlPackage">',
    '  <pkg:part pkg:name="/_rels/.rels" pkg:contentType="application/vnd.openxmlformats-package.relationships+xml">',
    '    <pkg:xmlData>',
    '      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '      </Relationships>',
    '    </pkg:xmlData>',
    '  </pkg:part>',
    '  <pkg:part pkg:name="/word/document.xml" pkg:contentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml">',
    '    <pkg:xmlData>',
    '      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '        <w:body>',
    '          <w:p>',
    delText
      ? `            <w:del w:id="1" w:author="${author}" w:date="${date}"><w:r><w:delText xml:space="preserve">${delText}</w:delText></w:r></w:del>`
      : '',
    insText
      ? `            <w:ins w:id="2" w:author="${author}" w:date="${date}"><w:r><w:t xml:space="preserve">${insText}</w:t></w:r></w:ins>`
      : '',
    '          </w:p>',
    '        </w:body>',
    '      </w:document>',
    '    </pkg:xmlData>',
    '  </pkg:part>',
    '</pkg:package>',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Splits a long search quote cleanly to stay within Office.js's 255-char `search()` ceiling.
 */
export function buildWordSearchQuery(quote: string): string {
  const cleaned = quote.replace(/\r\n?/g, '\n').trim();
  if (cleaned.length <= WORD_SEARCH_MAX_CHARS && !cleaned.includes('\n')) return cleaned;
  const firstLine = cleaned.split('\n').map(l => l.trim()).find(Boolean) ?? cleaned;
  return firstLine.slice(0, WORD_SEARCH_MAX_CHARS).trimEnd();
}

function buildHeadAndTailQueries(quote: string): { head: string; tail: string } | null {
  const cleaned = quote.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return null;
  const lines = cleaned
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const headLine = lines[0]!;
  const tailLine = lines[lines.length - 1]!;
  const head = headLine.slice(0, WORD_SEARCH_MAX_CHARS).trimEnd();
  const tail = tailLine.slice(-WORD_SEARCH_MAX_CHARS).trimStart();
  if (!head || !tail) return null;
  return { head, tail };
}

interface VerifiedAnchorResolution {
  matchedSelection: boolean;
  ranges: WordRangeLike[];
  error?: string;
}

/**
 * Resolves verified full-text ranges in Microsoft Word matching `quote`.
 * - If the lawyer's current selection matches `quote` (normalized), uses it directly.
 * - For quotes longer than 240 chars or spanning multiple paragraphs, searches both
 *   the head and tail chunks, expands `head.expandTo(tail)`, loads the full expanded
 *   range text, and accepts ONLY ranges whose normalized text matches the full quote.
 * - Returns ALL verified matches so callers can fail closed on ambiguous duplicates.
 */
async function resolveVerifiedAnchorRanges(
  context: WordRequestContext,
  quote: string,
  opts?: { checkSelection?: boolean; matchCase?: boolean },
): Promise<VerifiedAnchorResolution> {
  const cleaned = quote.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return { matchedSelection: false, ranges: [] };

  const expectedNorm = normalizeRangeText(cleaned);
  const checkSelection = opts?.checkSelection !== false;
  const matchCase = opts?.matchCase === true;
  const matchesExpected = (candidateText: string): boolean => {
    if (matchCase) {
      return candidateText === cleaned || normalizeRangeText(candidateText) === expectedNorm;
    }
    return normalizeRangeText(candidateText) === expectedNorm;
  };

  if (checkSelection) {
    const selection = context.document.getSelection();
    selection.load('text');
    await context.sync();
    if (selection.text && matchesExpected(selection.text)) {
      return { matchedSelection: true, ranges: [selection] };
    }
  }

  // Short single-line passage: direct search + strict loaded-text verification
  if (cleaned.length <= WORD_SEARCH_MAX_CHARS && !cleaned.includes('\n')) {
    const results = context.document.body.search(cleaned, {
      matchCase,
      matchWholeWord: false,
    });
    results.load('items/text');
    await context.sync();
    const verified = results.items.filter(item => matchesExpected(item.text ?? ''));
    return { matchedSelection: false, ranges: verified };
  }

  // Long or multi-paragraph passage: search head & tail chunks, then expandTo + verify full text
  const chunks = buildHeadAndTailQueries(cleaned);
  if (!chunks) return { matchedSelection: false, ranges: [] };

  const headResults = context.document.body.search(chunks.head, {
    matchCase,
    matchWholeWord: false,
  });
  const tailResults = context.document.body.search(chunks.tail, {
    matchCase,
    matchWholeWord: false,
  });
  headResults.load('items/text');
  tailResults.load('items/text');
  await context.sync();

  if (headResults.items.length === 0 || tailResults.items.length === 0) {
    return { matchedSelection: false, ranges: [] };
  }

  const MAX_ANCHOR_SEARCH_MATCHES = 20;
  if (
    headResults.items.length > MAX_ANCHOR_SEARCH_MATCHES ||
    tailResults.items.length > MAX_ANCHOR_SEARCH_MATCHES
  ) {
    return {
      matchedSelection: false,
      ranges: [],
      error: `Too many candidate matches found (${headResults.items.length} start / ${tailResults.items.length} end) to verify uniqueness safely. Select the exact clause directly in Word and try again.`,
    };
  }

  const maxHeads = headResults.items.length;
  const maxTails = tailResults.items.length;
  if (typeof headResults.items[0]!.expandTo !== 'function') {
    return {
      matchedSelection: false,
      ranges: [],
      error:
        'This Word host does not support range.expandTo for passages longer than 240 characters. Select the exact clause directly in Word and try again.',
    };
  }

  const sameChunk = chunks.head === chunks.tail;
  const candidates: Array<{ headIdx: number; range: WordRangeLike }> = [];
  for (let hIdx = 0; hIdx < maxHeads; hIdx++) {
    const head = headResults.items[hIdx]!;
    for (let tIdx = sameChunk ? hIdx : 0; tIdx < maxTails; tIdx++) {
      const tail = tailResults.items[tIdx]!;
      const expanded = head.expandTo!(tail);
      expanded.load('text');
      candidates.push({ headIdx: hIdx, range: expanded });
    }
  }
  await context.sync();

  const verified: WordRangeLike[] = [];
  const usedHeads = new Set<number>();
  for (const cand of candidates) {
    if (usedHeads.has(cand.headIdx)) continue;
    if (matchesExpected(cand.range.text ?? '')) {
      usedHeads.add(cand.headIdx);
      verified.push(cand.range);
    }
  }

  return { matchedSelection: false, ranges: verified };
}

function checkWordApiRequirement(minVersion: string, featureLabel: string): string | null {
  const reqs = window.Office?.context?.requirements;
  if (reqs && typeof reqs.isSetSupported === 'function' && !reqs.isSetSupported('WordApi', minVersion)) {
    return `This version of Microsoft Word does not support WordApi ${minVersion} (required for ${featureLabel}). No changes were made.`;
  }
  return null;
}

async function enableTrackChangesOrFail(
  context: WordRequestContext,
): Promise<{ enabled: true } | { enabled: false; reason: string }> {
  const reqErr = checkWordApiRequirement('1.5', 'Track Changes');
  if (reqErr) return { enabled: false, reason: reqErr };

  const trackAll = window.Word?.ChangeTrackingMode?.trackAll;
  if (!trackAll) {
    return {
      enabled: false,
      reason:
        'Word Track Changes API (Word.ChangeTrackingMode.trackAll / WordApi 1.5) is unavailable in this host. Refusing to apply an untracked edit.',
    };
  }

  try {
    context.document.changeTrackingMode = trackAll;
    await context.sync();
    return { enabled: true };
  } catch (err) {
    return {
      enabled: false,
      reason: `Could not enable Word Track Changes (${err instanceof Error ? err.message : String(err)}). No changes were made.`,
    };
  }
}

/**
 * Live Office.js Word bridge running inside Microsoft Word's WKWebView / WebView2.
 * Never mutates the document unless an explicit lawyer action invokes a write method,
 * verifies full ranges before writing, refuses ambiguous duplicates, and fails closed
 * if requested Track Changes cannot be enabled.
 */
export function createOfficeWordBridge(): WordHostBridge {
  const hasWord = () => typeof window !== 'undefined' && typeof window.Word?.run === 'function';

  return {
    isWordHost: hasWord,

    async getDocumentSnapshot(scope: WordScope): Promise<WordDocumentSnapshot> {
      if (!hasWord()) {
        throw new Error('Microsoft Word host API (Office.js) is not active in this browser window.');
      }
      return window.Word!.run(async context => {
        const selection = context.document.getSelection();
        selection.load('text');
        const paragraphs = context.document.body.paragraphs;
        paragraphs.load('items/text');
        context.document.properties?.load('title');
        await context.sync();

        const paraTexts = paragraphs.items.map(p => p.text);
        const selText = selection.text ?? '';
        const fullText = paraTexts.join('\n\n');
        const chosenText = scope === 'selection' && selText.trim() ? selText : fullText;
        const docTitle = context.document.properties?.title?.trim() || 'Active Word Document.docx';

        return {
          scope: scope === 'selection' && selText.trim() ? 'selection' : 'document',
          text: chosenText,
          paragraphs: paraTexts,
          selectionText: selText,
          documentName: docTitle,
          isLiveWord: true,
        };
      });
    },

    async locateText(quote: string): Promise<{ found: boolean; matchCount?: number; message: string }> {
      if (!hasWord()) {
        return { found: false, message: 'Word host is not active.' };
      }
      return window.Word!.run(async context => {
        const resolved = await resolveVerifiedAnchorRanges(context, quote, { checkSelection: false });
        if (resolved.error) {
          return { found: false, message: resolved.error };
        }
        if (resolved.ranges.length === 0) {
          return { found: false, matchCount: 0, message: 'Could not locate that exact passage in the open document.' };
        }
        resolved.ranges[0]!.select();
        await context.sync();
        if (resolved.ranges.length > 1) {
          return {
            found: true,
            matchCount: resolved.ranges.length,
            message: `Selected 1 of ${resolved.ranges.length} matching passages in Word. Select the exact occurrence you want before applying edits.`,
          };
        }
        return { found: true, matchCount: 1, message: 'Selected passage in Word.' };
      });
    },

    async applyTrackedEdit(edit: WordTrackedEditRequest): Promise<WordMutationResult> {
      if (!hasWord()) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Word host is not active.',
        };
      }
      const trackChanges = edit.trackChanges !== false;
      return window.Word!.run(async context => {
        const resolved = await resolveVerifiedAnchorRanges(context, edit.targetQuote, {
          checkSelection: true,
        });
        if (resolved.error) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message: resolved.error,
          };
        }
        if (resolved.ranges.length === 0) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message:
              'Target clause could not be matched verbatim in the open Word document. Select the clause directly and try again.',
          };
        }

        let targetRange: WordRangeLike;
        if (resolved.matchedSelection || resolved.ranges.length === 1) {
          targetRange = resolved.ranges[0]!;
        } else if (
          edit.occurrenceIndex !== undefined &&
          Number.isInteger(edit.occurrenceIndex) &&
          edit.occurrenceIndex >= 0 &&
          edit.occurrenceIndex < resolved.ranges.length
        ) {
          targetRange = resolved.ranges[edit.occurrenceIndex]!;
        } else {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            duplicateMatches: resolved.ranges.length,
            message: `Target clause appears ${resolved.ranges.length} times in the document. Select the specific clause you want to edit in Word and try again.`,
          };
        }

        // Fail closed before mutating if Track Changes was requested but cannot be enabled
        let trackedEnabled = false;
        if (trackChanges) {
          const trackResult = await enableTrackChangesOrFail(context);
          if (!trackResult.enabled) {
            return {
              applied: false,
              trackedChangesEnabled: false,
              commentInserted: false,
              message: trackResult.reason,
            };
          }
          trackedEnabled = true;
        }

        // Final text verification immediately prior to write
        if (normalizeRangeText(targetRange.text ?? '') !== normalizeRangeText(edit.targetQuote)) {
          return {
            applied: false,
            trackedChangesEnabled: trackedEnabled,
            commentInserted: false,
            message: 'Loaded Word range text did not match the full target quote. No edits were made.',
          };
        }

        let updatedRange: WordRangeLike;
        if (edit.useOoxml) {
          const ooxml = buildTrackedChangeOoxml({
            deletedText: edit.targetQuote,
            insertedText: edit.replacementText,
            author: edit.author,
          });
          updatedRange = targetRange.insertOoxml(ooxml, window.Word!.InsertLocation.replace);
        } else {
          updatedRange = targetRange.insertText(edit.replacementText, window.Word!.InsertLocation.replace);
        }

        let commentInserted = false;
        if (edit.commentText?.trim() && typeof updatedRange.insertComment === 'function') {
          const commentReqErr = checkWordApiRequirement('1.4', 'margin comments');
          if (!commentReqErr) {
            updatedRange.insertComment(edit.commentText.trim());
            commentInserted = true;
          }
        }

        await context.sync();
        const message = trackedEnabled
          ? commentInserted
            ? 'Applied tracked redline and anchored Word comment.'
            : 'Applied tracked redline in Word.'
          : commentInserted
            ? 'Applied edit and anchored Word comment (Track Changes off).'
            : 'Applied edit in Word (Track Changes off).';

        return {
          applied: true,
          trackedChangesEnabled: trackedEnabled,
          commentInserted,
          message,
        };
      });
    },

    async insertComment(anchorQuote: string, commentText: string): Promise<WordMutationResult> {
      if (!hasWord()) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Word host is not active.',
        };
      }
      const cleanAnchor = anchorQuote.trim();
      if (!cleanAnchor) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'No verbatim document anchor was provided for this comment. Select the passage in Word directly.',
        };
      }
      const cleanComment = commentText.trim();
      if (!cleanComment) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Comment text is empty.',
        };
      }
      const reqErr = checkWordApiRequirement('1.4', 'margin comments');
      if (reqErr) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: reqErr,
        };
      }

      return window.Word!.run(async context => {
        const resolved = await resolveVerifiedAnchorRanges(context, cleanAnchor, {
          checkSelection: true,
        });
        if (resolved.error) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message: resolved.error,
          };
        }
        if (resolved.ranges.length === 0) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message:
              'Could not locate the anchor passage verbatim in the open Word document. No comment was inserted.',
          };
        }
        if (!resolved.matchedSelection && resolved.ranges.length > 1) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            duplicateMatches: resolved.ranges.length,
            message: `Anchor passage appears ${resolved.ranges.length} times in the document. Select the specific occurrence in Word and try again.`,
          };
        }

        const range = resolved.ranges[0]!;
        if (typeof range.insertComment !== 'function') {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message: 'This version of Word does not support Office.js range.insertComment.',
          };
        }
        range.insertComment(cleanComment);
        await context.sync();
        return {
          applied: true,
          trackedChangesEnabled: false,
          commentInserted: true,
          message: 'Inserted anchored Word margin comment.',
        };
      });
    },

    async applyBatchReplacements(
      items: readonly WordBatchReplacementItem[],
      opts?: { trackChanges?: boolean },
    ): Promise<WordBatchMutationReport> {
      if (!hasWord()) {
        return {
          appliedCount: 0,
          skippedCount: items.length,
          mismatchCount: 0,
          trackedChangesEnabled: false,
          error: 'Word host is not active.',
          items: items.map(i => ({
            id: i.id,
            find: i.find,
            replace: i.replace,
            applied: false,
            occurrencesReplaced: 0,
            ...(i.expectedOccurrences !== undefined ? { expectedOccurrences: i.expectedOccurrences } : {}),
            reason: 'Word host is not active.',
          })),
        };
      }
      const trackChanges = opts?.trackChanges !== false;
      return window.Word!.run(async context => {
        let trackedEnabled = false;
        const hasApprovedWork = items.some(i => i.approved && i.find.trim() && i.replace.trim());
        if (trackChanges && hasApprovedWork) {
          const trackResult = await enableTrackChangesOrFail(context);
          if (!trackResult.enabled) {
            return {
              appliedCount: 0,
              skippedCount: items.length,
              mismatchCount: 0,
              trackedChangesEnabled: false,
              error: trackResult.reason,
              items: items.map(i => ({
                id: i.id,
                find: i.find,
                replace: i.replace,
                applied: false,
                occurrencesReplaced: 0,
                ...(i.expectedOccurrences !== undefined ? { expectedOccurrences: i.expectedOccurrences } : {}),
                reason: trackResult.reason,
              })),
            };
          }
          trackedEnabled = true;
        }

        const results: WordBatchMutationReport['items'] = [];
        let appliedCount = 0;
        let skippedCount = 0;
        let mismatchCount = 0;

        for (const item of items) {
          if (!item.approved || !item.find.trim() || !item.replace.trim()) {
            skippedCount += 1;
            results.push({
              id: item.id,
              find: item.find,
              replace: item.replace,
              applied: false,
              occurrencesReplaced: 0,
              ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
              reason: !item.approved ? 'Not approved by lawyer' : 'Empty find or replacement value',
            });
            continue;
          }

          const needle = item.find;
          let targetRanges: WordRangeLike[] = [];

          // Long or multi-paragraph target: resolve full range via head+tail expandTo + exact text verification
          if (needle.length > WORD_SEARCH_MAX_CHARS || needle.includes('\n')) {
            const resolved = await resolveVerifiedAnchorRanges(context, needle, {
              checkSelection: false,
              matchCase: true,
            });
            if (resolved.error) {
              skippedCount += 1;
              results.push({
                id: item.id,
                find: item.find,
                replace: item.replace,
                applied: false,
                occurrencesReplaced: 0,
                ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
                reason: resolved.error,
              });
              continue;
            }
            targetRanges = resolved.ranges;
          } else {
            // Read live paragraphs before each item to enforce exact case-sensitive token boundaries
            const paragraphs = context.document.body.paragraphs;
            paragraphs.load('items/text');
            const matches = context.document.body.search(needle, {
              matchCase: true,
              matchWholeWord: isPureSingleWord(needle),
            });
            matches.load('items/text');
            await context.sync();

            const paraTexts = paragraphs.items.map(p => p.text ?? '');
            const rawFlags = findRawOccurrenceBoundaryFlags(paraTexts, needle);
            const boundaryCount = rawFlags.filter(Boolean).length;
            const exactRanges = matches.items.filter(r => r.text === needle);

            if (exactRanges.length === boundaryCount) {
              targetRanges = exactRanges;
            } else if (exactRanges.length === rawFlags.length) {
              targetRanges = exactRanges.filter((_, idx) => rawFlags[idx] === true);
            } else {
              skippedCount += 1;
              mismatchCount += 1;
              results.push({
                id: item.id,
                find: item.find,
                replace: item.replace,
                applied: false,
                occurrencesReplaced: 0,
                ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
                mismatch: true,
                reason: `Word returned ${exactRanges.length} match(es) vs ${boundaryCount} token-bounded occurrence(s); skipped to prevent partial-word edits.`,
              });
              continue;
            }
          }

          if (
            item.expectedOccurrences !== undefined &&
            targetRanges.length !== item.expectedOccurrences
          ) {
            skippedCount += 1;
            mismatchCount += 1;
            results.push({
              id: item.id,
              find: item.find,
              replace: item.replace,
              applied: false,
              occurrencesReplaced: 0,
              expectedOccurrences: item.expectedOccurrences,
              mismatch: true,
              reason: `Preview expected ${item.expectedOccurrences} occurrence(s), but found ${targetRanges.length} in Word. Re-scan before applying.`,
            });
            continue;
          }

          if (targetRanges.length === 0) {
            skippedCount += 1;
            results.push({
              id: item.id,
              find: item.find,
              replace: item.replace,
              applied: false,
              occurrencesReplaced: 0,
              ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
              reason: 'Not found in active Word document',
            });
            continue;
          }

          for (let rIdx = targetRanges.length - 1; rIdx >= 0; rIdx--) {
            targetRanges[rIdx]!.insertText(item.replace, window.Word!.InsertLocation.replace);
          }
          await context.sync();

          appliedCount += 1;
          results.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: true,
            occurrencesReplaced: targetRanges.length,
            ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
          });
        }

        return {
          appliedCount,
          skippedCount,
          mismatchCount,
          trackedChangesEnabled: trackedEnabled && appliedCount > 0,
          items: results,
        };
      });
    },
  };
}

// ── Mock / Preview Word Bridge (Tests & Standalone Loopback Preview) ────────

export interface MockWordRevision {
  deleted: string;
  inserted: string;
  tracked: boolean;
  ooxml?: string;
}

export interface MockWordComment {
  anchor: string;
  text: string;
}

export interface MockWordBridge extends WordHostBridge {
  readonly state: {
    documentName: string;
    paragraphs: string[];
    selectionText: string;
    changeTrackingMode: 'off' | 'trackAll';
    revisions: MockWordRevision[];
    comments: MockWordComment[];
    lastSelectedText: string | null;
  };
  getText(): string;
  setSelection(text: string): void;
}

export function createMockWordBridge(opts?: {
  documentName?: string;
  paragraphs?: string[];
  selectionText?: string;
}): MockWordBridge {
  const state: MockWordBridge['state'] = {
    documentName: opts?.documentName ?? 'Synthetic-MSA-Draft.docx',
    paragraphs: opts?.paragraphs
      ? [...opts.paragraphs]
      : [
          'MASTER SERVICES AGREEMENT',
          'This Master Services Agreement (the "Agreement") is entered into as of [EFFECTIVE DATE] between Acme Holdings Inc. ("Customer") and Northwind Cloud LLC ("Vendor").',
          '1. Payment Terms. Customer shall pay all undisputed invoices within [PAYMENT TERMS] of receipt. Contact billing at legal-billing@northwind.example or (415) 555-0199.',
          '2. Limitation of Liability. Neither party shall be liable for indirect damages. Vendor aggregate liability under Section 9.9 shall not exceed fees paid in the prior three (3) months.',
          '3. Governing Law. This Agreement is governed by the laws of [GOVERNING LAW]. See Exhibit B for service levels.',
        ],
    selectionText:
      opts?.selectionText ??
      '2. Limitation of Liability. Neither party shall be liable for indirect damages. Vendor aggregate liability under Section 9.9 shall not exceed fees paid in the prior three (3) months.',
    changeTrackingMode: 'off',
    revisions: [],
    comments: [],
    lastSelectedText: null,
  };

  const countExactInParagraphs = (needle: string): number => {
    let total = 0;
    for (const p of state.paragraphs) {
      let pos = 0;
      while (pos <= p.length - needle.length) {
        const idx = p.indexOf(needle, pos);
        if (idx === -1) break;
        total += 1;
        pos = idx + needle.length;
      }
    }
    return total;
  };

  const countTokenBoundedInParagraphs = (needle: string): number => {
    let total = 0;
    for (const p of state.paragraphs) {
      total += findTokenBoundedMatches(p, needle).length;
    }
    return total;
  };

  const replaceTokenBoundedInParagraphs = (needle: string, replacement: string): number => {
    let count = 0;
    for (let i = 0; i < state.paragraphs.length; i++) {
      const p = state.paragraphs[i]!;
      const matches = findTokenBoundedMatches(p, needle);
      if (matches.length === 0) continue;
      let out = '';
      let cursor = 0;
      for (const idx of matches) {
        out += p.slice(cursor, idx) + replacement;
        cursor = idx + needle.length;
      }
      out += p.slice(cursor);
      state.paragraphs[i] = out;
      count += matches.length;
    }
    const selMatches = findTokenBoundedMatches(state.selectionText, needle);
    if (selMatches.length > 0) {
      let out = '';
      let cursor = 0;
      for (const idx of selMatches) {
        out += state.selectionText.slice(cursor, idx) + replacement;
        cursor = idx + needle.length;
      }
      out += state.selectionText.slice(cursor);
      state.selectionText = out;
    }
    return count;
  };

  const replaceOneInParagraphs = (needle: string, replacement: string, occurrenceIndex = 0): boolean => {
    let seen = 0;
    for (let i = 0; i < state.paragraphs.length; i++) {
      const p = state.paragraphs[i]!;
      let pos = 0;
      while (pos <= p.length - needle.length) {
        const idx = p.indexOf(needle, pos);
        if (idx === -1) break;
        if (seen === occurrenceIndex) {
          state.paragraphs[i] = p.slice(0, idx) + replacement + p.slice(idx + needle.length);
          if (state.selectionText === needle) {
            state.selectionText = replacement;
          }
          return true;
        }
        seen += 1;
        pos = idx + needle.length;
      }
    }
    return false;
  };

  return {
    state,
    isWordHost: () => false,
    getText: () => state.paragraphs.join('\n\n'),
    setSelection(text: string) {
      state.selectionText = text;
    },

    async getDocumentSnapshot(scope: WordScope): Promise<WordDocumentSnapshot> {
      const fullText = state.paragraphs.join('\n\n');
      const useSelection = scope === 'selection' && state.selectionText.trim().length > 0;
      return {
        scope: useSelection ? 'selection' : 'document',
        text: useSelection ? state.selectionText : fullText,
        paragraphs: [...state.paragraphs],
        selectionText: state.selectionText,
        documentName: state.documentName,
        isLiveWord: false,
      };
    },

    async locateText(quote: string): Promise<{ found: boolean; matchCount?: number; message: string }> {
      const clean = quote.trim();
      const count = clean ? countExactInParagraphs(clean) : 0;
      if (count > 0) state.lastSelectedText = clean;
      if (count > 1) {
        return {
          found: true,
          matchCount: count,
          message: `Located 1 of ${count} matching passages in document. Select the exact occurrence before editing.`,
        };
      }
      return count === 1
        ? { found: true, matchCount: 1, message: 'Located passage in document.' }
        : { found: false, matchCount: 0, message: 'Passage not found in document.' };
    },

    async applyTrackedEdit(edit: WordTrackedEditRequest): Promise<WordMutationResult> {
      const trackChanges = edit.trackChanges !== false;
      const matchesSelection =
        Boolean(state.selectionText) &&
        normalizeRangeText(state.selectionText) === normalizeRangeText(edit.targetQuote);
      const count = countExactInParagraphs(edit.targetQuote);
      if (count === 0) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Target clause was not found verbatim in the active document.',
        };
      }
      if (!matchesSelection && count > 1 && edit.occurrenceIndex === undefined) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          duplicateMatches: count,
          message: `Target clause appears ${count} times in the document. Select the specific clause you want to edit and try again.`,
        };
      }
      const replaced = replaceOneInParagraphs(edit.targetQuote, edit.replacementText, edit.occurrenceIndex ?? 0);
      if (!replaced) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Target clause occurrence index out of range.',
        };
      }
      if (trackChanges) state.changeTrackingMode = 'trackAll';
      const ooxml = edit.useOoxml
        ? buildTrackedChangeOoxml({
            deletedText: edit.targetQuote,
            insertedText: edit.replacementText,
            author: edit.author,
          })
        : undefined;
      state.revisions.push({
        deleted: edit.targetQuote,
        inserted: edit.replacementText,
        tracked: trackChanges,
        ...(ooxml ? { ooxml } : {}),
      });
      let commentInserted = false;
      if (edit.commentText?.trim()) {
        state.comments.push({ anchor: edit.replacementText, text: edit.commentText.trim() });
        commentInserted = true;
      }
      return {
        applied: true,
        trackedChangesEnabled: trackChanges,
        commentInserted,
        message: trackChanges
          ? commentInserted
            ? 'Applied tracked redline and anchored Word comment.'
            : 'Applied tracked redline.'
          : commentInserted
            ? 'Applied edit and anchored Word comment (Track Changes off).'
            : 'Applied edit (Track Changes off).',
      };
    },

    async insertComment(anchorQuote: string, commentText: string): Promise<WordMutationResult> {
      const cleanAnchor = anchorQuote.trim();
      if (!cleanAnchor) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'No verbatim document anchor was provided for this comment.',
        };
      }
      const cleanComment = commentText.trim();
      if (!cleanComment) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Comment text is empty.',
        };
      }
      const matchesSelection =
        Boolean(state.selectionText) &&
        normalizeRangeText(state.selectionText) === normalizeRangeText(cleanAnchor);
      const count = countExactInParagraphs(cleanAnchor);
      if (count === 0) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Could not locate the anchor passage verbatim in the document. No comment was inserted.',
        };
      }
      if (!matchesSelection && count > 1) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          duplicateMatches: count,
          message: `Anchor passage appears ${count} times in the document. Select the specific occurrence and try again.`,
        };
      }
      state.comments.push({ anchor: cleanAnchor, text: cleanComment });
      return {
        applied: true,
        trackedChangesEnabled: false,
        commentInserted: true,
        message: 'Inserted anchored Word comment.',
      };
    },

    async applyBatchReplacements(
      items: readonly WordBatchReplacementItem[],
      opts?: { trackChanges?: boolean },
    ): Promise<WordBatchMutationReport> {
      const trackChanges = opts?.trackChanges !== false;
      if (trackChanges && items.some(i => i.approved)) {
        state.changeTrackingMode = 'trackAll';
      }
      const reportItems: WordBatchMutationReport['items'] = [];
      let appliedCount = 0;
      let skippedCount = 0;
      let mismatchCount = 0;

      for (const item of items) {
        if (!item.approved || !item.find.trim() || !item.replace.trim()) {
          skippedCount += 1;
          reportItems.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: false,
            occurrencesReplaced: 0,
            ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
            reason: !item.approved ? 'Not approved by lawyer' : 'Empty find or replacement value',
          });
          continue;
        }
        const liveCount = countTokenBoundedInParagraphs(item.find);
        if (item.expectedOccurrences !== undefined && liveCount !== item.expectedOccurrences) {
          skippedCount += 1;
          mismatchCount += 1;
          reportItems.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: false,
            occurrencesReplaced: 0,
            expectedOccurrences: item.expectedOccurrences,
            mismatch: true,
            reason: `Preview expected ${item.expectedOccurrences} occurrence(s), but found ${liveCount}. Re-scan before applying.`,
          });
          continue;
        }
        const occurrences = replaceTokenBoundedInParagraphs(item.find, item.replace);
        if (occurrences === 0) {
          skippedCount += 1;
          reportItems.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: false,
            occurrencesReplaced: 0,
            ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
            reason: 'Not found in document',
          });
          continue;
        }
        state.revisions.push({
          deleted: item.find,
          inserted: item.replace,
          tracked: trackChanges,
        });
        appliedCount += 1;
        reportItems.push({
          id: item.id,
          find: item.find,
          replace: item.replace,
          applied: true,
          occurrencesReplaced: occurrences,
          ...(item.expectedOccurrences !== undefined ? { expectedOccurrences: item.expectedOccurrences } : {}),
        });
      }

      return {
        appliedCount,
        skippedCount,
        mismatchCount,
        trackedChangesEnabled: trackChanges && appliedCount > 0,
        items: reportItems,
      };
    },
  };
}
