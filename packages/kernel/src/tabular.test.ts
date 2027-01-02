import { describe, expect, test } from 'bun:test';
import { TabularReviewTable } from '@counsel-os/contracts';
import {
  computeDeterministicLocator,
  computeTabularCellSha256,
  summarizeTabularTable,
  verifyTabularCellGrounding,
} from './tabular';

const SAMPLE_CONTRACT = [
  '--- Page 1 ---',
  'MUTUAL NON-DISCLOSURE AGREEMENT',
  '',
  'Section 2. Confidentiality Survival. Obligations under this Agreement shall survive for three (3) years following expiration or termination, except trade secrets remain protected for so long as they qualify under applicable law.',
  '',
  '--- Page 2 ---',
  'Section 5. Liability. Neither party shall have unlimited liability for indirect damages. Total aggregate liability is capped at $100,000, except for breaches of confidentiality.',
  '',
  'Section 8. Notice. Either party may opt out by giving 190 days prior written notice. This Agreement is governed by the laws of the State of Delaware.',
].join('\n');

describe('@counsel-os/kernel deterministic tabular cell grounding', () => {
  test('marks cell GREEN only when verbatim quote token-bounded matches document text and computes deterministic locator', () => {
    const res = verifyTabularCellGrounding(
      {
        value: 'Delaware',
        confidence: 'high',
        citations: [
          {
            quote: 'governed by the laws of the State of Delaware.',
            location: 'Section 8',
          },
        ],
      },
      SAMPLE_CONTRACT,
    );

    expect(res.verificationStatus).toBe('green');
    expect(res.value).toBe('Delaware');
    expect(res.grounding.checkedCount).toBe(1);
    expect(res.grounding.groundedCount).toBe(1);
    expect(res.grounding.ungroundedCount).toBe(0);
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]!.matched).toBe(true);
    expect(res.citations[0]!.matchMode).toBe('exact');
    expect(res.citations[0]!.page).toBe(2);
    expect(res.citations[0]!.location).toContain('Section 8');
    expect(res.citations[0]!.location).toContain('Page 2');
  });

  test('supports whitespace-normalized verbatim matching and strips invisible format characters', () => {
    const docWithInvisible =
      'Section 1.\nThe cap shall not exceed\u200B  two hundred\n   thousand dollars ($200,000).';
    const res = verifyTabularCellGrounding(
      {
        value: '$200,000',
        confidence: 'high',
        citations: [
          { quote: 'The cap shall not exceed two hundred thousand dollars ($200,000).' },
        ],
      },
      docWithInvisible,
    );

    expect(res.verificationStatus).toBe('green');
    expect(res.citations[0]!.matched).toBe(true);
    expect(res.citations[0]!.matchMode).toBe('normalized_whitespace');
  });

  test('rejects partial-word and partial-number boundary spoofing (limited vs unlimited, 90 vs 190)', () => {
    const wordSpoof = verifyTabularCellGrounding(
      {
        value: 'Limited liability',
        confidence: 'high',
        citations: [{ quote: 'limited liability for indirect damages' }],
      },
      SAMPLE_CONTRACT,
    );
    expect(wordSpoof.verificationStatus).toBe('needs_review');
    expect(wordSpoof.grounding.groundedCount).toBe(0);
    expect(wordSpoof.grounding.ungroundedCount).toBe(1);

    const numSpoof = verifyTabularCellGrounding(
      {
        value: '90 days',
        confidence: 'high',
        citations: [{ quote: '90 days prior written notice' }],
      },
      SAMPLE_CONTRACT,
    );
    expect(numSpoof.verificationStatus).toBe('needs_review');
    expect(numSpoof.grounding.groundedCount).toBe(0);
    expect(numSpoof.grounding.ungroundedCount).toBe(1);
  });

  test('downgrades to NEEDS_REVIEW when quote is paraphrased, too short, missing, or partially fabricated', () => {
    const paraphrased = verifyTabularCellGrounding(
      {
        value: '3 years',
        confidence: 'high',
        citations: [{ quote: 'Confidentiality lasts for 3 years after termination.' }],
      },
      SAMPLE_CONTRACT,
    );
    expect(paraphrased.verificationStatus).toBe('needs_review');
    expect(paraphrased.grounding.ungroundedCount).toBe(1);

    const noQuotes = verifyTabularCellGrounding(
      { value: 'Delaware', confidence: 'high', citations: [] },
      SAMPLE_CONTRACT,
    );
    expect(noQuotes.verificationStatus).toBe('needs_review');
    expect(noQuotes.grounding.reason).toContain('without any verbatim source quote');

    const tooShort = verifyTabularCellGrounding(
      { value: 'Yes', confidence: 'medium', citations: [{ quote: 'law' }] },
      SAMPLE_CONTRACT,
    );
    expect(tooShort.verificationStatus).toBe('needs_review');
    expect(tooShort.citations[0]!.matched).toBe(false);

    // Mixed: 1 valid + 1 fabricated MUST fail closed to needs_review
    const mixed = verifyTabularCellGrounding(
      {
        value: 'Delaware + New York',
        confidence: 'medium',
        citations: [
          { quote: 'governed by the laws of the State of Delaware.' },
          { quote: 'exclusive jurisdiction in Manhattan, New York.' },
        ],
      },
      SAMPLE_CONTRACT,
    );
    expect(mixed.verificationStatus).toBe('needs_review');
    expect(mixed.grounding.groundedCount).toBe(1);
    expect(mixed.grounding.ungroundedCount).toBe(1);
  });

  test('honest coverage: NOT_FOUND and unavailable document text NEVER emit GREEN', () => {
    const notFound = verifyTabularCellGrounding(
      { value: null, notFound: true, confidence: 'high', citations: [] },
      SAMPLE_CONTRACT,
    );
    expect(notFound.verificationStatus).toBe('not_found');

    const unreadable = verifyTabularCellGrounding(
      {
        value: 'Delaware',
        confidence: 'high',
        citations: [{ quote: 'State of Delaware' }],
      },
      null,
      { textStatus: 'unavailable' },
    );
    expect(unreadable.verificationStatus).toBe('needs_review');
    expect(unreadable.grounding.reason).toContain('no extractable text');

    const ambiguous = verifyTabularCellGrounding(
      {
        value: 'Capped at $100,000',
        confidence: 'low',
        citations: [{ quote: 'Total aggregate liability is capped at $100,000' }],
        needsReviewReason: 'Carve-out for confidentiality breaches may override cap.',
      },
      SAMPLE_CONTRACT,
    );
    expect(ambiguous.verificationStatus).toBe('needs_review');
    expect(ambiguous.grounding.groundedCount).toBe(1);
    expect(ambiguous.grounding.reason).toContain('Carve-out');

    // Partial text or truncated text + notFound MUST downgrade to needs_review (never not_found)
    const partialNotFound = verifyTabularCellGrounding(
      { value: null, notFound: true, confidence: 'high', citations: [] },
      'Readable page one.',
      { textStatus: 'partial', coverageNote: 'Pages 2-5 require OCR.' },
    );
    expect(partialNotFound.verificationStatus).toBe('needs_review');
    expect(partialNotFound.grounding.reason).toContain('Pages 2-5 require OCR');

    const truncatedNotFound = verifyTabularCellGrounding(
      { value: null, notFound: true, confidence: 'high', citations: [] },
      'Recital text only.',
      { textStatus: 'ready', truncated: true },
    );
    expect(truncatedNotFound.verificationStatus).toBe('needs_review');
    expect(truncatedNotFound.grounding.reason).toContain('truncated');
  });

  test('computeDeterministicLocator prefers authoritative extractor pageOffsets over text markers', () => {
    const page1 = 'Page 1\n--- Page 99 ---\nFirst page recitals with fake marker.\n\n';
    const page2 = 'Page 2\nSecond page payment terms.\n\n';
    const page3 = 'Page 3\nThird page governed by Delaware law.\n\n';
    const doc = page1 + page2 + page3;
    const pageOffsets = [
      { page: 1, start: 0, end: page1.length },
      { page: 2, start: page1.length, end: page1.length + page2.length },
      { page: 3, start: page1.length + page2.length, end: doc.length },
    ];

    const p1Res = verifyTabularCellGrounding(
      { value: 'Recitals', citations: [{ quote: 'First page recitals with fake marker.' }] },
      doc,
      { textStatus: 'ready', pageOffsets },
    );
    expect(p1Res.verificationStatus).toBe('green');
    expect(p1Res.citations[0]!.page).toBe(1);
    expect(p1Res.citations[0]!.location).toContain('Page 1');

    const p3Res = verifyTabularCellGrounding(
      { value: 'Delaware', citations: [{ quote: 'governed by Delaware law.' }] },
      doc,
      { textStatus: 'ready', pageOffsets },
    );
    expect(p3Res.verificationStatus).toBe('green');
    expect(p3Res.citations[0]!.page).toBe(3);
    expect(p3Res.citations[0]!.location).toContain('Page 3');
  });

  test('computeDeterministicLocator, computeTabularCellSha256, and summarizeTabularTable are deterministic', () => {
    const idx = SAMPLE_CONTRACT.indexOf('State of Delaware');
    const loc = computeDeterministicLocator(SAMPLE_CONTRACT, idx);
    expect(loc.page).toBe(2);
    expect(loc.paragraph).toBeGreaterThanOrEqual(4);

    const h1 = computeTabularCellSha256('matters/m1/a.docx', {
      columnId: 'gov-law',
      value: 'Delaware',
      verificationStatus: 'green',
      citations: [{ quote: 'State of Delaware', matched: true }],
    });
    const h2 = computeTabularCellSha256('matters/m1/a.docx', {
      columnId: 'gov-law',
      value: 'Delaware',
      verificationStatus: 'green',
      citations: [{ quote: 'State of Delaware', matched: true }],
    });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);

    const table = TabularReviewTable.parse({
      schemaVersion: 1,
      id: 't1',
      matterId: 'm1',
      title: 'Test Matrix',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      columns: [
        { id: 'c1', label: 'Col 1', prompt: 'P1', outputFormat: 'short_text' },
        { id: 'c2', label: 'Col 2', prompt: 'P2', outputFormat: 'short_text' },
      ],
      rows: [
        {
          docPath: 'matters/m1/a.txt',
          docLabel: 'a.txt',
          docExt: 'txt',
          rowReviewStatus: 'unreviewed',
          extractionNotes: [],
          cells: {
            c1: {
              columnId: 'c1',
              value: 'Delaware',
              verificationStatus: 'green',
              confidence: 'high',
              citations: [{ quote: 'State of Delaware', matched: true }],
              reviewStatus: 'reviewed',
            },
            c2: {
              columnId: 'c2',
              value: 'Unclear',
              verificationStatus: 'needs_review',
              confidence: 'low',
              citations: [],
              reviewStatus: 'flagged',
            },
          },
        },
      ],
    });
    const summary = summarizeTabularTable(table);
    expect(summary.greenCount).toBe(1);
    expect(summary.needsReviewCount).toBe(1);
    expect(summary.reviewedCount).toBe(1);
    expect(summary.flaggedCount).toBe(1);
  });
});
