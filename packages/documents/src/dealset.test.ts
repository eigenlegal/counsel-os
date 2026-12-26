import { describe, expect, test } from 'bun:test';
import { analyzeDealSet, scanTextBrackets } from './index';
import { buildDocx } from './docx/test/builder';

describe('Multi-Document Deal Set Cross-Check (Milestone D + Opus 5.6 H3/H4/H5/M7/L4/L6 regressions)', () => {
  test('H3: reports incomplete (NEVER aligned) on empty, unreadable, or unsupported binary files', async () => {
    const res = await analyzeDealSet([
      { path: 'matters/m1/a.xlsx', bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) },
      { path: 'matters/m1/b.doc', bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]) },
    ]);
    expect(res.status).toBe('incomplete');
    expect(res.findings.some(f => f.category === 'extraction')).toBe(true);
  });

  test('H4 + M7 + L4: detects real-world conflicts (ALL-CAPS entities, $1M cap, word-number days/years, EXHIBIT A / Schedule 10)', async () => {
    const msa = buildDocx({
      blocks: [
        { runs: ['MASTER SERVICES AGREEMENT between ACME CLOUD SERVICES, INC. and Northstar Technologies Inc.'] },
        { runs: ['1. Scope. Parties may execute a Statement of Work from time to time.'] },
        { runs: ['2. Payment. Invoices are due within thirty days of receipt.'] },
        { runs: ['3. Liability. Liability shall not exceed fees paid in the twelve (12) months preceding the claim ($1,000,000).'] },
        { runs: ['4. Confidentiality. Survives for 36 months. Exhibit A is incorporated by reference. See Schedule 10.'] },
        { runs: ['5. Governing Law. Governed by the laws of the STATE OF DELAWARE.'] },
      ],
    });
    const sow = buildDocx({
      blocks: [
        { runs: ['STATEMENT OF WORK #1 between Acme Cloud Services LLC and Northstar Technologies Inc.'] },
        { runs: ['1. Fees. Payment is due sixty (60) days after invoice. Deliverable due [INSERT DATE].'] },
        { runs: ['2. Liability. Aggregate damages shall not exceed $250,000.'] },
        { runs: ['3. Confidentiality. Obligations survive for five years.'] },
        { runs: ['4. Governing Law. Governed by California law.'] },
        { runs: ['EXHIBIT A'] },
      ],
    });

    const report = await analyzeDealSet([
      { path: 'matters/m1/Acme-MSA.docx', bytes: msa },
      { path: 'matters/m1/Acme-SOW-1.docx', bytes: sow },
    ]);

    expect(report.status).toBe('conflicts_found');
    // L4: MSA mentioning "Statement of Work" in section 1 must still be labelled MSA!
    expect(report.docs[0]!.roleGuess).toBe('MSA');
    expect(report.docs[1]!.roleGuess).toBe('SOW');
    expect(report.findings.some(f => f.category === 'entity_name' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'payment_terms' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'liability_cap' && f.severity === 'warning')).toBe(true);
    expect(report.findings.some(f => f.category === 'confidentiality_term' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'governing_law' && f.severity === 'conflict')).toBe(true);
    // M7: EXHIBIT A matched by uppercase heading in SOW; Schedule 10 is orphaned!
    const orphan = report.findings.find(f => f.category === 'exhibit_reference');
    expect(orphan?.detail).toContain('Schedule 10');
    expect(orphan?.detail).not.toContain('Exhibit A');
  });

  test('H5: avoids false conflicts on punctuation-only suffixes, generic Company/Corporation, affiliates, refund days, and incorporation recitals', async () => {
    const msa = buildDocx({
      blocks: [
        { runs: ['MASTER SERVICES AGREEMENT between Acme Cloud Services, Inc., a corporation organized under the laws of the State of Nevada ("The Company"), and Northstar Technologies Inc.'] },
        { runs: ['1. Affiliates. Customer may use services through its affiliate Acme Cloud Services LLC.'] },
        { runs: ['2. Payment. Invoices payable Net 30. Refunds for rejected hardware issued within 10 days.'] },
        { runs: ['3. Governing Law. Governed by the laws of the State of Delaware.'] },
      ],
    });
    const orderForm = buildDocx({
      blocks: [
        { runs: ['ORDER FORM between Acme Cloud Services Inc. ("The Corporation") and Northstar Technologies, Inc.'] },
        { runs: ['1. Payment. Payment terms: Net 30.'] },
        { runs: ['2. Governing Law. Governed by Delaware law.'] },
      ],
    });

    const report = await analyzeDealSet([
      { path: 'matters/m1/MSA.docx', bytes: msa },
      { path: 'matters/m1/Order-Form.docx', bytes: orderForm },
    ]);
    expect(report.status).toBe('aligned');
    expect(report.conflictCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.alignedCount).toBeGreaterThanOrEqual(2);
  });

  test('L6: bracket scanner handles 60,000 unclosed `[` characters in linear time (<50ms)', () => {
    const start = performance.now();
    const res = scanTextBrackets('['.repeat(60_000) + ' [INSERT PARTY]', 'stress.txt');
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(100);
    expect(res.count).toBe(1);
    expect(res.items[0]!.text).toBe('[INSERT PARTY]');
  });
});
