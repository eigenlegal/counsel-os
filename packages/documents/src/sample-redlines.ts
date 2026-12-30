import { strToU8, zipSync } from 'fflate';
import { applyRedlines, type RedlineItem } from './docx/redline';
import { openDocx } from './docx/package';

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

function createBaseDocx(paragraphs: Array<{ text: string; bold?: boolean; sizeHalfPt?: number }>): Uint8Array {
  const bodyParagraphs = paragraphs.map(p => paragraphXml(p.text, p)).join('');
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

function buildRedlinedDocx(
  paragraphs: Array<{ text: string; bold?: boolean; sizeHalfPt?: number }>,
  edits: RedlineItem[],
  now: Date,
): Uint8Array {
  const pkg = openDocx(createBaseDocx(paragraphs));
  applyRedlines(pkg, edits, { track: true, now });
  return pkg.save();
}

export interface SampleRedlineFile {
  name: string;
  agreementType: string;
  bytes: Uint8Array;
}

/**
 * Generates 5 purely synthetic redlined `.docx` agreements (3 SaaS MSAs, 1 Mutual NDA,
 * 1 DPA) using native OOXML tracked changes (`w:ins` / `w:del`) and comments.
 *
 * Includes multi-author edits ("Jordan Vance" as our counsel vs fictional counterparty
 * counsel), consistent multi-deal positions (12-month liability cap, 48-hour breach notice,
 * Delaware governing law), one intentional cross-deal conflict (24-month cap exception),
 * and one single-deal concession (EU-only residency) for deterministic testing and demos.
 */
export function createSampleRedlinePack(): SampleRedlineFile[] {
  const ourAuthor = 'Jordan Vance';

  const doc1 = buildRedlinedDocx(
    [
      { text: 'MASTER SUBSCRIPTION AGREEMENT (SYNTHETIC SAMPLE)', bold: true, sizeHalfPt: 26 },
      {
        text: 'This Master Subscription Agreement is entered into between Vertex Analytics Corp. ("Vendor") and Northstar Technologies Inc. ("Customer").',
      },
      { text: '5. Limitation of Liability.', bold: true },
      {
        text: 'Each party\'s aggregate liability under this Agreement shall not exceed the fees paid in the three (3) months preceding the claim, with no supercap exceptions.',
      },
      { text: '7. Security and Breach Notification.', bold: true },
      {
        text: 'Vendor will notify Customer of a confirmed security incident within a commercially reasonable time.',
      },
      { text: '11. Governing Law.', bold: true },
      {
        text: 'This Agreement shall be governed by the laws of the State of Texas.',
      },
    ],
    [
      {
        current: 'three (3) months preceding the claim, with no supercap exceptions.',
        proposed:
          'twelve (12) months preceding the claim, except that breaches of confidentiality and third-party IP indemnification shall be subject to a mutual 2x supercap.',
        author: ourAuthor,
        comment: 'Standard 12-month fee cap with mutual 2x supercap for confidentiality and IP indemnity.',
      },
      {
        current: 'within a commercially reasonable time.',
        proposed: 'without undue delay and in any event within forty-eight (48) hours of confirmation.',
        author: ourAuthor,
        comment: 'We require a firm 48-hour confirmed breach notification window.',
      },
      {
        current: 'the State of Texas.',
        proposed: 'the State of Delaware.',
        author: ourAuthor,
      },
      {
        current: 'Northstar Technologies Inc. ("Customer").',
        proposed: 'Northstar Technologies Inc. ("Customer") for internal business operations only.',
        author: 'Dana Mercer',
        comment: 'Vendor clarifying internal business use scope.',
      },
    ],
    new Date('2026-09-12T15:00:00Z'),
  );

  const doc2 = buildRedlinedDocx(
    [
      { text: 'CLOUD SERVICES MSA (SYNTHETIC SAMPLE)', bold: true, sizeHalfPt: 26 },
      {
        text: 'This Cloud Services Agreement is between Kestrel Data Systems LLC ("Provider") and Northstar Technologies Inc. ("Customer").',
      },
      { text: '6. Limitation of Liability.', bold: true },
      {
        text: 'Provider\'s total liability shall be capped at fees paid during the prior six (6) months.',
      },
      { text: '8. Data Security & Subprocessors.', bold: true },
      {
        text: 'Provider shall notify Customer of security breaches promptly and may appoint subprocessors without prior notice.',
      },
      { text: '12. Governing Law.', bold: true },
      {
        text: 'This Agreement is governed by the laws of the State of Nevada.',
      },
    ],
    [
      {
        current: 'during the prior six (6) months.',
        proposed:
          'during the prior twelve (12) months, with a mutual 2x supercap for confidentiality breaches and third-party IP infringement claims.',
        author: ourAuthor,
        comment: '12-month baseline cap + 2x mutual supercap is our standard.',
      },
      {
        current: 'promptly and may appoint subprocessors without prior notice.',
        proposed:
          'within forty-eight (48) hours of confirmation and must give at least thirty (30) days advance written notice before adding a new subprocessor.',
        author: ourAuthor,
        comment: 'Need 48h breach notice and 30-day subprocessor objection right.',
      },
      {
        current: 'the State of Nevada.',
        proposed: 'the State of Delaware.',
        author: ourAuthor,
      },
      {
        current: 'Kestrel Data Systems LLC ("Provider")',
        proposed: 'Kestrel Data Systems LLC and its affiliates ("Provider")',
        author: 'Samira Patel',
        comment: 'Provider affiliate clarification.',
      },
    ],
    new Date('2026-10-04T16:30:00Z'),
  );

  const doc3 = buildRedlinedDocx(
    [
      { text: 'ENTERPRISE PLATFORM MSA (SYNTHETIC SAMPLE)', bold: true, sizeHalfPt: 26 },
      {
        text: 'This Enterprise Platform Agreement is between Solstice Cloud Inc. ("Vendor") and Northstar Technologies Inc. ("Customer").',
      },
      { text: '5. Limitation of Liability.', bold: true },
      {
        text: 'Vendor liability under this Agreement is limited to fees paid in the preceding six (6) months.',
      },
      { text: '7. Security Incident Response.', bold: true },
      {
        text: 'Vendor will report confirmed data breaches within ten (10) business days.',
      },
      { text: '10. Governing Law.', bold: true },
      {
        text: 'This Agreement is governed by the laws of the State of Florida.',
      },
    ],
    [
      {
        current: 'fees paid in the preceding six (6) months.',
        proposed: 'fees paid in the preceding twenty-four (24) months for this mission-critical enterprise deployment.',
        author: ourAuthor,
        comment: 'Exception: required 24-month cap here because system handles regulated billing workflows.',
      },
      {
        current: 'within ten (10) business days.',
        proposed: 'within forty-eight (48) hours of confirmation.',
        author: ourAuthor,
        comment: 'Never accept 10 business days; 48 hours is mandatory.',
      },
      {
        current: 'the State of Florida.',
        proposed: 'the State of Delaware.',
        author: ourAuthor,
      },
      {
        current: 'Solstice Cloud Inc. ("Vendor")',
        proposed: 'Solstice Cloud Inc., a Delaware corporation ("Vendor")',
        author: 'Marcus Hale',
      },
    ],
    new Date('2026-11-01T14:00:00Z'),
  );

  const doc4 = buildRedlinedDocx(
    [
      { text: 'MUTUAL NON-DISCLOSURE AGREEMENT (SYNTHETIC SAMPLE)', bold: true, sizeHalfPt: 26 },
      {
        text: 'This Mutual NDA is entered into between Harbor Robotics Inc. ("Harbor") and Northstar Technologies Inc. ("Northstar").',
      },
      { text: '2. Confidentiality Survival.', bold: true },
      {
        text: 'Confidentiality obligations shall survive for seven (7) years from termination.',
      },
      { text: '3. Residuals.', bold: true },
      {
        text: 'Receiving Party may freely commercialize any ideas or know-how retained in unaided memory.',
      },
      { text: '4. Non-Solicitation.', bold: true },
      {
        text: 'Northstar shall not solicit any employee of Harbor for twenty-four (24) months.',
      },
    ],
    [
      {
        current: 'seven (7) years from termination.',
        proposed: 'three (3) years from disclosure, except that trade secrets remain protected for so long as they qualify as trade secrets under applicable law.',
        author: ourAuthor,
        comment: 'Standard 3-year survival plus statutory trade-secret protection.',
      },
      {
        current: 'Receiving Party may freely commercialize any ideas or know-how retained in unaided memory.',
        proposed: 'Nothing in this Agreement grants any right to use or commercialize Confidential Information under a residuals theory.',
        author: ourAuthor,
        comment: 'Red line: reject broad residual-knowledge carveouts.',
      },
      {
        current: 'Northstar shall not solicit any employee of Harbor for twenty-four (24) months.',
        proposed: 'Neither party is restricted from general recruiting or hiring under this NDA.',
        author: ourAuthor,
        comment: 'Strike one-way non-solicitation from NDAs.',
      },
      {
        current: 'Harbor Robotics Inc. ("Harbor")',
        proposed: 'Harbor Robotics Inc. ("Harbor", together with its subsidiaries)',
        author: 'Claire Bennett',
      },
    ],
    new Date('2026-11-18T11:20:00Z'),
  );

  const doc5 = buildRedlinedDocx(
    [
      { text: 'DATA PROCESSING ADDENDUM (SYNTHETIC SAMPLE)', bold: true, sizeHalfPt: 26 },
      {
        text: 'This Data Processing Addendum supplements the agreement between Meridian AI Ltd. ("Processor") and Northstar Technologies Inc. ("Controller").',
      },
      { text: '4. Security Incidents.', bold: true },
      {
        text: 'Processor will notify Controller of a personal data breach within five (5) business days.',
      },
      { text: '5. Subprocessors.', bold: true },
      {
        text: 'Processor may engage subprocessors with five (5) days notice via email.',
      },
      { text: '6. Data Residency.', bold: true },
      {
        text: 'Processor may host Customer Personal Data in any commercial cloud region worldwide.',
      },
    ],
    [
      {
        current: 'within five (5) business days.',
        proposed: 'without undue delay and within forty-eight (48) hours of becoming aware of a confirmed Personal Data Breach.',
        author: ourAuthor,
        comment: '48-hour breach notice aligns with our DPA baseline.',
      },
      {
        current: 'five (5) days notice via email.',
        proposed: 'thirty (30) days advance written notice and a reasonable opportunity to object.',
        author: ourAuthor,
        comment: 'Require 30-day advance notice for new subprocessors.',
      },
      {
        current: 'in any commercial cloud region worldwide.',
        proposed: 'exclusively within European Union data centers located in Frankfurt, Germany.',
        author: ourAuthor,
        comment: 'One-off client mandate for this German subsidiary pilot only.',
      },
      {
        current: 'Meridian AI Ltd. ("Processor")',
        proposed: 'Meridian AI Ltd. ("Processor") acting solely on documented instructions',
        author: 'Devon Brooks',
      },
    ],
    new Date('2026-12-05T17:45:00Z'),
  );

  return [
    { name: '01-vertex-saas-msa-redline.docx', agreementType: 'SaaS / MSA', bytes: doc1 },
    { name: '02-kestrel-cloud-msa-redline.docx', agreementType: 'SaaS / MSA', bytes: doc2 },
    { name: '03-solstice-platform-msa-redline.docx', agreementType: 'SaaS / MSA', bytes: doc3 },
    { name: '04-harbor-mutual-nda-redline.docx', agreementType: 'Mutual NDA', bytes: doc4 },
    { name: '05-meridian-dpa-redline.docx', agreementType: 'DPA', bytes: doc5 },
  ];
}
