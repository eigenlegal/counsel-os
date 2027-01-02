import { describe, expect, test } from 'bun:test';
import { TabularReviewTable } from '@counsel-os/contracts';
import {
  cellMatchesTabularFilter,
  computeTabularCounts,
  filterTabularRows,
  reorderTabularColumns,
} from './tabularView';
import { findQuoteRangeInPreview } from './RichText';

const SAMPLE_TABLE = TabularReviewTable.parse({
  schemaVersion: 1,
  id: 't1',
  matterId: 'm1',
  title: 'Review Matrix',
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
  columns: [
    { id: 'c1', label: 'Governing Law', prompt: 'Law?', outputFormat: 'short_text' },
    { id: 'c2', label: 'Liability Cap', prompt: 'Cap?', outputFormat: 'currency' },
  ],
  rows: [
    {
      docPath: 'matters/m1/a.docx',
      docLabel: 'Alpha-NDA.docx',
      docExt: 'docx',
      rowReviewStatus: 'reviewed',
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
          value: '$5,000',
          verificationStatus: 'needs_review',
          confidence: 'low',
          citations: [],
          reviewStatus: 'flagged',
        },
      },
    },
    {
      docPath: 'matters/m1/b.pdf',
      docLabel: 'Beta-Lease.pdf',
      docExt: 'pdf',
      rowReviewStatus: 'unreviewed',
      extractionNotes: [],
      cells: {
        c1: {
          columnId: 'c1',
          value: 'California',
          verificationStatus: 'green',
          confidence: 'high',
          citations: [{ quote: 'State of California', matched: true }],
          reviewStatus: 'unreviewed',
        },
        c2: {
          columnId: 'c2',
          value: null,
          verificationStatus: 'not_found',
          confidence: 'high',
          citations: [],
          reviewStatus: 'unreviewed',
        },
      },
    },
  ],
});

describe('TabularReviewPanel pure view helpers & Studio passage highlight', () => {
  test('computeTabularCounts and status filters accurately slice grounded, needs_review, flagged, and reviewed cells', () => {
    const counts = computeTabularCounts(SAMPLE_TABLE);
    expect(counts).toEqual({
      totalCells: 4,
      grounded: 2,
      needsReview: 1,
      flagged: 1,
      notFound: 1,
      reviewed: 1,
      pending: 0,
      running: 0,
    });

    expect(filterTabularRows(SAMPLE_TABLE.rows, SAMPLE_TABLE.columns, 'flagged')).toHaveLength(1);
    expect(filterTabularRows(SAMPLE_TABLE.rows, SAMPLE_TABLE.columns, 'flagged')[0]!.docLabel).toBe(
      'Alpha-NDA.docx',
    );
    expect(filterTabularRows(SAMPLE_TABLE.rows, SAMPLE_TABLE.columns, 'not_found')[0]!.docLabel).toBe(
      'Beta-Lease.pdf',
    );
    expect(filterTabularRows(SAMPLE_TABLE.rows, SAMPLE_TABLE.columns, 'all', 'california')).toHaveLength(1);
    expect(cellMatchesTabularFilter(SAMPLE_TABLE.rows[0]!.cells['c1'], 'grounded')).toBe(true);
    expect(cellMatchesTabularFilter(SAMPLE_TABLE.rows[0]!.cells['c2'], 'needs_review')).toBe(true);
    expect(cellMatchesTabularFilter(SAMPLE_TABLE.rows[0]!.cells['c2'], 'flagged')).toBe(true);
  });

  test('reorderTabularColumns swaps columns immutably and clamps out-of-bounds moves', () => {
    const swapped = reorderTabularColumns(SAMPLE_TABLE.columns, 0, 1);
    expect(swapped.map(c => c.id)).toEqual(['c2', 'c1']);
    expect(SAMPLE_TABLE.columns.map(c => c.id)).toEqual(['c1', 'c2']);
    expect(reorderTabularColumns(SAMPLE_TABLE.columns, 0, -1).map(c => c.id)).toEqual(['c1', 'c2']);
  });

  test('findQuoteRangeInPreview matches both exact and whitespace-wrapped passages for Document Studio jump', () => {
    const preview = 'Section 5.\nLiability shall not exceed\n   five thousand dollars ($5,000).';
    const exact = findQuoteRangeInPreview(preview, 'Section 5.');
    expect(exact).toEqual({ start: 0, end: 10 });

    const wrapped = findQuoteRangeInPreview(preview, 'Liability shall not exceed five thousand dollars ($5,000).');
    expect(wrapped).not.toBeNull();
    expect(preview.slice(wrapped!.start, wrapped!.end)).toBe(
      'Liability shall not exceed\n   five thousand dollars ($5,000).',
    );
    expect(findQuoteRangeInPreview(preview, 'nonexistent clause')).toBeNull();

    // Quotes verified against accept-all DOCX text still locate across {--del--}{++ins++} and {>>comment<<} markup
    const trackedPreview = 'The term is {--one--}{++two++} years {>>confirm<<}from signing.';
    const fullTracked = findQuoteRangeInPreview(trackedPreview, 'The term is two years from signing.');
    expect(fullTracked).not.toBeNull();
    expect(trackedPreview.slice(fullTracked!.start, fullTracked!.end)).toBe(trackedPreview);

    const partialTracked = findQuoteRangeInPreview(trackedPreview, 'two years');
    expect(partialTracked).not.toBeNull();
    expect(trackedPreview.slice(partialTracked!.start, partialTracked!.end)).toBe('two++} years');
  });
});
