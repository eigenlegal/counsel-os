import { strToU8, zipSync } from 'fflate';

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function paragraphXml(text: string, opts: { bold?: boolean; sizeHalfPt?: number } = {}): string {
  const rPrParts: string[] = [];
  if (opts.bold) rPrParts.push('<w:b/>');
  if (opts.sizeHalfPt) rPrParts.push(`<w:sz w:val="${opts.sizeHalfPt}"/><w:szCs w:val="${opts.sizeHalfPt}"/>`);
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
  return `<w:p><w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

/**
 * Generates a valid, Word-compatible Sample Mutual NDA `.docx` binary for first-run
 * onboarding so lawyers can explore contract review, Mechanical QA, and native
 * tracked-changes redlining without uploading confidential client files.
 *
 * Represents Northstar Technologies Inc. reviewing a draft from Acme Innovations Inc.,
 * with cleanly defined terms so Mechanical QA reports zero false positives while
 * containing realistic substantive issues (5-year survival, residual-knowledge carveout,
 * one-way non-solicitation, $5,000 liability cap).
 */
export function createSampleMutualNdaDocx(): Uint8Array {
  const bodyParagraphs = [
    paragraphXml('MUTUAL NON-DISCLOSURE AGREEMENT (SAMPLE)', { bold: true, sizeHalfPt: 28 }),
    paragraphXml(
      'This Mutual Non-Disclosure Agreement ("Agreement") is entered into as of the Effective Date between Acme Innovations Inc. ("Acme") and Northstar Technologies Inc. ("Northstar") solely to evaluate a potential commercial partnership (the "Purpose"). Each party receiving Confidential Information is a "Receiving Party" and the disclosing party is a "Disclosing Party."',
    ),
    paragraphXml('1. Definition of Confidential Information.', { bold: true }),
    paragraphXml(
      '"Confidential Information" means any non-public technical, financial, product, or business information disclosed by a Disclosing Party to a Receiving Party for the Purpose, including oral disclosures even if not confirmed in writing.',
    ),
    paragraphXml('2. Confidentiality Obligations and Survival.', { bold: true }),
    paragraphXml(
      'Each Receiving Party shall protect the Disclosing Party\'s Confidential Information with the same degree of care it uses for its own confidential information. The obligations under this Agreement shall survive for a period of five (5) years following expiration or termination of this Agreement.',
    ),
    paragraphXml('3. Residual Knowledge.', { bold: true }),
    paragraphXml(
      'Notwithstanding anything to the contrary in Section 2, a Receiving Party may freely use and commercialize any ideas, concepts, know-how, or techniques retained in the unaided memory of its personnel who have had access to Confidential Information.',
    ),
    paragraphXml('4. Non-Solicitation.', { bold: true }),
    paragraphXml(
      'For twenty-four (24) months following the Effective Date, Northstar shall not directly or indirectly solicit or hire any employee or contractor of Acme.',
    ),
    paragraphXml('5. Limitation of Liability.', { bold: true }),
    paragraphXml(
      'IN NO EVENT SHALL ACME BE LIABLE FOR ANY DAMAGES EXCEEDING FIVE THOUSAND DOLLARS ($5,000), EVEN IN THE EVENT OF A BREACH OF SECTION 2.',
    ),
    paragraphXml('6. Governing Law.', { bold: true }),
    paragraphXml(
      'This Agreement shall be governed by and construed in accordance with the laws of the State of New York, without regard to conflict-of-laws rules.',
    ),
  ].join('');

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<w:body>${bodyParagraphs}<w:sectPr/></w:body></w:document>`;

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const docRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
  });
}
