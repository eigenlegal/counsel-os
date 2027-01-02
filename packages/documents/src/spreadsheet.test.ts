import { describe, expect, test } from 'bun:test';
import { TabularReviewTable } from '@counsel-os/contracts';
import {
  exportTabularReviewToCsv,
  exportTabularReviewToXlsx,
  sanitizeSpreadsheetFormulaCell,
  tabularExportFileName,
} from './spreadsheet';
import { readZipArchive } from './zip';

const decoder = new TextDecoder();

function makeSampleTable(): TabularReviewTable {
  return TabularReviewTable.parse({
    schemaVersion: 1,
    id: 'nda-matrix',
    matterId: 'acme-nda',
    title: 'Synthetic NDA Matrix',
    presetId: 'nda_review',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T01:00:00.000Z',
    columns: [
      { id: 'gov-law', label: 'Governing Law', prompt: 'Identify governing law.', outputFormat: 'short_text' },
      { id: 'cap', label: 'Liability Cap', prompt: 'Identify liability cap.', outputFormat: 'currency' },
    ],
    rows: [
      {
        docPath: 'matters/acme-nda/originals/Alpha-NDA.docx',
        docLabel: 'Alpha-NDA.docx',
        docExt: 'docx',
        rowReviewStatus: 'reviewed',
        extractionNotes: [],
        cells: {
          'gov-law': {
            columnId: 'gov-law',
            value: 'Delaware, USA',
            verificationStatus: 'green',
            confidence: 'high',
            citations: [
              {
                quote: 'This Agreement is governed by the laws of the State of Delaware.',
                location: 'Section 9 (¶14)',
                matched: true,
                matchMode: 'exact',
              },
            ],
            grounding: { checkedCount: 1, groundedCount: 1, ungroundedCount: 0 },
            reviewStatus: 'reviewed',
            reviewNote: 'Confirmed with Delaware standard.',
            providerId: 'ollama:llama3.3',
            updatedAt: '2027-01-01T00:30:00.000Z',
          },
          cap: {
            columnId: 'cap',
            value: '=SUM(A1:A2) & $5,000 cap',
            verificationStatus: 'needs_review',
            confidence: 'low',
            citations: [
              {
                quote: 'LIABILITY SHALL NOT EXCEED $5,000\u0007',
                location: 'Section 5',
                matched: false,
                reason: 'Quote not found verbatim.',
              },
            ],
            grounding: {
              checkedCount: 1,
              groundedCount: 0,
              ungroundedCount: 1,
              reason: 'Quote not found verbatim.',
            },
            reviewStatus: 'flagged',
            reviewNote: 'Escalate one-sided cap.',
            updatedAt: '2027-01-01T00:31:00.000Z',
          },
        },
      },
      {
        docPath: 'matters/acme-nda/originals/Beta-NDA.md',
        docLabel: 'Beta-NDA.md',
        docExt: 'md',
        textStatus: 'partial',
        extractionNotes: ['Document text (200,047 chars) exceeds the 180,000-char per-cell extraction limit.'],
        rowReviewStatus: 'unreviewed',
        cells: {
          'gov-law': {
            columnId: 'gov-law',
            value: null,
            verificationStatus: 'not_found',
            confidence: 'high',
            citations: [],
            reviewStatus: 'unreviewed',
          },
          cap: {
            columnId: 'cap',
            value: 'Uncapped for confidentiality',
            verificationStatus: 'green',
            confidence: 'high',
            citations: [{ quote: 'No cap applies to breaches of confidentiality.', matched: true }],
            grounding: { checkedCount: 1, groundedCount: 1, ungroundedCount: 0 },
            reviewStatus: 'unreviewed',
            priorReview: {
              reviewStatus: 'flagged',
              reviewNote: 'Previously flagged stale cap',
              previousValue: '$50,000',
              invalidatedAt: '2027-01-01T00:55:00.000Z',
              reason: 'Earlier flagged sign-off is out of date because the source document changed.',
            },
          },
        },
      },
    ],
  });
}

describe('pure-TS tabular review CSV and XLSX export', () => {
  test('sanitizeSpreadsheetFormulaCell neutralizes CWE-1236 payloads without corrupting negative numbers', () => {
    expect(sanitizeSpreadsheetFormulaCell('=CMD()')).toBe("'=CMD()");
    expect(sanitizeSpreadsheetFormulaCell('+1+1')).toBe("'+1+1");
    expect(sanitizeSpreadsheetFormulaCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeSpreadsheetFormulaCell('-cmd|x')).toBe("'-cmd|x");
    expect(sanitizeSpreadsheetFormulaCell('-500.25')).toBe('-500.25');
    expect(sanitizeSpreadsheetFormulaCell('Delaware')).toBe('Delaware');
  });

  test('exports RFC 4180 CSV with values, citations, source files, verification statuses, and formula protection', () => {
    const table = makeSampleTable();
    const csv = exportTabularReviewToCsv(table);

    expect(csv).toContain(
      'Document,Source File,Row Review Status,Document Coverage,Governing Law,Governing Law — Verification',
    );
    expect(csv).toContain('matters/acme-nda/originals/Alpha-NDA.docx');
    expect(csv).toContain('"Delaware, USA"');
    expect(csv).toContain('GREEN');
    expect(csv).toContain('NEEDS_REVIEW');
    expect(csv).toContain('NOT_FOUND');
    expect(csv).toContain('Flagged');
    expect(csv).toContain('Reviewed');
    expect(csv).toContain('Partial: Document text (200,047 chars) exceeds the 180,000-char per-cell extraction limit.');
    expect(csv).toContain('Unreviewed (earlier flag out of date)');
    // Formula injection neutralized
    expect(csv).toContain("'=SUM(A1:A2) & $5,000 cap");
    expect(csv).toContain('This Agreement is governed by the laws of the State of Delaware.');
    expect(tabularExportFileName(table, 'csv')).toBe('synthetic-nda-matrix-tabular-review.csv');
    expect(tabularExportFileName(table, 'xlsx')).toBe('synthetic-nda-matrix-tabular-review.xlsx');
  });

  test('exports valid pure-TS OOXML .xlsx zip workbook with Summary Grid and Citations & Audit sheets', () => {
    const table = makeSampleTable();
    const xlsxBytes = exportTabularReviewToXlsx(table);
    expect(xlsxBytes.byteLength).toBeGreaterThan(500);

    const entries = readZipArchive(xlsxBytes);
    expect(Object.keys(entries).sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ]);

    const workbookXml = decoder.decode(entries['xl/workbook.xml']!);
    expect(workbookXml).toContain('Summary Grid');
    expect(workbookXml).toContain('Citations &amp; Audit');

    const sheet1Xml = decoder.decode(entries['xl/worksheets/sheet1.xml']!);
    expect(sheet1Xml).toContain('Alpha-NDA.docx');
    expect(sheet1Xml).toContain('matters/acme-nda/originals/Alpha-NDA.docx');
    expect(sheet1Xml).toContain('Delaware, USA');
    expect(sheet1Xml).toContain('GREEN');
    expect(sheet1Xml).toContain('NEEDS_REVIEW');
    expect(sheet1Xml).toContain('NOT_FOUND');
    // Properly XML-escaped ampersand & stripped illegal control char \x07
    expect(sheet1Xml).toContain('&amp; $5,000 cap');
    expect(sheet1Xml).not.toContain('\u0007');

    const sheet2Xml = decoder.decode(entries['xl/worksheets/sheet2.xml']!);
    expect(sheet2Xml).toContain('Document Coverage');
    expect(sheet2Xml).toContain('Partial: Document text (200,047 chars)');
    expect(sheet2Xml).toContain('Unreviewed (earlier flag out of date)');
    expect(sheet2Xml).toContain('Previously flagged stale cap');
    expect(sheet2Xml).toContain('Verbatim Citation Quote');
    expect(sheet2Xml).toContain('Confirmed with Delaware standard.');
    expect(sheet2Xml).toContain('Escalate one-sided cap.');
    expect(sheet2Xml).toContain('ollama:llama3.3');
  });
});
