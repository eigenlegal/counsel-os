import { afterEach, describe, expect, test } from 'bun:test';
import type { WordRangeCollectionLike, WordRangeLike, WordRequestContext } from './office-types';
import { createOfficeWordBridge } from './word-bridge';

interface FakeHostOptions {
  paragraphs: string[];
  selectionRange?: { start: number; end: number };
  disableChangeTrackingMode?: boolean;
  wordApiVersion?: string;
  throwOnTrackChanges?: boolean;
  disableExpandTo?: boolean;
  ignoreMatchWholeWord?: boolean;
}

interface FakeWordMutationLog {
  kind: 'insertText' | 'insertOoxml';
  oldText: string;
  newText: string;
  tracked: boolean;
}

interface FakeWordCommentLog {
  anchorText: string;
  commentText: string;
}

/**
 * Faithful simulated Office.js `window.Word` + `window.Office` host for testing
 * the REAL `createOfficeWordBridge()`. Enforces Word's 255-char `body.search()`
 * ceiling, deferred `.load('text')` + `context.sync()`, `range.expandTo()`,
 * `ChangeTrackingMode`, and `Office.context.requirements.isSetSupported()`.
 */
function installFakeWordHost(opts: FakeHostOptions) {
  let docText = opts.paragraphs.join('\n');
  let selStart = opts.selectionRange?.start ?? 0;
  let selEnd = opts.selectionRange?.end ?? 0;
  let trackingMode = 'Off';
  const mutations: FakeWordMutationLog[] = [];
  const comments: FakeWordCommentLog[] = [];

  interface LiveRange {
    start: number;
    end: number;
    pendingLoadText: boolean;
    wrapper: WordRangeLike;
  }

  const liveRanges: LiveRange[] = [];

  const adjustOffsetsAfterReplace = (start: number, end: number, replacementLen: number) => {
    const delta = replacementLen - (end - start);
    for (const lr of liveRanges) {
      if (lr.start >= end) {
        lr.start += delta;
        lr.end += delta;
      } else if (lr.start >= start && lr.end <= end) {
        lr.start = start;
        lr.end = start + replacementLen;
      }
    }
    if (selStart >= end) {
      selStart += delta;
      selEnd += delta;
    }
  };

  const makeRange = (start: number, end: number): WordRangeLike => {
    const lr: LiveRange = {
      start,
      end,
      pendingLoadText: false,
      wrapper: null as unknown as WordRangeLike,
    };

    const wrapper: WordRangeLike = {
      text: '',
      load(props) {
        const list = Array.isArray(props) ? props : [props];
        if (list.some(p => p.includes('text'))) lr.pendingLoadText = true;
        return wrapper;
      },
      select() {
        selStart = lr.start;
        selEnd = lr.end;
      },
      ...(opts.disableExpandTo
        ? {}
        : {
            expandTo(target: WordRangeLike) {
              const other = liveRanges.find(r => r.wrapper === target);
              if (!other) throw new Error('Target range not tracked in fake Word host');
              return makeRange(Math.min(lr.start, other.start), Math.max(lr.end, other.end));
            },
          }),
      insertText(text: string, _loc: string) {
        const oldText = docText.slice(lr.start, lr.end);
        docText = docText.slice(0, lr.start) + text + docText.slice(lr.end);
        mutations.push({
          kind: 'insertText',
          oldText,
          newText: text,
          tracked: trackingMode === 'TrackAll',
        });
        const newStart = lr.start;
        const newEnd = lr.start + text.length;
        adjustOffsetsAfterReplace(lr.start, lr.end, text.length);
        lr.start = newStart;
        lr.end = newEnd;
        wrapper.text = text;
        return makeRange(newStart, newEnd);
      },
      insertOoxml(ooxml: string, _loc: string) {
        const oldText = docText.slice(lr.start, lr.end);
        mutations.push({
          kind: 'insertOoxml',
          oldText,
          newText: ooxml,
          tracked: trackingMode === 'TrackAll',
        });
        return makeRange(lr.start, lr.end);
      },
      insertComment(text: string) {
        comments.push({
          anchorText: docText.slice(lr.start, lr.end),
          commentText: text,
        });
      },
      search() {
        return { items: [], load() { return this; } };
      },
    };
    lr.wrapper = wrapper;
    liveRanges.push(lr);
    return wrapper;
  };

  const searchInText = (
    query: string,
    searchOptions?: { matchCase?: boolean; matchWholeWord?: boolean },
  ): WordRangeCollectionLike => {
    if (query.length > 255) {
      throw new Error(`SearchStringInvalidOrTooLong: query length ${query.length} exceeds 255`);
    }
    const matchCase = searchOptions?.matchCase === true;
    const matchWholeWord = !opts.ignoreMatchWholeWord && searchOptions?.matchWholeWord === true;
    const hay = matchCase ? docText : docText.toLowerCase();
    const needle = matchCase ? query : query.toLowerCase();
    const items: WordRangeLike[] = [];
    const wordChar = /[A-Za-z0-9_]/;

    if (needle.length > 0) {
      let pos = 0;
      while (pos <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, pos);
        if (idx === -1) break;
        const end = idx + needle.length;
        let ok = true;
        if (matchWholeWord) {
          if (idx > 0 && wordChar.test(docText[idx - 1]!)) ok = false;
          if (end < docText.length && wordChar.test(docText[end]!)) ok = false;
        }
        if (ok) {
          items.push(makeRange(idx, end));
          pos = end;
        } else {
          pos = idx + 1;
        }
      }
    }

    const col: WordRangeCollectionLike = {
      items,
      load(props) {
        const list = Array.isArray(props) ? props : [props];
        if (list.some(p => p.includes('text'))) {
          for (const item of items) item.load('text');
        }
        return col;
      },
    };
    return col;
  };

  const wordApiVer = opts.wordApiVersion ?? '1.5';
  const compareSemver = (actual: string, min: string) => {
    const a = actual.split('.').map(Number);
    const b = min.split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (av !== bv) return av > bv;
    }
    return true;
  };

  const fakeWindow = {
    Office: {
      onReady: async () => ({ host: 'Word', platform: 'Mac' }),
      HostType: { Word: 'Word' },
      context: {
        requirements: {
          isSetSupported: (name: string, minVersion = '1.1') =>
            name === 'WordApi' ? compareSemver(wordApiVer, minVersion) : true,
        },
      },
    },
    Word: {
      ...(opts.disableChangeTrackingMode
        ? {}
        : {
            ChangeTrackingMode: {
              off: 'Off',
              trackAll: 'TrackAll',
              trackMineOnly: 'TrackMineOnly',
            },
          }),
      InsertLocation: {
        replace: 'Replace',
        start: 'Start',
        end: 'End',
        before: 'Before',
        after: 'After',
      },
      async run<T>(batch: (context: WordRequestContext) => Promise<T>): Promise<T> {
        let pendingParagraphs: { items: Array<{ text: string }> } | null = null;
        const context: WordRequestContext = {
          document: {
            body: {
              get text() {
                return docText;
              },
              paragraphs: {
                items: [],
                load() {
                  pendingParagraphs = this;
                  return this;
                },
              },
              load() {
                return this;
              },
              search: searchInText,
            },
            get changeTrackingMode() {
              return trackingMode;
            },
            set changeTrackingMode(val: string) {
              if (opts.throwOnTrackChanges) {
                throw new Error('Track Changes is locked in this document');
              }
              trackingMode = val;
            },
            getSelection() {
              return makeRange(selStart, selEnd);
            },
          },
          async sync() {
            if (pendingParagraphs) {
              pendingParagraphs.items = docText.split('\n').map(text => ({ text }));
              pendingParagraphs = null;
            }
            for (const lr of liveRanges) {
              if (lr.pendingLoadText) {
                lr.wrapper.text = docText.slice(lr.start, lr.end);
                lr.pendingLoadText = false;
              }
            }
          },
        };
        return batch(context);
      },
    },
  };

  (globalThis as unknown as { window?: unknown }).window = fakeWindow;

  return {
    getText: () => docText,
    getSelection: () => docText.slice(selStart, selEnd),
    setSelectionRange: (start: number, end: number) => {
      selStart = start;
      selEnd = end;
    },
    getTrackingMode: () => trackingMode,
    mutations,
    comments,
  };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('Real createOfficeWordBridge() against simulated Office.js host (B1-B5)', () => {
  test('B1: replaces a 369-char clause cleanly in full via head+tail expandTo with zero leftover tail fragment', async () => {
    const longClause =
      'IN NO EVENT SHALL VENDOR BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, AND VENDOR AGGREGATE LIABILITY ARISING OUT OF OR RELATED TO THIS AGREEMENT SHALL NOT EXCEED THE TOTAL FEES PAID BY CUSTOMER IN THE PRIOR THREE (3) MONTHS, EXCEPT THAT THIS CAP DOES NOT APPLY TO CUSTOMER PAYMENT OBLIGATIONS OR BREACH OF SECTION 5 CONFIDENTIALITY.';
    expect(longClause.length).toBeGreaterThan(350);

    const host = installFakeWordHost({
      paragraphs: [
        '1. Scope. Vendor shall deliver the Services.',
        `2. Limitation of Liability. ${longClause}`,
        '3. Governing Law. Laws of Delaware.',
      ],
    });

    const bridge = createOfficeWordBridge();
    expect(bridge.isWordHost()).toBe(true);

    const replacement =
      'NEITHER PARTY SHALL BE LIABLE FOR INDIRECT DAMAGES, AND AGGREGATE LIABILITY SHALL NOT EXCEED FEES PAID IN THE PRIOR TWELVE (12) MONTHS.';
    const res = await bridge.applyTrackedEdit({
      targetQuote: longClause,
      replacementText: replacement,
      commentText: 'Raised cap to 12 months fees and made exclusion mutual.',
      trackChanges: true,
    });

    expect(res.applied).toBe(true);
    expect(res.trackedChangesEnabled).toBe(true);
    expect(res.commentInserted).toBe(true);
    expect(host.getTrackingMode()).toBe('TrackAll');
    expect(host.getText()).toContain(`2. Limitation of Liability. ${replacement}`);
    // Ensure NO leftover fragment from the tail of the 369-char clause remains!
    expect(host.getText()).not.toContain('PRIOR THREE (3) MONTHS');
    expect(host.getText()).not.toContain('BREACH OF SECTION 5 CONFIDENTIALITY');
    expect(host.comments).toHaveLength(1);
    expect(host.comments[0]!.anchorText).toBe(replacement);
  });

  test('B1: fails closed on >240-char quote when range.expandTo is unavailable', async () => {
    const longClause = 'Vendor shall maintain commercially reasonable safeguards. '.repeat(6).trim();
    const host = installFakeWordHost({
      paragraphs: [longClause],
      disableExpandTo: true,
    });

    const bridge = createOfficeWordBridge();
    const res = await bridge.applyTrackedEdit({
      targetQuote: longClause,
      replacementText: 'Short replacement.',
      trackChanges: true,
    });

    expect(res.applied).toBe(false);
    expect(host.mutations).toHaveLength(0);
    expect(host.getText()).toBe(longClause);
  });

  test('B1: applyBatchReplacements replaces targets longer than 255 chars cleanly in full', async () => {
    const longTarget =
      '[INSERT COMPLETE SCHEDULE OF APPROVED SUBPROCESSORS INCLUDING FULL LEGAL ENTITY NAME, DATA PROCESSING REGION AND JURISDICTION, SOC 2 TYPE II SECURITY CERTIFICATION STATUS, AND ANNUAL AUDIT CONTACT DETAILS FOR CUSTOMER COMPLIANCE REVIEW PRIOR TO EFFECTIVE DATE OF THIS MASTER SERVICES AGREEMENT]';
    expect(longTarget.length).toBeGreaterThan(255);

    const host = installFakeWordHost({
      paragraphs: [`Exhibit A: ${longTarget} — End.`],
    });
    const bridge = createOfficeWordBridge();
    const report = await bridge.applyBatchReplacements(
      [{ id: 'b1', find: longTarget, replace: 'Northwind US-East Cloud Infrastructure', approved: true, expectedOccurrences: 1 }],
      { trackChanges: true },
    );

    expect(report.appliedCount).toBe(1);
    expect(report.trackedChangesEnabled).toBe(true);
    expect(host.getText()).toBe('Exhibit A: Northwind US-East Cloud Infrastructure — End.');
  });

  test('B2: refuses duplicate quote unless the lawyer explicitly selects the target occurrence', async () => {
    const repeated = 'Fees are due within thirty (30) days of invoice.';
    const p1 = `Section 2. ${repeated}`;
    const p2 = `Section 8. ${repeated}`;
    const host = installFakeWordHost({ paragraphs: [p1, p2] });
    const bridge = createOfficeWordBridge();

    // Without selection, bridge MUST refuse and not silently edit the first match
    const refused = await bridge.applyTrackedEdit({
      targetQuote: repeated,
      replacementText: 'Fees are due within forty-five (45) days of invoice.',
      trackChanges: true,
    });
    expect(refused.applied).toBe(false);
    expect(refused.duplicateMatches).toBe(2);
    expect(refused.message).toMatch(/2 times/i);
    expect(host.mutations).toHaveLength(0);
    expect(host.getText()).toBe(`${p1}\n${p2}`);

    // Duplicate anchor refusal also applies to insertComment
    const refusedComment = await bridge.insertComment(repeated, 'Check payment window.');
    expect(refusedComment.applied).toBe(false);
    expect(refusedComment.duplicateMatches).toBe(2);
    expect(host.comments).toHaveLength(0);

    // Once the lawyer selects the SECOND occurrence in Word, ONLY the second one changes!
    const full = host.getText();
    const secondIdx = full.lastIndexOf(repeated);
    host.setSelectionRange(secondIdx, secondIdx + repeated.length);

    const applied = await bridge.applyTrackedEdit({
      targetQuote: repeated,
      replacementText: 'Fees are due within forty-five (45) days of invoice.',
      trackChanges: true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.trackedChangesEnabled).toBe(true);
    expect(host.getText()).toBe(
      `Section 2. ${repeated}\nSection 8. Fees are due within forty-five (45) days of invoice.`,
    );
  });

  test('R3: fails closed when >20 head or tail matches exist for a multi-paragraph quote instead of silently hiding duplicates', async () => {
    const targetClause = [
      'Notice',
      'All notices under this Agreement must be delivered in writing to the party address.',
    ].join('\n');

    const fillerNotices = Array.from({ length: 22 }, (_, idx) => `Notice item ${idx + 1} for scheduling.`);
    const paragraphs = [
      'Notice',
      'All notices under this Agreement must be delivered in writing to the party address.',
      ...fillerNotices,
      'Notice',
      'All notices under this Agreement must be delivered in writing to the party address.',
    ];
    const host = installFakeWordHost({ paragraphs });
    const bridge = createOfficeWordBridge();

    // Without selection: 24 head matches ("Notice") exceeds the 20-match cap -> MUST fail closed!
    const refusedEdit = await bridge.applyTrackedEdit({
      targetQuote: targetClause,
      replacementText: 'Notice\nAll notices must be delivered by email with read receipt.',
      trackChanges: true,
    });
    expect(refusedEdit.applied).toBe(false);
    expect(refusedEdit.message).toMatch(/Too many candidate matches|Select the exact clause/i);
    expect(host.mutations).toHaveLength(0);

    const refusedComment = await bridge.insertComment(targetClause, 'Verify notice channel.');
    expect(refusedComment.applied).toBe(false);
    expect(refusedComment.message).toMatch(/Too many candidate matches|Select the exact clause/i);
    expect(host.comments).toHaveLength(0);

    // Once the lawyer selects the SECOND occurrence directly in Word, ONLY the second occurrence is updated!
    const full = host.getText();
    const secondIdx = full.lastIndexOf(targetClause);
    host.setSelectionRange(secondIdx, secondIdx + targetClause.length);

    const applied = await bridge.applyTrackedEdit({
      targetQuote: targetClause,
      replacementText: 'Notice\nAll notices must be delivered by email with read receipt.',
      trackChanges: true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.trackedChangesEnabled).toBe(true);
    expect(host.mutations).toHaveLength(1);
    expect(host.getText().indexOf(targetClause)).toBe(0); // First occurrence untouched
    expect(host.getText().endsWith('Notice\nAll notices must be delivered by email with read receipt.')).toBe(true);
  });

  test('B3: fails closed in both applyTrackedEdit and applyBatchReplacements when Track Changes API is unavailable', async () => {
    const clause = 'Customer pays within thirty (30) days.';

    // Case 1: Word.ChangeTrackingMode is missing
    const hostNoMode = installFakeWordHost({
      paragraphs: [clause],
      disableChangeTrackingMode: true,
    });
    const bridge = createOfficeWordBridge();

    const editRes = await bridge.applyTrackedEdit({
      targetQuote: clause,
      replacementText: 'Customer pays within sixty (60) days.',
      trackChanges: true,
    });
    expect(editRes.applied).toBe(false);
    expect(editRes.trackedChangesEnabled).toBe(false);
    expect(editRes.message).not.toMatch(/Applied tracked redline/i);
    expect(hostNoMode.mutations).toHaveLength(0);
    expect(hostNoMode.getText()).toBe(clause);

    const batchRes = await bridge.applyBatchReplacements(
      [{ id: '1', find: 'thirty (30)', replace: 'sixty (60)', approved: true, expectedOccurrences: 1 }],
      { trackChanges: true },
    );
    expect(batchRes.appliedCount).toBe(0);
    expect(batchRes.trackedChangesEnabled).toBe(false);
    expect(batchRes.error).toBeTruthy();
    expect(hostNoMode.mutations).toHaveLength(0);
    expect(hostNoMode.getText()).toBe(clause);

    // Case 2: WordApi 1.5 requirement check returns false
    const hostOldApi = installFakeWordHost({
      paragraphs: [clause],
      wordApiVersion: '1.4',
    });
    const oldApiRes = await bridge.applyTrackedEdit({
      targetQuote: clause,
      replacementText: 'Customer pays within sixty (60) days.',
      trackChanges: true,
    });
    expect(oldApiRes.applied).toBe(false);
    expect(oldApiRes.trackedChangesEnabled).toBe(false);
    expect(oldApiRes.message).toMatch(/WordApi 1\.5/i);
    expect(hostOldApi.mutations).toHaveLength(0);
  });

  test('B4: insertComment never falls back to current selection on missing anchor, and anchors real QA findings cleanly', async () => {
    const p1 = '1. Definitions. "Services" means the hosted platform.';
    const p2 = '2. Liability. Pursuant to Section 9.4 and Exhibit C, Vendor liability is capped.';
    const host = installFakeWordHost({
      paragraphs: [p1, p2],
      selectionRange: { start: 0, end: p1.length },
    });
    const bridge = createOfficeWordBridge();

    // Passing a QA message string (not verbatim document text) MUST refuse and NOT comment on selection!
    const missing = await bridge.insertComment(
      '"Section 9.4" is referenced but no Section 9.4 appears in the document',
      'QA finding',
    );
    expect(missing.applied).toBe(false);
    expect(missing.commentInserted).toBe(false);
    expect(host.comments).toHaveLength(0);

    // Using a real verbatim document anchor attaches the comment directly to paragraph 2!
    const anchored = await bridge.insertComment(
      'Pursuant to Section 9.4 and Exhibit C, Vendor liability is capped.',
      '[Counsel OS QA · ERROR] "Section 9.4" is referenced but no Section 9.4 appears in the document',
    );
    expect(anchored.applied).toBe(true);
    expect(anchored.commentInserted).toBe(true);
    expect(host.comments).toHaveLength(1);
    expect(host.comments[0]!.anchorText).toContain('Section 9.4');
    expect(host.comments[0]!.anchorText).not.toContain('Definitions');
  });

  test('B5: applyBatchReplacements enforces case-sensitive token boundaries and reports preview/apply count mismatches', async () => {
    // Test both when Word honors matchWholeWord AND when a host ignores matchWholeWord
    for (const ignoreMatchWholeWord of [false, true]) {
      const host = installFakeWordHost({
        paragraphs: [
          'Ann will announce the annual Annex review.',
          'Ann Lee met Ann Leeson to discuss the schedule.',
        ],
        ignoreMatchWholeWord,
      });
      const bridge = createOfficeWordBridge();

      // Multi-word boundary ("Ann Lee" must NOT match "Ann Leeson") and
      // single-word boundary ("Ann" must NOT match "announce", "annual", "Annex")
      const report = await bridge.applyBatchReplacements(
        [
          { id: '1', find: 'Ann Lee', replace: '[PERSON 1]', approved: true, expectedOccurrences: 1 },
          { id: '2', find: 'Ann', replace: '[PERSON 2]', approved: true, expectedOccurrences: 2 },
        ],
        { trackChanges: true },
      );

      // Paragraph 1 has standalone "Ann" (1) and paragraph 2 has standalone "Ann" in "Ann Leeson" (1) = 2;
      // "announce", "annual", and "Annex" are untouched.
      expect(report.appliedCount).toBe(2);
      expect(report.mismatchCount).toBe(0);
      expect(report.trackedChangesEnabled).toBe(true);
      expect(host.getText()).toBe(
        '[PERSON 2] will announce the annual Annex review.\n[PERSON 1] met [PERSON 2] Leeson to discuss the schedule.',
      );

      // Isolated single-word Repro E: "Ann" -> "[PERSON 1]" on "Ann will announce the annual Annex review."
      const reproEHost = installFakeWordHost({
        paragraphs: ['Ann will announce the annual Annex review.'],
        ignoreMatchWholeWord,
      });
      const reproEReport = await bridge.applyBatchReplacements(
        [{ id: 'repro-e', find: 'Ann', replace: '[PERSON 1]', approved: true, expectedOccurrences: 1 }],
        { trackChanges: true },
      );
      expect(reproEReport.appliedCount).toBe(1);
      expect(reproEReport.items[0]!.occurrencesReplaced).toBe(1);
      expect(reproEHost.getText()).toBe('[PERSON 1] will announce the annual Annex review.');

      // Isolated multi-word boundary: "Ann Lee" must NOT partially edit "Ann Leeson"
      const multiHost = installFakeWordHost({
        paragraphs: ['Ann Lee met Ann Leeson.'],
        ignoreMatchWholeWord,
      });
      const multiReport = await bridge.applyBatchReplacements(
        [{ id: 'multi', find: 'Ann Lee', replace: '[PERSON 1]', approved: true, expectedOccurrences: 1 }],
        { trackChanges: true },
      );
      expect(multiReport.appliedCount).toBe(1);
      expect(multiHost.getText()).toBe('[PERSON 1] met Ann Leeson.');
    }

    // Preview/apply count mismatch MUST be reported and refuse to silently over-replace
    const mismatchHost = installFakeWordHost({
      paragraphs: ['Ann signed and Ann countersigned the annual Annex.'],
    });
    const bridge = createOfficeWordBridge();
    const mismatchReport = await bridge.applyBatchReplacements(
      [{ id: 'm1', find: 'Ann', replace: '[PERSON 1]', approved: true, expectedOccurrences: 1 }],
      { trackChanges: true },
    );

    expect(mismatchReport.appliedCount).toBe(0);
    expect(mismatchReport.mismatchCount).toBe(1);
    expect(mismatchReport.items[0]!.mismatch).toBe(true);
    expect(mismatchReport.items[0]!.reason).toMatch(/expected 1.*found 2/i);
    expect(mismatchHost.getText()).toBe('Ann signed and Ann countersigned the annual Annex.');
  });
});
