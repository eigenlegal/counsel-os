import { describe, expect, test } from 'bun:test';
import { analyzeDealSet } from './index';
import { buildDocx } from './docx/test/builder';

describe('Multi-Document Deal Set Cross-Check (Milestone D)', () => {
  test('detects governing law, payment, liability cap, entity name, orphaned exhibit, and bracket conflicts across MSA + SOW + DPA', async () => {
    const msa = buildDocx({
      blocks: [
        { runs: ['MASTER SERVICES AGREEMENT between Acme Innovations Inc. and Northstar Technologies Inc.'] },
        { runs: ['1. Payment. Customer shall pay all undisputed invoices within Net 30 days.'] },
        { runs: ['2. Liability. Aggregate liability shall not exceed twelve (12) months of fees paid.'] },
        { runs: ['3. Confidentiality. Obligations survive for three (3) years. See Schedule C for SLA credits.'] },
        { runs: ['4. Governing Law. Governed by the laws of the State of Delaware.'] },
      ],
    });
    const sow = buildDocx({
      blocks: [
        { runs: ['STATEMENT OF WORK #1 between Acme Innovations LLC and Northstar Technologies Inc.'] },
        { runs: ['1. Fees. Payment terms are Net 60 from invoice date. Deliverable due [INSERT DATE].'] },
        { runs: ['2. Governing Law. Governed by the laws of the State of California.'] },
      ],
    });
    const dpa = buildDocx({
      blocks: [
        { runs: ['DATA PROCESSING ADDENDUM between Acme Innovations Inc. and Northstar Technologies Inc.'] },
        { runs: ['1. Liability. Data breach damages shall be uncapped with unlimited liability.'] },
        { runs: ['2. Confidentiality. Obligations survive for five (5) years.'] },
      ],
    });

    const report = await analyzeDealSet([
      { path: 'matters/m1/Acme-MSA.docx', bytes: msa },
      { path: 'matters/m1/Acme-SOW-1.docx', bytes: sow },
      { path: 'matters/m1/Acme-DPA.docx', bytes: dpa },
    ]);

    expect(report.documentCount).toBe(3);
    expect(report.status).toBe('conflicts_found');
    expect(report.findings.some(f => f.category === 'governing_law' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'payment_terms' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'liability_cap' && f.severity === 'warning')).toBe(true);
    expect(report.findings.some(f => f.category === 'confidentiality_term' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'entity_name' && f.severity === 'conflict')).toBe(true);
    expect(report.findings.some(f => f.category === 'exhibit_reference' && f.detail.includes('Schedule C'))).toBe(true);
    expect(report.findings.some(f => f.category === 'open_brackets')).toBe(true);
  });

  test('reports aligned status when MSA and Order Form match cleanly', async () => {
    const msa = buildDocx({
      blocks: [
        { runs: ['MASTER SERVICES AGREEMENT between Acme Innovations Inc. and Northstar Technologies Inc.'] },
        { runs: ['1. Payment. Net 30 days. Liability capped at 12 months of fees.'] },
        { runs: ['2. Governing Law. Governed by the laws of the State of Delaware.'] },
      ],
    });
    const orderForm = buildDocx({
      blocks: [
        { runs: ['ORDER FORM between Acme Innovations Inc. and Northstar Technologies Inc.'] },
        { runs: ['1. Payment. Net 30 days. Liability capped at 12 months of fees.'] },
        { runs: ['2. Governing Law. Governed by the laws of the State of Delaware.'] },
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
});
