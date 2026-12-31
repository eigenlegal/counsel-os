import { describe, expect, test } from 'bun:test';
import { buildDocx } from '../../documents/src/docx/test/builder';
import { ClientDecisionBrief, renderClientBriefPdf } from '@counsel-os/documents';
import { evaluateClientIntake } from './intake';

describe('Governed Client Intake Triage (Milestone D + Opus 5.6 C1/C2/H1/H2 regressions)', () => {
  test('C1: fails closed (UNABLE_TO_ASSESS) on empty, unreadable, unsupported binary, and non-contract files', async () => {
    const emptyDocx = buildDocx({ blocks: [{ runs: [''] }] });
    const cases: Array<{ path: string; bytes: Uint8Array }> = [
      { path: 'matters/m1/empty.docx', bytes: emptyDocx },
      { path: 'matters/m1/empty.txt', bytes: new TextEncoder().encode('   ') },
      { path: 'matters/m1/sheet.xlsx', bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]) },
      { path: 'matters/m1/legacy.doc', bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]) },
      {
        path: 'matters/m1/grocery.txt',
        bytes: new TextEncoder().encode('Shopping list for Saturday morning: milk, eggs, coffee beans, sourdough bread, apples, butter, spinach.'),
      },
    ];
    for (const c of cases) {
      const r = await evaluateClientIntake(c);
      expect(r.verdict).toBe('UNABLE_TO_ASSESS');
      expect(r.selfServiceAllowed).toBe(false);
    }
  });

  test('C2: detects escalation triggers inside wrapped PDF text identically to .docx', async () => {
    const wrappedBrief = ClientDecisionBrief.parse({
      title: 'Mutual NDA — Incoming Counterparty Draft',
      recommendation: 'Push back on key terms',
      dealSummary:
        'This Agreement grants receiving party unaided memory residual knowledge rights. Aggregate liability is capped at $5,000. Vendor is bound by a covenant not to compete. Agreement renews automatically unless notice is given ninety (90) days prior to expiration.',
    });
    const pdfBytes = renderClientBriefPdf(wrappedBrief);
    const res = await evaluateClientIntake({ path: 'matters/m1/Wrapped-NDA.pdf', bytes: pdfBytes });
    expect(res.verdict).toBe('RED');
    expect(res.redTriggers.some(t => t.id === 'residual-knowledge')).toBe(true);
    expect(res.redTriggers.some(t => t.id === 'micro-liability-cap')).toBe(true);
    expect(res.redTriggers.some(t => t.id === 'restrictive-commercial')).toBe(true);
    expect(res.yellowTriggers.some(t => t.id === 'long-auto-renewal-notice')).toBe(true);
  });

  test('H1: accurately flags real triggers AND avoids false positives on $1M+ caps, travel caps, and negated clauses', async () => {
    // True positives (must trigger RED or YELLOW)
    const positives: Array<{ text: string; expectedMin: 'RED' | 'YELLOW' }> = [
      { text: 'Agreement: Customer liability shall be uncapped for all claims under Section 4.', expectedMin: 'RED' },
      { text: 'Agreement: Liability shall be unlimited under this contract between the parties.', expectedMin: 'RED' },
      { text: 'Agreement: Aggregate liability under this contract shall not exceed $500.', expectedMin: 'RED' },
      { text: 'Agreement: Aggregate liability under this contract shall not exceed $10,000.', expectedMin: 'RED' },
      { text: 'Agreement: Total damages shall not exceed USD 5,000 for any claim.', expectedMin: 'RED' },
      { text: 'Agreement: Vendor shall be the sole and exclusive provider of services.', expectedMin: 'RED' },
      { text: 'Agreement: Supplier guarantees most favored pricing to Customer.', expectedMin: 'RED' },
      { text: 'Agreement: Provider may train its artificial intelligence models on Customer data.', expectedMin: 'RED' },
      { text: 'Agreement: Neither party may solicit for employment any personnel of the other party.', expectedMin: 'YELLOW' },
      { text: 'Agreement: Confidentiality obligations shall survive in perpetuity.', expectedMin: 'YELLOW' },
      { text: 'Agreement: Confidentiality obligations shall survive for five years after termination.', expectedMin: 'YELLOW' },
      { text: 'Agreement: Term renews automatically unless notice is given ninety (90) days prior.', expectedMin: 'YELLOW' },
    ];
    for (const p of positives) {
      const r = await evaluateClientIntake({ path: 'matters/m1/pos.txt', bytes: new TextEncoder().encode(p.text) });
      expect(r.verdict).toBe(p.expectedMin);
    }

    // False-positive traps (MUST stay GREEN with "No Listed Triggers Found"!)
    const safeContract = [
      'MUTUAL COMMERCIAL SERVICES AGREEMENT between Alpha Inc. and Beta Inc.',
      '1. Liability Cap. Aggregate liability shall not exceed $1,000,000 (or $5,000,000 for IP indemnity).',
      '2. Expenses. Travel expenses shall not exceed $5,000 per quarter without prior approval.',
      '3. Confidentiality. Neither party grants any residual knowledge rights. Obligations survive for three (3) years.',
      '4. Regulatory. Services are not subject to HIPAA. Neither party shall have unlimited liability.',
      '5. Competition. Nothing herein is a non-compete or restricts either party.',
    ].join('\n');
    const safeRes = await evaluateClientIntake({
      path: 'matters/m1/safe-msa.txt',
      bytes: new TextEncoder().encode(safeContract),
    });
    expect(safeRes.verdict).toBe('GREEN');
    expect(safeRes.disposition).toBe('No Listed Triggers Found');
    expect(safeRes.stakeholderHandoff).not.toContain('Cleared');
  });

  test('H2: parses curly quotes, unquoted bullets, numbered lists, sub-headings, and flags unparsed complex rules', async () => {
    const practice = [
      '# Your Practice',
      '',
      '## Red Lines & Escalation',
      '### Commercial',
      '1. Never accept “perpetual license” grants',
      '- Escalate source code escrow',
      '- Any multi-factor revenue sharing structure where customer bears third-party tax withholding risk across more than two foreign jurisdictions requires partner approval.',
    ].join('\n');

    const hitEscrow = await evaluateClientIntake({
      path: 'matters/m1/escrow.txt',
      bytes: new TextEncoder().encode(
        'SOFTWARE AGREEMENT between Alpha Inc. and Beta Inc. Vendor shall maintain a source code escrow deposit.',
      ),
      practiceText: practice,
    });
    expect(hitEscrow.verdict).toBe('RED');
    expect(hitEscrow.practiceRulesApplied).toBe(true);
    expect(hitEscrow.redTriggers.some(t => t.rule.toLowerCase().includes('source code escrow'))).toBe(true);

    const hitCurly = await evaluateClientIntake({
      path: 'matters/m1/perp.txt',
      bytes: new TextEncoder().encode(
        'SOFTWARE AGREEMENT between Alpha Inc. and Beta Inc. Licensor grants a perpetual license to the platform.',
      ),
      practiceText: practice,
    });
    expect(hitCurly.verdict).toBe('RED');
    expect(hitCurly.redTriggers.some(t => t.rule.toLowerCase().includes('perpetual license'))).toBe(true);

    // Complex prose rule that can't be deterministically matched prevents GREEN!
    const cleanDoc = await evaluateClientIntake({
      path: 'matters/m1/clean.txt',
      bytes: new TextEncoder().encode(
        'SOFTWARE AGREEMENT between Alpha Inc. and Beta Inc. Standard 3-year confidentiality and Delaware law.',
      ),
      practiceText: practice,
    });
    expect(cleanDoc.unparsedPracticeRules.length).toBe(1);
    expect(cleanDoc.verdict).toBe('YELLOW');
    expect(cleanDoc.selfServiceAllowed).toBe(false);
  });

  test('reports accurate digital-signature partial extraction wording instead of claiming scanned clauses', async () => {
    const stream =
      'BT /F1 12 Tf 72 720 Td (MUTUAL NONDISCLOSURE AGREEMENT between Alpha Inc. and Beta Inc. Governing law: Delaware. Term: 2 years.) Tj ET';
    const objs = [
      '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /SigFlags 3 >> >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      '<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [72 500 260 540] /P 3 0 R >>',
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

    const res = await evaluateClientIntake({
      path: 'matters/m1/signed-nda.pdf',
      bytes: new TextEncoder().encode(out),
    });
    expect(res.verdict).toBe('YELLOW');
    const partial = res.yellowTriggers.find(t => t.id === 'partial-extraction');
    expect(partial).toBeDefined();
    expect(partial?.plainEnglishExplanation).toMatch(/digital signature/i);
    expect(partial?.plainEnglishExplanation).not.toMatch(/scanned clauses/i);
  });
});
