import { describe, expect, test } from 'bun:test';
import {
  addComment,
  applyRedlines,
  buildExecutionPackage,
  cleanExternalStem,
  commentCount,
  commentsOf,
  docxToMarkdown,
  extractRedlines,
  openDocx,
} from './index';
import { buildDocx } from './docx/test/builder';

describe('execution package generator (Milestone B + Opus 5.6 regressions)', () => {
  test('L1: cleanExternalStem strips trailing redline/draft noise while preserving real mid-filename words', () => {
    expect(cleanExternalStem('matters/m1/originals/Acme-MSA-redline-2026-12-26.docx')).toBe('Acme-MSA');
    expect(cleanExternalStem('Sample_NDA_v2 (JW REDLINE).docx')).toBe('Sample NDA');
    expect(cleanExternalStem('Vendor Agreement (Clean) - Draft.docx')).toBe('Vendor Agreement');
    expect(cleanExternalStem('Vendor_Internal_Controls_Agreement.docx')).toBe('Vendor Internal Controls Agreement');
    expect(cleanExternalStem('Acme (Final Settlement) Agreement.docx')).toBe('Acme (Final Settlement) Agreement');
  });

  test('C1 + M2: generates paired Redline + Clean Execution .docx, strips ALL comments from Clean copy, and normalizes per-item author', () => {
    const basePkg = openDocx(
      buildDocx({
        blocks: [
          {
            runs: [
              '1. Confidentiality. Each party shall keep Confidential Information strictly confidential for five (5) years.',
            ],
          },
          {
            runs: ['2. Liability Cap. Total liability shall not exceed $5,000.'],
          },
        ],
      }),
    );
    // Add a pre-existing internal comment to the original document too!
    const firstP = basePkg.document.getElementsByTagName('w:p')[0]!;
    addComment(basePkg, firstP, 'PRE-EXISTING INTERNAL NOTE: Do not concede below 3 years.', 'Partner', new Date(2026, 11, 25));
    const baseBytes = basePkg.save();

    const result = buildExecutionPackage(
      baseBytes,
      [
        {
          current: 'five (5) years',
          proposed: 'three (3) years',
          comment: 'PRIVILEGED: client will settle for $20k if pushed.',
          author: 'Associate Override', // M2: must NOT break cleanProposal!
        },
        {
          current: '$5,000',
          proposed: 'twelve (12) months of fees paid',
          comment: 'Standard 12-month fee cap.',
        },
      ],
      {
        originalPath: 'matters/acme/originals/Acme_NDA.docx',
        author: 'Counsel OS',
        date: new Date(2026, 11, 26),
      },
    );

    expect(result.redlineFileName).toBe('Acme NDA - Redline (2026-12-26).docx');
    expect(result.cleanFileName).toBe('Acme NDA - Clean Execution (2026-12-26).docx');
    expect(result.applied).toBe(2);
    expect(result.skipped).toHaveLength(0);
    expect(result.brackets.count).toBe(0);
    expect(result.redlineCommentsCount).toBe(3); // 1 pre-existing + 2 newly added
    expect(result.cleanCommentsCount).toBe(0);
    expect(result.readyToSign).toBe(true);

    // Redline must contain tracked revisions
    const redlineInfo = extractRedlines(openDocx(result.redlineBytes), result.redlineFileName);
    expect(redlineInfo.changes.length).toBeGreaterThan(0);

    // C1: Clean execution copy must have ZERO tracked revisions, ZERO comments, and NO comments XML part!
    const cleanPkg = openDocx(result.cleanBytes);
    const cleanInfo = extractRedlines(cleanPkg, result.cleanFileName);
    expect(cleanInfo.changes).toHaveLength(0);
    expect(commentsOf(cleanPkg)).toHaveLength(0);
    expect(commentCount(cleanPkg)).toBe(0);
    expect(cleanPkg.partNames().some(p => /comments/i.test(p))).toBe(false);

    const cleanText = docxToMarkdown(cleanPkg, { changes: 'accept' }).markdown;
    expect(cleanText).toContain('three (3) years');
    expect(cleanText).toContain('twelve (12) months of fees paid');
    expect(cleanText).not.toContain('$5,000');
    expect(cleanText).not.toContain('PRIVILEGED');
  });

  test('H1: skipped edits MUST set readyToSign=false', () => {
    const baseBytes = buildDocx({
      blocks: [{ runs: ['1. Fees. Customer shall pay within thirty (30) days.'] }],
    });
    const result = buildExecutionPackage(
      baseBytes,
      [
        { current: 'thirty (30) days', proposed: 'forty-five (45) days' },
        { current: 'NONEXISTENT CLAUSE TEXT', proposed: 'replacement' },
      ],
      { originalPath: 'MSA.docx', date: new Date(2026, 11, 26) },
    );
    expect(result.applied).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.readyToSign).toBe(false);
  });

  test('Pre-Send Gate flags open [brackets] and sets readyToSign=false', () => {
    const baseBytes = buildDocx({
      blocks: [
        { runs: ['1. Notice. Notices shall be sent to [Insert Client Address] within [30] days.'] },
      ],
    });
    const result = buildExecutionPackage(
      baseBytes,
      [{ current: '[30] days', proposed: 'fifteen (15) days' }],
      { originalPath: 'MSA.docx', date: new Date(2026, 11, 26) },
    );
    expect(result.brackets.count).toBe(1);
    expect(result.brackets.items[0]?.text).toBe('[Insert Client Address]');
    expect(result.readyToSign).toBe(false);
  });

  test('refuses to silently accept pre-existing tracked revisions from another author', () => {
    const basePkg = openDocx(
      buildDocx({ blocks: [{ runs: ['1. Payment. Net 30 days from invoice.'] }] }),
    );
    applyRedlines(basePkg, [{ current: 'Net 30', proposed: 'Net 90', author: 'Opposing Counsel' }], {
      track: true,
    });
    const dirtyBytes = basePkg.save();

    expect(() =>
      buildExecutionPackage(
        dirtyBytes,
        [{ current: 'from invoice', proposed: 'from undisputed invoice' }],
        { originalPath: 'Vendor.docx', author: 'Counsel OS' },
      ),
    ).toThrow(/pre-existing|tracked|author|revision/i);
  });
});
