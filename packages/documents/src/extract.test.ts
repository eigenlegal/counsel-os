import { deflateSync } from 'node:zlib';
import { describe, expect, test } from 'bun:test';
import { buildDocx, W_NS } from './docx/test/builder';
import { extractDocument, extractDocxForVerification, extractPdfForVerification } from './extract';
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

  test('flags PDF markup annotations without contents, Form XObject images, and /Sig fields while keeping Link-only PDFs ready', async () => {
    const lines = ['Liability is capped at 12 months of fees.', 'Expiration Date: 2027-01-15.', 'Governing Law: Delaware.'];
    const txt = `BT /F1 12 Tf 72 720 Td ${lines.map(x => `(${x}) Tj 0 -20 Td`).join(' ')} ET`;
    const makeAnnotPdf = (subtype: string, more = '') =>
      buildMinimalPdf(
        txt,
        [`<< /Type /Annot /Subtype /${subtype} /Rect [72 716 320 734] /QuadPoints [72 734 320 734 72 716 320 716] /C [1 0 0] ${more} >>`],
        '/Annots [6 0 R]',
      );

    // Link-only PDF stays 'ready'
    const linkPdf = buildMinimalPdf(
      txt,
      ['<< /Type /Annot /Subtype /Link /Rect [72 660 200 676] /A << /S /URI /URI (https://example.invalid) >> >>'],
      '/Annots [6 0 R]',
    );
    expect((await extractDocument(linkPdf, 'pdf')).textStatus).toBe('ready');

    // Markup annotations without contents all produce 'partial'
    for (const [subtype, more] of [
      ['StrikeOut', ''],
      ['StrikeOut', '/T (Opposing Counsel)'],
      ['Redact', ''],
      ['Line', '/L [72 724 320 724]'],
      ['Highlight', ''],
    ] as const) {
      const pdfBytes = makeAnnotPdf(subtype, more);
      const doc = await extractDocument(pdfBytes, 'pdf');
      expect(doc.textStatus).toBe('partial');
      if (subtype === 'StrikeOut' || subtype === 'Redact') {
        const verified = await extractPdfForVerification(pdfBytes);
        expect(verified.struckOrRedactedItems.length).toBeGreaterThan(0);
        expect(verified.cleanText ?? '').not.toContain('12 months of fees');
        expect(verified.cleanText ?? '').toContain('Governing Law: Delaware.');
      }
    }

    // Image drawn inside Form XObject with scaling matrix is caught as 'partial'
    const imgData = deflateSync(Buffer.alloc(64 * 64, 0x55)).toString('latin1');
    const imgObj = `<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.length} >>\nstream\n${imgData}\nendstream`;
    const formStream = '/Im0 Do';
    const formObj = `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Matrix [612 0 0 600 0 0] /Resources << /XObject << /Im0 7 0 R >> >> /Length ${formStream.length} >>\nstream\n${formStream}\nendstream`;
    const formImgPdfRaw = buildMinimalPdf(`${txt}\nq /Fm Do Q`, [formObj, imgObj]);
    const formImgPdf = new Uint8Array(
      Buffer.from(
        Buffer.from(formImgPdfRaw).toString('latin1').replace('/Font << /F1 5 0 R >>', '/Font << /F1 5 0 R >> /XObject << /Fm 6 0 R >>'),
        'latin1',
      ),
    );
    const formImgRes = await extractDocument(formImgPdf, 'pdf');
    expect(formImgRes.textStatus).toBe('partial');
    expect(formImgRes.extraction.notes.join(' ')).toMatch(/images|scanned/i);

    // Digitally signed PDF (/Sig field) is 'partial' and notes digital signature fields (not scanned pages)
    const sigPdf = buildMinimalPdf(
      txt,
      ['<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [72 500 260 540] /P 3 0 R >>'],
      '/Annots [6 0 R]',
      '/AcroForm << /Fields [6 0 R] /SigFlags 3 >>',
    );
    const sigRes = await extractDocument(sigPdf, 'pdf');
    expect(sigRes.textStatus).toBe('partial');
    const specificSigNote = sigRes.extraction.notes.slice(1).join(' ');
    expect(specificSigNote).toMatch(/digital signature/i);
    expect(specificSigNote).not.toMatch(/scanned/i);
  });

  test('extractDocxForVerification excludes struck, hidden (direct & style-inherited), and cellDel text and flags inline m:oMath', async () => {
    const wrapDoc = (body: string, stylesXml?: string) =>
      buildDocx({
        blocks: [],
        rawParts: {
          'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${body}</w:body></w:document>`,
          ...(stylesXml ? { 'word/styles.xml': stylesXml } : {}),
        },
      });

    // Direct w:strike, w:dstrike, w:vanish
    const directDoc = wrapDoc(
      `<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t>Liability is capped at 12 months of fees.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:rPr><w:dstrike/></w:rPr><w:t>Double struck cap.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden cap clause.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Governing Law: Delaware.</w:t></w:r></w:p>`,
    );
    const directRes = await extractDocxForVerification(directDoc, 'direct.docx');
    expect(directRes.struckRunCount).toBe(2);
    expect(directRes.hiddenRunCount).toBe(1);
    expect(directRes.cleanText).not.toContain('12 months of fees');
    expect(directRes.cleanText).not.toContain('Double struck cap');
    expect(directRes.cleanText).not.toContain('Hidden cap clause');
    expect(directRes.cleanText).toContain('Governing Law: Delaware.');

    // Style-inherited w:strike & w:vanish through styles.xml
    const stylesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W_NS}">` +
      `<w:style w:type="paragraph" w:styleId="StruckClause"><w:rPr><w:strike/></w:rPr></w:style>` +
      `<w:style w:type="character" w:styleId="HiddenChar"><w:rPr><w:vanish/></w:rPr></w:style>` +
      `</w:styles>`;
    const styledDoc = wrapDoc(
      `<w:p><w:pPr><w:pStyle w:val="StruckClause"/></w:pPr><w:r><w:t>Liability is capped at 12 months of fees.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:rPr><w:rStyle w:val="HiddenChar"/></w:rPr><w:t>Secret hidden term.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Governing Law: Delaware.</w:t></w:r></w:p>`,
      stylesXml,
    );
    const styledRes = await extractDocxForVerification(styledDoc, 'styled.docx');
    expect(styledRes.struckRunCount).toBe(1);
    expect(styledRes.hiddenRunCount).toBe(1);
    expect(styledRes.cleanText).not.toContain('12 months of fees');
    expect(styledRes.cleanText).not.toContain('Secret hidden term');
    expect(styledRes.cleanText).toContain('Governing Law: Delaware.');

    // Tracked cell deletion (w:cellDel) excluded from cleanText and counted as unresolved change
    const cellDelDoc = wrapDoc(
      `<w:tbl><w:tr><w:tc><w:tcPr><w:cellDel w:id="1" w:author="Counsel"/></w:tcPr><w:p><w:r><w:t>Liability is capped at 12 months of fees.</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
        `<w:p><w:r><w:t>Governing Law: Delaware.</w:t></w:r></w:p>`,
    );
    const cellDelRes = await extractDocxForVerification(cellDelDoc, 'celldel.docx');
    expect(cellDelRes.hasUnresolvedChanges).toBe(true);
    expect(cellDelRes.cellChanges).toHaveLength(1);
    expect(cellDelRes.cleanText).not.toContain('12 months of fees');
    expect(cellDelRes.cleanText).toContain('Governing Law: Delaware.');

    // Inline m:oMath flags partial extraction
    const mathDoc = wrapDoc(
      `<w:p><w:r><w:t>Governing Law: Delaware.</w:t></w:r></w:p>` +
        `<w:p><m:oMath><m:r><m:t>Vendor accepts unlimited liability.</m:t></m:r></m:oMath></w:p>`,
    );
    const mathRes = await extractDocxForVerification(mathDoc, 'math.docx');
    expect(mathRes.document.textStatus).toBe('partial');
    expect(mathRes.document.extraction.notes.join(' ')).toMatch(/oMath/i);

    // Table-style w:strike and white text (w:color FFFFFF) are excluded; white text on dark shading is preserved
    const tblStyleXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W_NS}">` +
      `<w:style w:type="table" w:styleId="StruckTbl"><w:name w:val="StruckTbl"/><w:rPr><w:strike/></w:rPr></w:style>` +
      `</w:styles>`;
    const tblStrikeDoc = wrapDoc(
      `<w:tbl><w:tblPr><w:tblStyle w:val="StruckTbl"/></w:tblPr><w:tr><w:tc><w:p><w:r><w:t>Liability is capped at 12 months of fees.</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
        `<w:p><w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t>Hidden white clause.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:rPr><w:color w:val="FFFFFF"/><w:shd w:val="clear" w:fill="1B365D"/></w:rPr><w:t>Banner Header.</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Governing Law: Delaware.</w:t></w:r></w:p>`,
      tblStyleXml,
    );
    const tblStrikeRes = await extractDocxForVerification(tblStrikeDoc, 'tbl-strike.docx');
    expect(tblStrikeRes.struckRunCount).toBe(1);
    expect(tblStrikeRes.hiddenRunCount).toBe(1);
    expect(tblStrikeRes.cleanText).not.toContain('12 months of fees');
    expect(tblStrikeRes.cleanText).not.toContain('Hidden white clause');
    expect(tblStrikeRes.cleanText).toContain('Banner Header.');
    expect(tblStrikeRes.cleanText).toContain('Governing Law: Delaware.');

    // Unknown w:rPr extension element triggers partial extraction under run-property allow-list
    const unknownRprDoc = buildDocx({
      blocks: [],
      rawParts: {
        'word/document.xml':
          `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>` +
          `<w:p><w:r><w:rPr><w14:textFill/></w:rPr><w:t>Styled text.</w:t></w:r></w:p></w:body></w:document>`,
      },
    });
    const unknownRprRes = await extractDocxForVerification(unknownRprDoc, 'unknown-rpr.docx');
    expect(unknownRprRes.document.textStatus).toBe('partial');
    expect(unknownRprRes.document.extraction.notes.join(' ')).toMatch(/textFill/i);
  });

  test('extractPdfForVerification catches drawn strike lines/rects, invisible Tr3, and hidden OCG layers while keeping underline-only PDFs ready', async () => {
    const t = (s: string, y: number, pre = '') => `BT ${pre} /F1 12 Tf 72 ${y} Td (${s}) Tj ET\n`;
    const tail = t('Expiration Date: 2027-01-15.', 680) + t('Governing Law: Delaware.', 660);

    // 1. Drawn line strike (m/l/S) across middle band
    const lineStrikePdf = buildMinimalPdf(
      `${t('Liability is capped at 12 months of fees.', 720)}${tail}1 0 0 RG 1 w 72 724 m 300 724 l S\n`,
    );
    const lineStrikeRes = await extractPdfForVerification(lineStrikePdf);
    expect(lineStrikeRes.document.textStatus).toBe('partial');
    expect(lineStrikeRes.struckOrRedactedItems.some(i => i.subtype === 'DrawnStrike')).toBe(true);
    expect(lineStrikeRes.cleanText ?? '').not.toContain('12 months of fees');
    expect(lineStrikeRes.cleanText ?? '').toContain('Governing Law: Delaware.');

    // 2. Drawn filled rectangle strike (re/f) across middle band + underlined insertion
    const rectStrikePdf = buildMinimalPdf(
      `1 0 0 rg ${t('Liability is capped at 12 months of fees.', 720)}72 723.5 228 0.8 re f\n` +
        `0 0 1 rg ${t('Liability is not limited.', 700)}72 698 130 0.8 re f\n0 g ${tail}`,
    );
    const rectStrikeRes = await extractPdfForVerification(rectStrikePdf);
    expect(rectStrikeRes.document.textStatus).toBe('partial');
    expect(rectStrikeRes.struckOrRedactedItems.some(i => i.subtype === 'DrawnStrike')).toBe(true);
    expect(rectStrikeRes.cleanText ?? '').not.toContain('12 months of fees');
    expect(rectStrikeRes.cleanText ?? '').toContain('Liability is not limited.');

    // 3. Underline-only control (thin bar below baseline, y = 718 vs ty = 720) stays 'ready'
    const underlineControlPdf = buildMinimalPdf(
      `${t('Liability is capped at 12 months of fees.', 720)}72 718 228 0.8 re f\n${tail}`,
    );
    const underlineRes = await extractPdfForVerification(underlineControlPdf);
    expect(underlineRes.document.textStatus).toBe('ready');
    expect(underlineRes.struckOrRedactedItems).toHaveLength(0);
    expect(underlineRes.cleanText ?? '').toContain('12 months of fees');

    // 4. Invisible text rendering mode (3 Tr)
    const tr3Pdf = buildMinimalPdf(
      `q ${t('Liability is capped at 12 months of fees.', 720, '3 Tr')} Q\n${tail}`,
    );
    const tr3Res = await extractPdfForVerification(tr3Pdf);
    expect(tr3Res.document.textStatus).toBe('partial');
    expect(tr3Res.struckOrRedactedItems.some(i => i.subtype === 'InvisibleText')).toBe(true);
    expect(tr3Res.cleanText ?? '').not.toContain('12 months of fees');
    expect(tr3Res.cleanText ?? '').toContain('Governing Law: Delaware.');

    // 5. Optional Content Group (OCG) layer set to OFF
    const makeOcgPdf = (st: string) => {
      const o = [
        '<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >> >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /Properties << /Lyr 6 0 R >> >> >>',
        `<< /Length ${st.length} >>\nstream\n${st}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Type /OCG /Name (Draft) >>',
      ];
      let out = '%PDF-1.5\n';
      const off: number[] = [];
      o.forEach((b, i) => {
        off.push(out.length);
        out += `${i + 1} 0 obj\n${b}\nendobj\n`;
      });
      const x = out.length;
      out += `xref\n0 ${o.length + 1}\n0000000000 65535 f \n${off
        .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
        .join('')}trailer\n<< /Size ${o.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
      return new TextEncoder().encode(out);
    };
    const ocgPdf = makeOcgPdf(`/OC /Lyr BDC ${t('Liability is capped at 12 months of fees.', 720)} EMC\n${tail}`);
    const ocgRes = await extractPdfForVerification(ocgPdf);
    expect(ocgRes.document.textStatus).toBe('partial');
    expect(ocgRes.struckOrRedactedItems.some(i => i.subtype === 'HiddenLayer')).toBe(true);
    expect(ocgRes.cleanText ?? '').not.toContain('12 months of fees');
    expect(ocgRes.cleanText ?? '').toContain('Governing Law: Delaware.');
  });

  test('rejects invalid PDF bytes and malformed images cleanly', async () => {
    await expect(extractDocument(new TextEncoder().encode('not a pdf'), 'pdf')).rejects.toThrow('not a readable PDF');
    expect(() => extractImage(Buffer.from('not a png'), 'scan.png')).toThrow('not a supported static PNG');
  });
});
