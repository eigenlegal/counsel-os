import type {
  TabularCell,
  TabularCellVerificationStatus,
  TabularReviewStatus,
  TabularReviewTable,
  TabularRow,
} from '@counsel-os/contracts';
import { createZipArchive } from './zip';

const encoder = new TextEncoder();

export function formatVerificationStatusLabel(status: TabularCellVerificationStatus): string {
  switch (status) {
    case 'green':
      return 'GREEN';
    case 'needs_review':
      return 'NEEDS_REVIEW';
    case 'not_found':
      return 'NOT_FOUND';
    case 'error':
      return 'ERROR';
    case 'running':
      return 'RUNNING';
    case 'pending':
    default:
      return 'PENDING';
  }
}

export function formatReviewStatusLabel(status: TabularReviewStatus): string {
  switch (status) {
    case 'reviewed':
      return 'Reviewed';
    case 'flagged':
      return 'Flagged';
    case 'unreviewed':
    default:
      return 'Unreviewed';
  }
}

export function formatCellReviewStatusLabel(cell: TabularCell | undefined): string {
  const base = formatReviewStatusLabel(cell?.reviewStatus ?? 'unreviewed');
  if ((cell?.reviewStatus ?? 'unreviewed') === 'unreviewed' && cell?.priorReview) {
    const priorLabel = cell.priorReview.reviewStatus === 'flagged' ? 'flag' : 'review';
    return `Unreviewed (earlier ${priorLabel} out of date)`;
  }
  return base;
}

export function formatRowCoverageText(row: Pick<TabularRow, 'textStatus' | 'extractionNotes'>): string {
  const notes = row.extractionNotes ?? [];
  const specificNotes = notes.filter(n => !n.startsWith('Text extraction only.'));
  if (row.textStatus === 'partial') {
    const detail = (specificNotes.length > 0 ? specificNotes : notes).join(' | ');
    return detail ? `Partial: ${detail}` : 'Partial text coverage';
  }
  if (row.textStatus === 'unavailable') {
    const detail = notes.join(' | ');
    return detail ? `Unavailable: ${detail}` : 'Unavailable (no extractable text)';
  }
  if (row.textStatus === 'ready') {
    return specificNotes.length > 0 ? `Ready (${specificNotes.join(' | ')})` : 'Ready';
  }
  return notes.length > 0 ? notes.join(' | ') : '';
}

export function formatCellCitationsText(cell: TabularCell | undefined): string {
  if (!cell || cell.citations.length === 0) return '';
  return cell.citations
    .map(c => {
      const loc = c.location ? ` [${c.location}]` : '';
      const tag = c.matched ? '' : ' (unverified)';
      return `"${c.quote}"${loc}${tag}`;
    })
    .join(' | ');
}

/**
 * Neutralizes CSV formula-injection payloads (CWE-1236) from untrusted contract text
 * while leaving ordinary negative numbers (e.g. `-2500`) untouched.
 */
export function sanitizeSpreadsheetFormulaCell(raw: string): string {
  if (!raw) return '';
  const first = raw[0]!;
  if (first === '=' || first === '+' || first === '@' || first === '\t' || first === '\r') {
    return `'${raw}`;
  }
  if (first === '-' && !/^-\d+(?:[.,]\d+)?$/.test(raw.trim())) {
    return `'${raw}`;
  }
  return raw;
}

function escapeCsvField(raw: string): string {
  const safe = sanitizeSpreadsheetFormulaCell(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Builds RFC 4180 UTF-8 CSV rows (wide Summary Grid with value, verification, review, coverage, and citation quote). */
export function exportTabularReviewToCsv(table: TabularReviewTable): string {
  const headers: string[] = ['Document', 'Source File', 'Row Review Status', 'Document Coverage'];
  for (const col of table.columns) {
    headers.push(
      col.label,
      `${col.label} — Verification`,
      `${col.label} — Review`,
      `${col.label} — Citation Quote`,
    );
  }

  const lines: string[] = [headers.map(escapeCsvField).join(',')];

  for (const row of table.rows) {
    const fields: string[] = [
      row.docLabel,
      row.docPath,
      formatReviewStatusLabel(row.rowReviewStatus),
      formatRowCoverageText(row),
    ];
    for (const col of table.columns) {
      const cell = row.cells[col.id];
      const val =
        cell?.value ??
        (cell?.verificationStatus === 'not_found'
          ? 'Not found'
          : cell?.verificationStatus === 'error'
            ? `Error: ${cell.error ?? 'Extraction failed'}`
            : '');
      fields.push(
        val,
        formatVerificationStatusLabel(cell?.verificationStatus ?? 'pending'),
        formatCellReviewStatusLabel(cell),
        formatCellCitationsText(cell),
      );
    }
    lines.push(fields.map(escapeCsvField).join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}

// ── Pure-TS OOXML SpreadsheetML (.xlsx) Generator ──────────────────────────

/** Removes XML 1.0 illegal control characters and escapes entities. */
function escapeXml(raw: string): string {
  const clean = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function excelColumnRef(zeroBasedIndex: number): string {
  let n = zeroBasedIndex + 1;
  let ref = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    ref = String.fromCharCode(65 + rem) + ref;
    n = Math.floor((n - 1) / 26);
  }
  return ref;
}

/**
 * Style indices defined in `xl/styles.xml`:
 * 0 = default body (wrapped top-aligned)
 * 1 = header row (deep forest fill #1B4332, white bold text)
 * 2 = GREEN verified status (soft green fill #EDF5F0, dark green bold #1B4332)
 * 3 = NEEDS_REVIEW / ERROR status (soft amber fill #FDF7EC, warm brass bold #7C470B)
 * 4 = FLAGGED / danger status (soft red fill #FDF2F2, danger bold #9F2D2D)
 * 5 = NOT_FOUND / muted status (soft neutral fill #F1EEE7, muted #5F5A54)
 * 6 = bold document title cell
 */
interface StyledCell {
  value: string;
  style?: number;
}

function styleForVerification(status: TabularCellVerificationStatus): number {
  switch (status) {
    case 'green':
      return 2;
    case 'needs_review':
      return 3;
    case 'error':
      return 4;
    case 'not_found':
      return 5;
    default:
      return 0;
  }
}

function styleForReview(status: TabularReviewStatus): number {
  switch (status) {
    case 'reviewed':
      return 2;
    case 'flagged':
      return 4;
    default:
      return 0;
  }
}

function buildWorksheetXml(
  rows: readonly StyledCell[][],
  colWidths: readonly number[],
): string {
  const colsXml = colWidths
    .map(
      (w, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${Math.max(10, Math.min(w, 64))}" customWidth="1"/>`,
    )
    .join('');

  const rowsXml = rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellXml = cells
        .map((cell, cIdx) => {
          const ref = `${excelColumnRef(cIdx)}${rowNum}`;
          const styleAttr = cell.style ? ` s="${cell.style}"` : '';
          const escaped = escapeXml(sanitizeSpreadsheetFormulaCell(cell.value));
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escaped}</t></is></c>`;
        })
        .join('');
      const htAttr = rowNum === 1 ? ' ht="24" customHeight="1"' : '';
      return `<row r="${rowNum}"${htAttr}>${cellXml}</row>`;
    })
    .join('');

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
    '<sheetFormatPr defaultRowHeight="20"/>',
    `<cols>${colsXml}</cols>`,
    `<sheetData>${rowsXml}</sheetData>`,
    '</worksheet>',
  ].join('');
}

const STYLES_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
  '<fonts count="6">',
  '<font><sz val="11"/><color rgb="FF1C1917"/><name val="Calibri"/></font>',
  '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>',
  '<font><b/><sz val="11"/><color rgb="FF1B4332"/><name val="Calibri"/></font>',
  '<font><b/><sz val="11"/><color rgb="FF7C470B"/><name val="Calibri"/></font>',
  '<font><b/><sz val="11"/><color rgb="FF9F2D2D"/><name val="Calibri"/></font>',
  '<font><b/><sz val="11"/><color rgb="FF1C1917"/><name val="Calibri"/></font>',
  '</fonts>',
  '<fills count="7">',
  '<fill><patternFill patternType="none"/></fill>',
  '<fill><patternFill patternType="gray125"/></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FF1B4332"/><bgColor indexed="64"/></patternFill></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFEDF5F0"/><bgColor indexed="64"/></patternFill></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFDF7EC"/><bgColor indexed="64"/></patternFill></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFDF2F2"/><bgColor indexed="64"/></patternFill></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF1EEE7"/><bgColor indexed="64"/></patternFill></fill>',
  '</fills>',
  '<borders count="2">',
  '<border><left/><right/><top/><bottom/><diagonal/></border>',
  '<border>',
  '<left style="thin"><color rgb="FFE6E2D9"/></left>',
  '<right style="thin"><color rgb="FFE6E2D9"/></right>',
  '<top style="thin"><color rgb="FFE6E2D9"/></top>',
  '<bottom style="thin"><color rgb="FFE6E2D9"/></bottom>',
  '<diagonal/>',
  '</border>',
  '</borders>',
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
  '<cellXfs count="7">',
  // 0: default body
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  // 1: header
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>',
  // 2: GREEN
  '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  // 3: NEEDS_REVIEW
  '<xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  // 4: FLAGGED / ERROR
  '<xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  // 5: NOT_FOUND
  '<xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  // 6: Bold label
  '<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>',
  '</cellXfs>',
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
  '</styleSheet>',
].join('');

const CONTENT_TYPES_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '<Default Extension="xml" ContentType="application/xml"/>',
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
  '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
  '</Types>',
].join('');

const ROOT_RELS_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
  '</Relationships>',
].join('');

const WORKBOOK_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
  '<sheets>',
  '<sheet name="Summary Grid" sheetId="1" r:id="rId1"/>',
  '<sheet name="Citations &amp; Audit" sheetId="2" r:id="rId2"/>',
  '</sheets>',
  '</workbook>',
].join('');

const WORKBOOK_RELS_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>',
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  '</Relationships>',
].join('');

/**
 * Generates a valid, pure-TypeScript OOXML `.xlsx` workbook (zero native binaries)
 * containing two worksheets:
 * 1. `Summary Grid`: wide matrix with Value, Verification Status, Review Status, and Citation Quote per column
 * 2. `Citations & Audit`: normalized row-per-cell audit trail for partner review and downstream analysis
 */
export function exportTabularReviewToXlsx(table: TabularReviewTable): Uint8Array {
  // Sheet 1: Summary Grid
  const summaryHeaders: StyledCell[] = [
    { value: 'Document', style: 1 },
    { value: 'Source File', style: 1 },
    { value: 'Row Review Status', style: 1 },
    { value: 'Document Coverage', style: 1 },
  ];
  const summaryWidths: number[] = [28, 34, 18, 34];
  for (const col of table.columns) {
    summaryHeaders.push(
      { value: col.label, style: 1 },
      { value: `${col.label} — Verification`, style: 1 },
      { value: `${col.label} — Review`, style: 1 },
      { value: `${col.label} — Citation Quote`, style: 1 },
    );
    summaryWidths.push(30, 16, 18, 44);
  }

  const summaryRows: StyledCell[][] = [summaryHeaders];
  for (const row of table.rows) {
    const coverageStyle =
      row.textStatus === 'partial' ? 3 : row.textStatus === 'unavailable' ? 4 : 0;
    const cells: StyledCell[] = [
      { value: row.docLabel, style: 6 },
      { value: row.docPath },
      { value: formatReviewStatusLabel(row.rowReviewStatus), style: styleForReview(row.rowReviewStatus) },
      { value: formatRowCoverageText(row), ...(coverageStyle ? { style: coverageStyle } : {}) },
    ];
    for (const col of table.columns) {
      const cell = row.cells[col.id];
      const vStatus = cell?.verificationStatus ?? 'pending';
      const rStatus = cell?.reviewStatus ?? 'unreviewed';
      const reviewStyle =
        rStatus === 'unreviewed' && cell?.priorReview ? 3 : styleForReview(rStatus);
      const val =
        cell?.value ??
        (vStatus === 'not_found'
          ? 'Not found'
          : vStatus === 'error'
            ? `Error: ${cell?.error ?? 'Extraction failed'}`
            : '');
      cells.push(
        { value: val },
        { value: formatVerificationStatusLabel(vStatus), style: styleForVerification(vStatus) },
        { value: formatCellReviewStatusLabel(cell), style: reviewStyle },
        { value: formatCellCitationsText(cell) },
      );
    }
    summaryRows.push(cells);
  }

  // Sheet 2: Citations & Audit
  const auditHeaders: StyledCell[] = [
    'Document',
    'Source File',
    'Document Coverage',
    'Column',
    'Extracted Value',
    'Verification Status',
    'Review Status',
    'Review Note',
    'Confidence',
    'Verbatim Citation Quote',
    'Locator',
    'Grounding Details',
    'Model / Provider',
    'Updated At',
  ].map(value => ({ value, style: 1 }));
  const auditWidths = [26, 32, 32, 22, 34, 18, 22, 32, 12, 48, 22, 38, 22, 22];

  const auditRows: StyledCell[][] = [auditHeaders];
  for (const row of table.rows) {
    const coverageText = formatRowCoverageText(row);
    const coverageStyle =
      row.textStatus === 'partial' ? 3 : row.textStatus === 'unavailable' ? 4 : 0;
    for (const col of table.columns) {
      const cell = row.cells[col.id];
      const vStatus = cell?.verificationStatus ?? 'pending';
      const rStatus = cell?.reviewStatus ?? 'unreviewed';
      const reviewStyle =
        rStatus === 'unreviewed' && cell?.priorReview ? 3 : styleForReview(rStatus);
      const primaryQuote = cell?.citations[0]?.quote ?? '';
      const allQuotes =
        cell && cell.citations.length > 1
          ? formatCellCitationsText(cell)
          : primaryQuote;
      const locators = cell?.citations
        .map(c => c.location)
        .filter((l): l is string => Boolean(l))
        .join('; ') ?? '';
      const groundingDetails = cell?.grounding
        ? `${cell.grounding.groundedCount}/${cell.grounding.checkedCount} grounded${cell.grounding.reason ? ` — ${cell.grounding.reason}` : ''}`
        : cell?.error ?? '';
      const reviewNote =
        cell?.reviewNote ??
        (cell?.priorReview
          ? `[Outdated ${cell.priorReview.reviewStatus}] ${cell.priorReview.reason}${cell.priorReview.reviewNote ? ` Prior note: ${cell.priorReview.reviewNote}` : ''}`
          : '');

      auditRows.push([
        { value: row.docLabel, style: 6 },
        { value: row.docPath },
        { value: coverageText, ...(coverageStyle ? { style: coverageStyle } : {}) },
        { value: col.label },
        { value: cell?.value ?? (vStatus === 'not_found' ? 'Not found' : '') },
        { value: formatVerificationStatusLabel(vStatus), style: styleForVerification(vStatus) },
        { value: formatCellReviewStatusLabel(cell), style: reviewStyle },
        { value: reviewNote },
        { value: cell?.confidence ?? '' },
        { value: allQuotes },
        { value: locators },
        { value: groundingDetails },
        { value: cell?.providerId ?? '' },
        { value: cell?.updatedAt ?? '' },
      ]);
    }
  }

  return createZipArchive({
    '[Content_Types].xml': encoder.encode(CONTENT_TYPES_XML),
    '_rels/.rels': encoder.encode(ROOT_RELS_XML),
    'xl/workbook.xml': encoder.encode(WORKBOOK_XML),
    'xl/_rels/workbook.xml.rels': encoder.encode(WORKBOOK_RELS_XML),
    'xl/styles.xml': encoder.encode(STYLES_XML),
    'xl/worksheets/sheet1.xml': encoder.encode(buildWorksheetXml(summaryRows, summaryWidths)),
    'xl/worksheets/sheet2.xml': encoder.encode(buildWorksheetXml(auditRows, auditWidths)),
  });
}

/** Builds a clean export filename for a tabular review table. */
export function tabularExportFileName(table: Pick<TabularReviewTable, 'id' | 'title'>, format: 'csv' | 'xlsx'): string {
  const slug = table.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || table.id;
  return `${slug}-tabular-review.${format}`;
}
