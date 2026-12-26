import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  queryPortfolio,
  readMatterLedger,
  recordExecutedContract,
  subtractDaysFromIsoDate,
  sweepDocket,
  updateObligationStatus,
  WorkspaceStore,
} from './index';

describe('Executed Contract & Obligation Ledger + Docket Integration (Milestone C)', () => {
  let root: string;
  let workspace: WorkspaceStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-ledger-'));
    workspace = new WorkspaceStore(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('records executed contracts, auto-computes renewal notice cutoff, and feeds Deadlines & Docket', () => {
    expect(subtractDaysFromIsoDate('2027-06-30', 60)).toBe('2027-05-01');

    workspace.writeText('matters/acme-msa/matter.md', '# Acme MSA\n');
    workspace.writeText('matters/acme-msa/Acme-Clean.docx', 'fake-docx');

    const { record } = recordExecutedContract(workspace, 'acme-msa', {
      title: 'Acme Services MSA',
      counterparty: 'Acme Corp',
      documentType: 'MSA',
      executedPath: 'matters/acme-msa/Acme-Clean.docx',
      effectiveDate: '2026-07-01',
      expirationDate: '2027-06-30',
      autoRenew: true,
      renewalNoticeDays: 60,
      liabilityCap: '12 months of fees paid',
      governingLaw: 'Delaware',
      specialCommitments: ['Annual SOC 2 Type II report', '30-day breach notice'],
      obligations: [
        {
          id: 'ob-soc2',
          description: 'Deliver annual SOC 2 Type II report to Acme security team',
          dueDate: '2027-01-15',
          recurring: 'annually',
          owner: 'us',
          category: 'compliance',
          clauseRef: 'Section 7.4',
        },
      ],
    });

    expect(record.renewalNoticeDeadline).toBe('2027-05-01');
    expect(readMatterLedger(workspace, 'acme-msa').ledger.contracts).toHaveLength(1);

    // Docket sweep automatically includes the open obligation, renewal opt-out deadline, and expiration!
    const docket = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 60 });
    expect(docket.dueSoon.some(e => e.date === '2027-01-15' && e.action.includes('SOC 2'))).toBe(true);
    expect(docket.upcoming.some(e => e.date === '2027-05-01' && e.type === 'renewal')).toBe(true);
    expect(docket.upcoming.some(e => e.date === '2027-06-30' && e.type === 'expiration')).toBe(true);

    // Marking the obligation completed removes it from upcoming Docket alerts!
    updateObligationStatus(workspace, 'acme-msa', record.id, 'ob-soc2', 'completed');
    const docketAfter = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 60 });
    expect(docketAfter.dueSoon.some(e => e.action.includes('SOC 2'))).toBe(false);
  });

  test('rejects invalid dates and cross-matter executedPath references', () => {
    workspace.writeText('matters/alpha/matter.md', '# Alpha\n');
    workspace.writeText('matters/beta/Secret.docx', 'beta-doc');

    expect(() =>
      recordExecutedContract(workspace, 'alpha', {
        title: 'Bad Date MSA',
        counterparty: 'Alpha Inc',
        expirationDate: '2026-02-31',
      }),
    ).toThrow(/Invalid expirationDate/i);

    expect(() =>
      recordExecutedContract(workspace, 'alpha', {
        title: 'Cross Matter MSA',
        counterparty: 'Alpha Inc',
        executedPath: 'matters/beta/Secret.docx',
      }),
    ).toThrow(/must belong to matter/i);
  });

  test('queryPortfolio filters cleanly and strictly excludes local_only matters (case-insensitive)', () => {
    workspace.writeText('matters/acme-msa/matter.md', '# Acme\n');
    workspace.writeText('matters/Secret-MA/matter.md', '---\nlocality: local_only\n---\n');

    recordExecutedContract(workspace, 'acme-msa', {
      title: 'Acme MSA',
      counterparty: 'Acme Corp',
      documentType: 'MSA',
      autoRenew: true,
      renewalNoticeDeadline: '2027-05-01',
      liabilityCap: '12 months fees',
      governingLaw: 'Delaware',
      specialCommitments: ['MFN pricing'],
      obligations: [{ description: 'Quarterly review', dueDate: '2027-01-20', category: 'deliverable' }],
    });

    recordExecutedContract(workspace, 'Secret-MA', {
      title: 'Project Cobalt Acquisition',
      counterparty: 'Cobalt Holdings',
      documentType: 'Other',
      autoRenew: true,
      liabilityCap: 'TOPSECRET-UNCAPPED',
      governingLaw: 'Delaware',
      specialCommitments: ['TOPSECRET-MFN'],
    });

    // Cloud query excludes Secret-MA (even with different case!) and reports excludedMattersCount=1 with ZERO leaked text
    const res = queryPortfolio(workspace, {
      excludeMatterIds: new Set(['secret-ma']),
      autoRenew: true,
      keyword: 'MFN',
      asOfDate: '2026-12-26',
    });

    expect(res.excludedMattersCount).toBe(1);
    expect(res.contracts).toHaveLength(1);
    expect(res.contracts[0]!.counterparty).toBe('Acme Corp');
    expect(JSON.stringify(res)).not.toContain('TOPSECRET');
    expect(JSON.stringify(res)).not.toContain('Cobalt');

    // Docket sweep with excluded matter also omits Secret-MA
    const docket = sweepDocket(workspace, {
      asOfDate: '2026-12-26',
      excludeMatterIds: new Set(['secret-ma']),
    });
    expect(JSON.stringify(docket)).not.toContain('Cobalt');
  });
});
