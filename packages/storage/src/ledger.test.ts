import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  advanceIsoDateByRecurrence,
  queryPortfolio,
  readMatterLedger,
  recordExecutedContract,
  subtractDaysFromIsoDate,
  sweepDocket,
  updateContractStatus,
  updateObligationStatus,
  WorkspaceStore,
} from './index';

describe('Executed Contract & Obligation Ledger + Docket Integration (Milestone C + Opus 5.6 regressions)', () => {
  let root: string;
  let workspace: WorkspaceStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-ledger-'));
    workspace = new WorkspaceStore(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('H1 + H3: records executed contracts, rolls recurring obligations forward, and clears completed renewal & terminated contract alerts', () => {
    expect(subtractDaysFromIsoDate('2027-06-30', 60)).toBe('2027-05-01');
    expect(advanceIsoDateByRecurrence('2027-01-31', 'monthly')).toBe('2027-02-28');
    expect(advanceIsoDateByRecurrence('2027-01-15', 'annually')).toBe('2028-01-15');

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
        {
          id: 'ob-renew',
          description: 'Send auto-renewal opt-out notice if not renewing',
          dueDate: '2027-05-01',
          recurring: 'one_time',
          owner: 'us',
          category: 'renewal',
        },
      ],
    });

    expect(record.renewalNoticeDeadline).toBe('2027-05-01');
    expect(readMatterLedger(workspace, 'acme-msa').ledger.contracts).toHaveLength(1);

    // Docket sweep automatically includes open SOC 2 obligation, renewal obligation, and expiration
    const docket = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 60 });
    expect(docket.dueSoon.some(e => e.date === '2027-01-15' && e.action.includes('SOC 2'))).toBe(true);
    expect(docket.upcoming.some(e => e.date === '2027-05-01' && e.type === 'renewal')).toBe(true);
    expect(docket.upcoming.some(e => e.date === '2027-06-30' && e.type === 'expiration')).toBe(true);

    // H3: Completing an `annually` recurring obligation rolls it forward to 2028-01-15 instead of killing it!
    const rolled = updateObligationStatus(workspace, 'acme-msa', record.id, 'ob-soc2', 'completed');
    expect(rolled.rolledForwardTo).toBe('2028-01-15');
    const docketNextYear = sweepDocket(workspace, { asOfDate: '2027-12-26', windowDays: 60 });
    expect(docketNextYear.dueSoon.some(e => e.date === '2028-01-15' && e.action.includes('SOC 2'))).toBe(true);

    // H1: Completing a renewal obligation MUST NOT resurrect a synthetic auto-renewal alert for the same date!
    updateObligationStatus(workspace, 'acme-msa', record.id, 'ob-renew', 'completed');
    const docketAfterRenew = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 365 });
    expect(docketAfterRenew.dueSoon.some(e => e.date === '2027-05-01')).toBe(false);
    expect(docketAfterRenew.upcoming.some(e => e.date === '2027-05-01')).toBe(false);

    // H1: Marking contract terminated clears synthetic expiration alerts too!
    updateContractStatus(workspace, 'acme-msa', record.id, 'terminated');
    const docketAfterTerm = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 365 });
    expect(docketAfterTerm.upcoming.some(e => e.date === '2027-06-30' && e.type === 'expiration')).toBe(false);
  });

  test('H2: partial updates merge omitted fields, preserve obligation statuses, and avoid duplicate records', () => {
    workspace.writeText('matters/acme-msa/matter.md', '# Acme\n');

    const first = recordExecutedContract(workspace, 'acme-msa', {
      title: 'Acme MSA',
      counterparty: 'Acme Corp',
      documentType: 'MSA',
      effectiveDate: '2026-01-01',
      expirationDate: '2027-01-01',
      autoRenew: true,
      renewalNoticeDays: 30,
      liabilityCap: '12 months fees',
      obligations: [{ id: 'ob-1', description: 'Quarterly report', dueDate: '2026-06-01' }],
    });
    updateObligationStatus(workspace, 'acme-msa', first.record.id, 'ob-1', 'completed');

    // Update by id with ONLY governingLaw added -> must preserve cap, autoRenew, expiration, and obligations!
    const second = recordExecutedContract(workspace, 'acme-msa', {
      id: first.record.id,
      title: 'Acme MSA',
      counterparty: 'Acme Corp',
      governingLaw: 'New York',
    });
    expect(second.updatedExisting).toBe(true);
    expect(second.record.liabilityCap).toBe('12 months fees');
    expect(second.record.autoRenew).toBe(true);
    expect(second.record.governingLaw).toBe('New York');
    expect(second.record.obligations).toHaveLength(1);
    expect(second.record.obligations[0]!.status).toBe('completed');

    // Repeated call WITHOUT id for same title + counterparty updates in-place instead of creating a duplicate!
    const third = recordExecutedContract(workspace, 'acme-msa', {
      title: 'Acme MSA',
      counterparty: 'Acme Corp',
      paymentTerms: 'Net 30',
    });
    expect(third.updatedExisting).toBe(true);
    expect(third.record.id).toBe(first.record.id);
    expect(readMatterLedger(workspace, 'acme-msa').ledger.contracts).toHaveLength(1);
  });

  test('M8 + M9 + L2: rejects invalid dates, reversed dates, duplicate obligation IDs, cross-matter & directory executedPath', () => {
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
        title: 'Reversed Dates MSA',
        counterparty: 'Alpha Inc',
        effectiveDate: '2027-01-01',
        expirationDate: '2026-01-01',
      }),
    ).toThrow(/cannot be earlier/i);

    expect(() =>
      recordExecutedContract(workspace, 'alpha', {
        title: 'Dup Ob IDs MSA',
        counterparty: 'Alpha Inc',
        obligations: [
          { id: 'dup', description: 'First' },
          { id: 'dup', description: 'Second' },
        ],
      }),
    ).toThrow(/Duplicate obligation ID/i);

    expect(() =>
      recordExecutedContract(workspace, 'alpha', {
        title: 'Cross Matter MSA',
        counterparty: 'Alpha Inc',
        executedPath: 'matters/beta/Secret.docx',
      }),
    ).toThrow(/must belong to matter/i);

    // L2: Reject directory as executedPath
    expect(() =>
      recordExecutedContract(workspace, 'alpha', {
        title: 'Dir Path MSA',
        counterparty: 'Alpha Inc',
        executedPath: 'matters/alpha',
      }),
    ).toThrow(/directory/i);

    // M9: Warning when autoRenew enabled without expiration/renewal date
    const warnRes = recordExecutedContract(workspace, 'alpha', {
      title: 'Open-Ended AutoRenew',
      counterparty: 'Alpha Inc',
      autoRenew: true,
      renewalNoticeDays: 60,
    });
    expect(warnRes.warnings.length).toBeGreaterThan(0);
  });

  test('M4 + M6 + M7: dueWithinDays filters contracts & includes renewals, nested backups ignored, Unicode folders read, local_only excluded', () => {
    workspace.writeText('matters/acme-msa/matter.md', '# Acme\n');
    workspace.writeText('matters/far-future/matter.md', '# Far Future\n');
    workspace.writeText('matters/Secret-MA/matter.md', '---\nlocality: local_only\n---\n');
    workspace.writeText('matters/Acme™ Deal/matter.md', '# Unicode Folder\n');

    recordExecutedContract(workspace, 'acme-msa', {
      title: 'Acme MSA',
      counterparty: 'Acme Corp',
      documentType: 'MSA',
      expirationDate: '2027-03-15',
      autoRenew: true,
      renewalNoticeDays: 30, // notice due 2027-02-13 (within 90 days of 2026-12-26!)
      liabilityCap: '12 months fees',
      governingLaw: 'Delaware',
      specialCommitments: ['MFN pricing'],
    });

    // Nested backup copy MUST NOT duplicate Acme MSA (M6)
    workspace.writeText(
      'matters/acme-msa/backup/obligations.json',
      workspace.readText('matters/acme-msa/obligations.json'),
    );

    recordExecutedContract(workspace, 'far-future', {
      title: 'Far Future MSA',
      counterparty: 'Future Inc',
      documentType: 'MSA',
      expirationDate: '2030-01-01',
      autoRenew: false,
      obligations: [{ description: 'Distant obligation', dueDate: '2029-06-01', status: 'open' }],
    });

    // M7: Unicode folder name `Acme™ Deal` must be discovered and readable!
    recordExecutedContract(workspace, 'Acme™ Deal', {
      title: 'Unicode Trademark License',
      counterparty: 'Acme™ Holdings',
      documentType: 'Other',
      obligations: [{ description: 'Brand audit', dueDate: '2027-01-10', status: 'open' }],
    });

    recordExecutedContract(workspace, 'Secret-MA', {
      title: 'Project Cobalt Acquisition',
      counterparty: 'Cobalt Holdings',
      documentType: 'Other',
      autoRenew: true,
      liabilityCap: 'TOPSECRET-UNCAPPED',
      governingLaw: 'Delaware',
    });

    // M4: Querying dueWithinDays: 90 filters out Far Future, excludes Secret-MA, includes Acme renewal notice + Unicode audit!
    const quarterRes = queryPortfolio(workspace, {
      excludeMatterIds: new Set(['secret-ma']),
      dueWithinDays: 90,
      asOfDate: '2026-12-26',
    });

    expect(quarterRes.excludedMattersCount).toBe(1);
    expect(quarterRes.contracts.map(c => c.title).sort()).toEqual(['Acme MSA', 'Unicode Trademark License']);
    expect(quarterRes.matchingObligations.some(m => m.obligation.dueDate === '2027-02-13')).toBe(true);
    expect(quarterRes.matchingObligations.some(m => m.obligation.description === 'Brand audit')).toBe(true);
    expect(JSON.stringify(quarterRes)).not.toContain('TOPSECRET');
    expect(JSON.stringify(quarterRes)).not.toContain('Cobalt');

    // M6: Docket sweep does not duplicate entries from backup/obligations.json
    const docket = sweepDocket(workspace, { asOfDate: '2026-12-26', windowDays: 90, excludeMatterIds: new Set(['secret-ma']) });
    const acmeRenewalHits = docket.dueSoon.filter(e => e.date === '2027-02-13' && e.action.includes('Acme MSA'));
    expect(acmeRenewalHits).toHaveLength(1);
  });
});
