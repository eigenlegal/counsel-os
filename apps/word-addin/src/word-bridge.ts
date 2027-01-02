import type { WordScope } from '@counsel-os/contracts';
import type { WordRangeLike, WordRequestContext } from './office-types';

/** Word's Office.js `range.search()` API rejects query strings longer than 255 characters. */
export const WORD_SEARCH_MAX_CHARS = 240;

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
}

export interface WordMutationResult {
  applied: boolean;
  trackedChangesEnabled: boolean;
  commentInserted: boolean;
  message: string;
}

export interface WordBatchReplacementItem {
  id: string;
  find: string;
  replace: string;
  approved: boolean;
}

export interface WordBatchMutationReport {
  appliedCount: number;
  skippedCount: number;
  trackedChangesEnabled: boolean;
  items: Array<{
    id: string;
    find: string;
    replace: string;
    applied: boolean;
    occurrencesReplaced: number;
    reason?: string;
  }>;
}

export interface WordHostBridge {
  isWordHost(): boolean;
  getDocumentSnapshot(scope: WordScope): Promise<WordDocumentSnapshot>;
  locateText(quote: string): Promise<{ found: boolean; message: string }>;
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
  if (cleaned.length <= WORD_SEARCH_MAX_CHARS) return cleaned;
  // Prefer first sentence/line within the search ceiling
  const firstLine = cleaned.split('\n')[0]?.trim() ?? cleaned;
  if (firstLine.length >= 24 && firstLine.length <= WORD_SEARCH_MAX_CHARS) return firstLine;
  return cleaned.slice(0, WORD_SEARCH_MAX_CHARS).trim();
}

async function findAnchorRange(
  context: WordRequestContext,
  quote: string,
): Promise<WordRangeLike | null> {
  const trimmed = quote.trim();
  if (!trimmed) return null;

  // Check if current selection directly matches the target quote
  const selection = context.document.getSelection();
  selection.load('text');
  await context.sync();
  if (selection.text && selection.text.trim() === trimmed) {
    return selection;
  }

  const query = buildWordSearchQuery(trimmed);
  const results = context.document.body.search(query, {
    matchCase: false,
    matchWholeWord: false,
  });
  results.load('items/text');
  await context.sync();
  return results.items[0] ?? null;
}

/**
 * Live Office.js Word bridge running inside Microsoft Word's WKWebView / WebView2.
 * Never mutates the document unless an explicit lawyer action invokes a write method.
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

    async locateText(quote: string): Promise<{ found: boolean; message: string }> {
      if (!hasWord()) {
        return { found: false, message: 'Word host is not active.' };
      }
      return window.Word!.run(async context => {
        const range = await findAnchorRange(context, quote);
        if (!range) {
          return { found: false, message: 'Could not locate that exact passage in the open document.' };
        }
        range.select();
        await context.sync();
        return { found: true, message: 'Selected passage in Word.' };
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
        const range = await findAnchorRange(context, edit.targetQuote);
        if (!range) {
          return {
            applied: false,
            trackedChangesEnabled: false,
            commentInserted: false,
            message: 'Target clause could not be matched in the open Word document. Select the clause directly and try again.',
          };
        }

        let trackedEnabled = false;
        if (trackChanges && window.Word?.ChangeTrackingMode?.trackAll) {
          context.document.changeTrackingMode = window.Word.ChangeTrackingMode.trackAll;
          trackedEnabled = true;
        }

        let updatedRange: WordRangeLike;
        if (edit.useOoxml) {
          const ooxml = buildTrackedChangeOoxml({
            deletedText: edit.targetQuote,
            insertedText: edit.replacementText,
            author: edit.author,
          });
          updatedRange = range.insertOoxml(ooxml, window.Word!.InsertLocation.replace);
        } else {
          updatedRange = range.insertText(edit.replacementText, window.Word!.InsertLocation.replace);
        }

        let commentInserted = false;
        if (edit.commentText?.trim() && typeof updatedRange.insertComment === 'function') {
          updatedRange.insertComment(edit.commentText.trim());
          commentInserted = true;
        }

        await context.sync();
        return {
          applied: true,
          trackedChangesEnabled: trackedEnabled,
          commentInserted,
          message: commentInserted
            ? 'Applied tracked redline and anchored Word comment.'
            : 'Applied tracked redline in Word.',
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
      const cleanComment = commentText.trim();
      if (!cleanComment) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Comment text is empty.',
        };
      }
      return window.Word!.run(async context => {
        const range = (await findAnchorRange(context, anchorQuote)) ?? context.document.getSelection();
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
          trackedChangesEnabled: false,
          items: items.map(i => ({
            id: i.id,
            find: i.find,
            replace: i.replace,
            applied: false,
            occurrencesReplaced: 0,
            reason: 'Word host is not active.',
          })),
        };
      }
      const trackChanges = opts?.trackChanges !== false;
      return window.Word!.run(async context => {
        let trackedEnabled = false;
        if (trackChanges && window.Word?.ChangeTrackingMode?.trackAll) {
          context.document.changeTrackingMode = window.Word.ChangeTrackingMode.trackAll;
          trackedEnabled = true;
        }

        const results: WordBatchMutationReport['items'] = [];
        let appliedCount = 0;
        let skippedCount = 0;

        for (const item of items) {
          if (!item.approved || !item.find.trim() || !item.replace.trim()) {
            skippedCount += 1;
            results.push({
              id: item.id,
              find: item.find,
              replace: item.replace,
              applied: false,
              occurrencesReplaced: 0,
              reason: !item.approved ? 'Not approved by lawyer' : 'Empty find or replacement value',
            });
            continue;
          }

          const matches = context.document.body.search(buildWordSearchQuery(item.find), {
            matchCase: false,
            matchWholeWord: false,
          });
          matches.load('items/text');
          await context.sync();

          if (matches.items.length === 0) {
            skippedCount += 1;
            results.push({
              id: item.id,
              find: item.find,
              replace: item.replace,
              applied: false,
              occurrencesReplaced: 0,
              reason: 'Not found in active Word document',
            });
            continue;
          }

          for (const range of matches.items) {
            range.insertText(item.replace, window.Word!.InsertLocation.replace);
          }
          await context.sync();

          appliedCount += 1;
          results.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: true,
            occurrencesReplaced: matches.items.length,
          });
        }

        return {
          appliedCount,
          skippedCount,
          trackedChangesEnabled: trackedEnabled,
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

  const replaceInParagraphs = (needle: string, replacement: string, replaceAll: boolean): number => {
    let count = 0;
    for (let i = 0; i < state.paragraphs.length; i++) {
      const p = state.paragraphs[i]!;
      if (!p.includes(needle)) continue;
      if (replaceAll) {
        const parts = p.split(needle);
        count += parts.length - 1;
        state.paragraphs[i] = parts.join(replacement);
      } else {
        state.paragraphs[i] = p.replace(needle, replacement);
        count += 1;
        break;
      }
    }
    if (state.selectionText.includes(needle)) {
      state.selectionText = replaceAll
        ? state.selectionText.split(needle).join(replacement)
        : state.selectionText.replace(needle, replacement);
    }
    return count;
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

    async locateText(quote: string): Promise<{ found: boolean; message: string }> {
      const clean = quote.trim();
      const found = Boolean(clean) && state.paragraphs.some(p => p.includes(clean));
      if (found) state.lastSelectedText = clean;
      return found
        ? { found: true, message: 'Located passage in document.' }
        : { found: false, message: 'Passage not found in document.' };
    },

    async applyTrackedEdit(edit: WordTrackedEditRequest): Promise<WordMutationResult> {
      const trackChanges = edit.trackChanges !== false;
      const replaced = replaceInParagraphs(edit.targetQuote, edit.replacementText, false);
      if (replaced === 0) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Target clause was not found in the active document.',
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
        message: commentInserted
          ? 'Applied tracked redline and anchored Word comment.'
          : 'Applied tracked redline.',
      };
    },

    async insertComment(anchorQuote: string, commentText: string): Promise<WordMutationResult> {
      const cleanComment = commentText.trim();
      if (!cleanComment) {
        return {
          applied: false,
          trackedChangesEnabled: false,
          commentInserted: false,
          message: 'Comment text is empty.',
        };
      }
      const anchor = anchorQuote.trim() || state.selectionText || state.paragraphs[0] || '';
      state.comments.push({ anchor, text: cleanComment });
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

      for (const item of items) {
        if (!item.approved || !item.find.trim() || !item.replace.trim()) {
          skippedCount += 1;
          reportItems.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: false,
            occurrencesReplaced: 0,
            reason: !item.approved ? 'Not approved by lawyer' : 'Empty find or replacement value',
          });
          continue;
        }
        const occurrences = replaceInParagraphs(item.find, item.replace, true);
        if (occurrences === 0) {
          skippedCount += 1;
          reportItems.push({
            id: item.id,
            find: item.find,
            replace: item.replace,
            applied: false,
            occurrencesReplaced: 0,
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
        });
      }

      return {
        appliedCount,
        skippedCount,
        trackedChangesEnabled: trackChanges && appliedCount > 0,
        items: reportItems,
      };
    },
  };
}
