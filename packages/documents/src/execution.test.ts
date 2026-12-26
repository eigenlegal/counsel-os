import { describe, expect, test } from 'bun:test';
import {
  applyRedlines,
  buildExecutionPackage,
  cleanExternalStem,
  docxToMarkdown,
  extractRedlines,
  openDocx,
} from './index';
import { buildDocx } from './docx/test/builder';

describe('execution package generator (Milestone B)', () => {
  test('cleanExternalStem strips internal redline dates and noisy suffixes', () => {
    expect(cleanExternalStem('matters/m1/originals/Acme-MSA-redline-2026-12-26.docx')).toBe('Acme-MSA');
    expect(cleanExternalStem('Sample_NDA_v2 (JW REDLINE).docx')).toBe('Sample NDA');
    expect(cleanExternalStem('Vendor Agreement (Clean) - Draft.docx')).toBe('Vendor Agreement');
  });

  test('generates paired Redline + Clean Execution .docx with 0 tracked changes in Clean copy', () => {
    const baseBytes = buildDocx({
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
    });

    const result = buildExecutionPackage(
      baseBytes,
      [
        {
          current: 'five (5) years',
          proposed: 'three (3) years',
          comment: 'Aligned with market 3-year mutual confidentiality term.',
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
    expect(result.readyToSign).toBe(true);

    // Redline must contain tracked revisions
    const redlineInfo = extractRedlines(openDocx(result.redlineBytes), result.redlineFileName);
    expect(redlineInfo.changes.length).toBeGreaterThan(0);

    // Clean execution copy must have ZERO tracked revisions and contain our proposed terms!
    const cleanInfo = extractRedlines(openDocx(result.cleanBytes), result.cleanFileName);
    expect(cleanInfo.changes).toHaveLength(0);
    const cleanText = docxToMarkdown(openDocx(result.cleanBytes), { changes: 'accept' }).markdown;
    expect(cleanText).toContain('three (3) years');
    expect(cleanText).toContain('twelve (12) months of fees paid');
    expect(cleanText).not.toContain('$5,000');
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
