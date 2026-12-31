import { describe, expect, test } from 'bun:test';
import { buildDocx, W_NS } from './docx/test/builder';
import { extractDocument, extractDocxForVerification } from './extract';
import { extractImage } from './images';

function buildMinimalPdf(stream: string, extraObjs: string[] = [], pageExtra = '', catExtra = ''): Uint8Array {
  const objs = [
    `<< /Type /Catalog /Pages 2 0 R ${catExtra} >>`,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> ${pageExtra} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...extraObjs,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((b, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets
    .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

describe('@counsel-os/documents extraction', () => {
  test('extracts .docx text and tracks warnings safely', async () => {
    const bytes = buildDocx({
      blocks: [
        { runs: ['Mutual Nondisclosure Agreement'] },
        { runs: ['Section 1. Confidentiality.'] },
      ],
    });
    const result = await extractDocument(bytes, 'docx');
    expect(result.textStatus).toBe('ready');
    expect(result.body).toContain('Mutual Nondisclosure Agreement');
    expect(result.body).toContain('Section 1. Confidentiality.');
  });

  test('walks w:customXml and w:sdt around table rows/cells and flags w:altChunk as partial', async () => {
    const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
    const wrapDoc = (body: string) =>
      buildDocx({
        blocks: [],
        rawParts: {
          'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
        },
      });

    const customXmlRes = await extractDocument(
      wrapDoc(`${para('Base term.')}<w:customXml w:element="clause">${para('Hidden customXml term.')}</w:customXml>`),
      'docx',
    );
    expect(customXmlRes.textStatus).toBe('ready');
    expect(customXmlRes.body).toContain('Hidden customXml term.');

    const sdtRowRes = await extractDocument(
      wrapDoc(
        `<w:tbl><w:tr><w:tc>${para('Header')}</w:tc></w:tr><w:sdt><w:sdtContent><w:tr><w:tc>${para('Hidden SDT row term.')}</w:tc></w:tr></w:sdtContent></w:sdt></w:tbl>`,
      ),
      'docx',
    );
    expect(sdtRowRes.textStatus).toBe('ready');
    expect(sdtRowRes.body).toContain('Hidden SDT row term.');

    const altChunkRes = await extractDocument(wrapDoc(`${para('Base term.')}<w:altChunk/>`), 'docx');
    expect(altChunkRes.textStatus).toBe('partial');
    expect(altChunkRes.extraction.notes.join(' ')).toMatch(/altChunk/i);
  });

  test('extractDocxForVerification returns clean accept-all text without comments and separates changes/comments', async () => {
    const mark = { author: 'Opposing Counsel', date: '2026-12-01T00:00:00Z' };
    const bytes = buildDocx({
      blocks: [
        { runs: [{ text: 'Liability is capped at 12 months of fees.', del: mark }] },
        {
          runs: [
            'Vendor accepts ',
            { text: 'limited', del: mark },
            { text: 'unlimited', ins: mark },
            ' liability for data loss.',
          ],
          comment: '1',
        },
      ],
      comments: [{ id: '1', author: 'Opposing Counsel', date: mark.date, text: 'We reject any cap at 12 months of fees.' }],
    });

    const verified = await extractDocxForVerification(bytes, 'msa.docx');
    expect(verified.hasUnresolvedChanges).toBe(true);
    expect(verified.unresolvedChangeElementCount).toBeGreaterThanOrEqual(3);
    expect(verified.commentCount).toBe(1);
    expect(verified.cleanText).toContain('Vendor accepts unlimited liability for data loss.');
    expect(verified.cleanText).not.toContain('12 months of fees');
    expect(verified.cleanText).not.toContain('{++');
    expect(verified.cleanText).not.toContain('{--');
    expect(verified.cleanText).not.toContain('{>>');
    expect(verified.redlines.changes.length).toBeGreaterThan(0);
    expect(verified.redlines.comments.length).toBe(1);
  });

  test('marks PDFs with form fields/annotations or large embedded images as partial while clean text PDF stays ready', async () => {
    const textStream = 'BT /F1 12 Tf 72 720 Td (Liability is capped at 12 months of fees.) Tj ET';
    const cleanPdf = buildMinimalPdf(textStream);
    const cleanRes = await extractDocument(cleanPdf, 'pdf');
    expect(cleanRes.textStatus).toBe('ready');

    const formPdf = buildMinimalPdf(
      textStream,
      [
        '<< /Type /Annot /Subtype /Widget /FT /Tx /T (special) /V (Vendor accepts unlimited liability.) /Rect [72 600 500 620] /P 3 0 R /DA (/F1 12 Tf 0 g) >>',
      ],
      '/Annots [6 0 R]',
      '/AcroForm << /Fields [6 0 R] /DR << /Font << /F1 5 0 R >> >> >>',
    );
    const formRes = await extractDocument(formPdf, 'pdf');
    expect(formRes.textStatus).toBe('partial');
    expect(formRes.extraction.notes.join(' ')).toMatch(/form fields|annotations/i);

    // Scanned-like page: tiny text ("Page 1") plus a large embedded Image XObject covering > 50% of page
    const imagePdf = buildMinimalPdf(
      'q 500 0 0 600 50 100 cm /Im1 Do Q BT /F1 10 Tf 300 30 Td (1) Tj ET',
      ['<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\x00\nendstream'],
      '',
      '',
    );
    // Attach /XObject << /Im1 6 0 R >> to page resources
    const imagePdfPatched = new TextEncoder().encode(
      new TextDecoder().decode(imagePdf).replace('/Font << /F1 5 0 R >>', '/Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >>'),
    );
    const imageRes = await extractDocument(imagePdfPatched, 'pdf');
    expect(imageRes.textStatus).toBe('partial');
    expect(imageRes.extraction.notes.join(' ')).toMatch(/images|scanned/i);
  });

  test('rejects invalid PDF bytes and malformed images cleanly', async () => {
    await expect(extractDocument(new TextEncoder().encode('not a pdf'), 'pdf')).rejects.toThrow('not a readable PDF');
    expect(() => extractImage(Buffer.from('not a png'), 'scan.png')).toThrow('not a supported static PNG');
  });
});
