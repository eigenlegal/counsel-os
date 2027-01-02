import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultKind } from '@counsel-os/contracts';
import { buildDocx } from '@counsel-os/documents/testing';
import { memoryStore, saveVaultManifest } from '@counsel-os/platform';
import {
  citeDocumentQuote,
  createStubSemanticExtractor,
  type CommercialDealExtraction,
  type CompanyAuditExtraction,
  type PersonalAuditExtraction,
  type SemanticExtractor,
} from '@counsel-os/processes';
import { startDaemon, type RunningDaemon } from './index';

async function rpc<T = unknown>(
  daemon: RunningDaemon,
  method: string,
  params?: unknown,
): Promise<{ ok: boolean; result?: T; code?: string; message?: string }> {
  const res = await fetch(`${daemon.url}/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
}

const activeDaemons: Array<{ daemon: RunningDaemon; root: string; home: string }> = [];

async function bootIsolatedVaultDaemon(opts: {
  id: string;
  name: string;
  kind: VaultKind;
  actorName: string;
  semanticExtractor?: SemanticExtractor;
}): Promise<{ daemon: RunningDaemon; root: string }> {
  const root = mkdtempSync(join(tmpdir(), `counsel-k4-rpc-${opts.kind}-`));
  const home = mkdtempSync(join(tmpdir(), `counsel-k4-rpc-home-${opts.kind}-`));
  saveVaultManifest(root, {
    version: 1,
    id: opts.id,
    name: opts.name,
    kind: opts.kind,
    principal: `${opts.name} Principal`,
    defaultLocality: 'standard',
    autonomyCeiling: 'L2',
    defaultActor: { name: opts.actorName, role: 'Counsel', jurisdiction: 'US-DE' },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  });
  const daemon = await startDaemon({
    workspaceRoot: root,
    port: 0,
    secrets: memoryStore(),
    env: { ...process.env, COUNSEL_OS_HOME: home },
    semanticExtractor: opts.semanticExtractor,
  });
  activeDaemons.push({ daemon, root, home });
  return { daemon, root };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const entry = activeDaemons.pop()!;
    await entry.daemon.stop();
    rmSync(entry.root, { recursive: true, force: true });
    rmSync(entry.home, { recursive: true, force: true });
  }
});

describe('Daemon K4/K5 Compiled Processes RPC (audit.company, deal.commercial, audit.personal)', () => {
  test('exposes all 3 LawPacks over process.list and executes full SemanticExtractor run -> L2 gate -> Disengagement telemetry across isolated company, client, and personal vaults', async () => {
    const companyExtractor = createStubSemanticExtractor({
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const doc = req.documents.find(d => d.sourceUri.endsWith('audit-pack.md'))!;
          return {
            governance: {
              charter: { status: 'executed', citation: citeDocumentQuote(doc, 'Certificate of Incorporation only.') },
              bylaws: { status: 'not_found' },
              boardConsents: { status: 'not_found', hasUnsignedConsent: false },
              capTable: { status: 'not_found', isExplicitlyStale: false },
              filingStatus: { isDelinquent: false },
              missingSignedCopies: [],
              filingDeadlines: [],
            },
            ipChain: {
              piiaStatus: 'missing_or_negated',
              presentTenseGrant: 'not_stated',
              partialCoverageDetails: [],
              missingSignatories: [
                {
                  description: 'Contractor PIIA missing',
                  citation: citeDocumentQuote(doc, 'Contractor PIIA missing.'),
                },
              ],
              priorInventionConflicts: [],
              citations: [citeDocumentQuote(doc, 'Contractor PIIA missing.')],
            },
            commercialContracts: {
              contracts: [
                {
                  factId: doc.factId,
                  sourceUri: doc.sourceUri,
                  hasLiabilityCap: false,
                  hasUncappedLiability: true,
                  hasMfnOrExclusivity: false,
                  hasChangeOfControlTrap: false,
                  hasAutoRenewal: true,
                  hasFixedTermOrNoAutoRenew: false,
                  expirationDates: [
                    { rawDateText: '2027-10-01', citation: citeDocumentQuote(doc, 'Expiration Date: 2027-10-01.') },
                  ],
                  noticeWindows: [],
                  unparsedRenewalNoticeClause: false,
                  riskCitations: [citeDocumentQuote(doc, 'Unlimited liability vendor contract.')],
                  termCitation: citeDocumentQuote(doc, 'Expiration Date: 2027-10-01.'),
                },
              ],
            },
            privacyDpa: {
              dpa: { status: 'missing_or_negated', citation: citeDocumentQuote(doc, 'Missing DPA.') },
              subprocessorDisclosure: { status: 'not_found' },
              breachNotice: { status: 'not_stated' },
              aiTrainingExposure: { permissiveTrainingOnCustomerData: false },
            },
          };
        },
      },
    });

    const clientExtractor = createStubSemanticExtractor({
      responses: {
        'deal.commercial.extract': (req): CommercialDealExtraction => {
          const doc = req.documents.find(d => d.sourceUri.endsWith('orbit-msa.docx'))!;
          return {
            agreementType: 'MSA',
            representedSideInferred: 'vendor',
            intakeVerdict: 'RED',
            checksEvaluated: 8,
            guardrailEvaluations: [],
            redTriggers: [
              {
                id: 'uncapped-liability',
                rule: 'Unlimited liability',
                explanation: 'Vendor accepts unlimited liability.',
                citation: citeDocumentQuote(doc, 'Vendor accepts unlimited liability.'),
              },
            ],
            yellowTriggers: [],
            practiceRulesApplied: false,
            practiceRulesCount: 0,
            assessmentLimitations: [],
            obligations: {
              hasGoverningLaw: true,
              governingLawCitation: citeDocumentQuote(doc, 'Governing Law: State of [INSERT STATE].'),
              hasLiabilityCap: false,
              hasAutoRenewal: true,
              expirationDates: [
                {
                  rawDateText: '2027-08-15',
                  noticeWindows: [
                    {
                      value: 60,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'renewal_opt_out',
                      obligatedParty: 'mutual',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(doc, '60 days prior written notice'),
                    },
                  ],
                  unparsedNoticeClause: false,
                  citation: citeDocumentQuote(doc, 'Expiration Date: 2027-08-15 with 60 days prior written notice.'),
                },
              ],
              effectiveDates: [],
              invoiceDates: [],
              paymentDueDates: [],
            },
            redlineProposals: [
              {
                current: 'unlimited liability',
                proposed: 'liability capped at twelve (12) months of fees paid or payable',
                mode: 'edit',
                rationale: 'Cap general liability at 12 months fees.',
                obligatedParty: 'vendor',
                isProtectiveNegation: false,
                benefitsCounterparty: false,
                citation: citeDocumentQuote(doc, 'Vendor accepts unlimited liability.'),
              },
            ],
          };
        },
      },
    });

    const personalExtractor = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const doc = req.documents.find(d => d.sourceUri.endsWith('equity-grant.md'))!;
          return {
            lease: { hasLeaseDoc: false, leaseEndDates: [], hasHabitabilityWaiver: false, citations: [] },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: 'Restricted Stock Grant',
                  grantRawDate: '2026-07-01',
                  vestingCommencementRawDate: '2026-07-01',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: true,
                  citation: citeDocumentQuote(doc, 'Restricted stock Grant Date: 2026-07-01.'),
                },
              ],
              section83bFilings: [],
              hasNonCompete: false,
              hasBroadIpAssignmentWithoutOutsideCarveout: false,
              citations: [citeDocumentQuote(doc, 'IRC § 83(b) election not filed yet.')],
            },
            insurance: { hasInsuranceDoc: false, lapsedPolicies: [], hasActiveUmbrella: false, policyExpirations: [], citations: [] },
            estate: {
              willOrTrust: { status: 'not_found' },
              durableFinancialPoa: { status: 'not_found' },
              advanceHealthcareDirective: { status: 'not_found' },
              beneficiaryDesignations: { status: 'not_found' },
            },
          };
        },
      },
    });

    const company = await bootIsolatedVaultDaemon({
      id: 'rpc-company',
      name: 'Synthetic Company Vault',
      kind: 'company',
      actorName: 'Morgan Vance',
      semanticExtractor: companyExtractor,
    });
    const client = await bootIsolatedVaultDaemon({
      id: 'rpc-client',
      name: 'Synthetic Client Vault',
      kind: 'client',
      actorName: 'Taylor Brooks',
      semanticExtractor: clientExtractor,
    });
    const personal = await bootIsolatedVaultDaemon({
      id: 'rpc-personal',
      name: 'Synthetic Personal Vault',
      kind: 'personal',
      actorName: 'Jamie Park',
      semanticExtractor: personalExtractor,
    });

    // 1. Verify process.list registers all 3 processes with supportedVaultKinds
    const listed = await rpc<{
      processes: Array<{ processId: string; supportedVaultKinds: VaultKind[] }>;
    }>(company.daemon, 'process.list', {});
    expect(listed.ok).toBe(true);
    const byId = new Map(listed.result!.processes.map(p => [p.processId, p]));
    expect(byId.get('audit.company')?.supportedVaultKinds).toEqual(['company']);
    expect(byId.get('deal.commercial')?.supportedVaultKinds).toEqual(['company', 'client']);
    expect(byId.get('audit.personal')?.supportedVaultKinds).toEqual(['personal']);

    // 2. Run audit.company in Company Vault and approve via process.approve
    const coMatter = company.daemon.engine.createMatter({ title: 'Data Room Audit' });
    company.daemon.engine.workspace.writeText(
      `matters/${coMatter.id}/audit-pack.md`,
      'Certificate of Incorporation only. Contractor PIIA missing. Unlimited liability vendor contract. Expiration Date: 2027-10-01. Missing DPA.',
    );
    const coRun = await rpc<{
      run: { runId: string; status: string; matrix: { summary: { failed: number } } };
      acts: Array<{ id: string; kind: string }>;
    }>(company.daemon, 'process.run', {
      processId: 'audit.company',
      matterId: coMatter.id,
    });
    expect(coRun.ok).toBe(true);
    expect(coRun.result!.run.status).toBe('awaiting_approval');
    expect(coRun.result!.run.matrix.summary.failed).toBe(4);
    expect(coRun.result!.acts.length).toBeGreaterThanOrEqual(2);

    const coApprove = await rpc<{ run: { status: string }; outcome: string }>(
      company.daemon,
      'process.approve',
      {
        runId: coRun.result!.run.runId,
        matterId: coMatter.id,
        decision: 'approve',
      },
    );
    expect(coApprove.ok).toBe(true);
    expect(coApprove.result!.run.status).toBe('completed');
    expect(coApprove.result!.outcome).toBe('accepted_as_is');

    // 3. Run deal.commercial in Client Vault on a synthetic .docx and log an edit Disengagement
    const clMatter = client.daemon.engine.createMatter({ title: 'SaaS MSA Review', counterparty: 'Orbit Systems' });
    client.daemon.engine.workspace.writeBytesExclusive(
      `matters/${clMatter.id}/originals/orbit-msa.docx`,
      buildDocx({
        blocks: [
          'ORBIT SAAS MSA',
          'Section 4. Liability: Vendor accepts unlimited liability.',
          'Section 7. Term: Expiration Date: 2027-08-15 with 60 days prior written notice.',
          'Section 9. Governing Law: State of [INSERT STATE].',
        ].map(p => ({ runs: [p] })),
      }),
    );
    const clRun = await rpc<{
      run: { runId: string; status: string };
      acts: Array<{ id: string; kind: string; artifactPaths: string[] }>;
    }>(client.daemon, 'process.run', {
      processId: 'deal.commercial',
      matterId: clMatter.id,
    });
    expect(clRun.ok).toBe(true);
    expect(clRun.result!.run.status).toBe('awaiting_approval');
    const memoAct = clRun.result!.acts.find(a => a.kind === 'commercial_deal_obligation_package')!;
    expect(memoAct).toBeDefined();

    const clEdit = await rpc<{ run: { status: string }; outcome: string }>(
      client.daemon,
      'process.approve',
      {
        runId: clRun.result!.run.runId,
        matterId: clMatter.id,
        actId: memoAct.id,
        decision: 'edit',
        editedContent: '# Edited Deal Package\nHold firm on 12-month fee cap.\n',
        disengagementCategory: 'commercial_posture',
      },
    );
    expect(clEdit.ok).toBe(true);
    expect(clEdit.result!.outcome).toBe('edited');

    const clRate = await rpc<{ totalJudgments: number; disengagements: number; per100Runs: number }>(
      client.daemon,
      'kernel.disengagementRate',
      { taskClass: 'process.deal.commercial' },
    );
    expect(clRate.ok).toBe(true);
    expect(clRate.result!.totalJudgments).toBe(1);
    expect(clRate.result!.disengagements).toBe(1);
    expect(clRate.result!.per100Runs).toBe(100);

    // 4. Run audit.personal in Personal Vault and verify fatal 83(b) Clock via kernel.clocks
    const peMatter = personal.daemon.engine.createMatter({ title: 'Personal Legal Checkup' });
    personal.daemon.engine.workspace.writeText(
      `matters/${peMatter.id}/equity-grant.md`,
      'Restricted stock Grant Date: 2026-07-01. IRC § 83(b) election not filed yet. Vesting Commencement Date: 2026-07-01.',
    );
    const peRun = await rpc<{ run: { runId: string; status: string } }>(
      personal.daemon,
      'process.run',
      {
        processId: 'audit.personal',
        matterId: peMatter.id,
      },
    );
    expect(peRun.ok).toBe(true);
    expect(peRun.result!.run.status).toBe('awaiting_approval');

    const peClocks = await rpc<{ clocks: Array<{ computedDeadline: string; consequenceSeverity: string }> }>(
      personal.daemon,
      'kernel.clocks',
      { matterId: peMatter.id },
    );
    expect(peClocks.ok).toBe(true);
    expect(peClocks.result!.clocks.some(c => c.consequenceSeverity === 'fatal' && c.computedDeadline === '2026-07-31')).toBe(true);

    // Verify Company Vault disengagement telemetry is isolated from Client Vault's edit
    const coRate = await rpc<{ disengagements: number; per100Runs: number }>(
      company.daemon,
      'kernel.disengagementRate',
      {},
    );
    expect(coRate.ok).toBe(true);
    expect(coRate.result!.disengagements).toBe(0);
    expect(coRate.result!.per100Runs).toBe(0);

    // 5. Verify process.run enforces supportedVaultKinds over RPC
    const badClientPersonal = await rpc(client.daemon, 'process.run', {
      processId: 'audit.personal',
      matterId: clMatter.id,
    });
    expect(badClientPersonal.ok).toBe(false);
    expect(badClientPersonal.message).toMatch(/not supported in "client" vault/i);

    const badPersonalCompany = await rpc(personal.daemon, 'process.run', {
      processId: 'audit.company',
      matterId: peMatter.id,
    });
    expect(badPersonalCompany.ok).toBe(false);
    expect(badPersonalCompany.message).toMatch(/not supported in "personal" vault/i);

    const badPersonalDeal = await rpc(personal.daemon, 'process.run', {
      processId: 'deal.commercial',
      matterId: peMatter.id,
    });
    expect(badPersonalDeal.ok).toBe(false);
    expect(badPersonalDeal.message).toMatch(/not supported in "personal" vault/i);
  });

  test('degrades honestly to warn (semantic_analysis_not_run) over RPC when daemon has no configured LLM provider', async () => {
    const offlineCompany = await bootIsolatedVaultDaemon({
      id: 'rpc-offline-company',
      name: 'Offline Company Vault',
      kind: 'company',
      actorName: 'Morgan Vance',
    });
    const matter = offlineCompany.daemon.engine.createMatter({ title: 'Offline Audit' });
    offlineCompany.daemon.engine.workspace.writeText(
      `matters/${matter.id}/records.md`,
      'Certificate of Incorporation filed 2024-01-01.',
    );
    const res = await rpc<{
      run: {
        status: string;
        matrix: {
          summary: { passed: number; warned: number };
          findings: Array<{ status: string; evidence?: Record<string, unknown> }>;
        };
      };
    }>(offlineCompany.daemon, 'process.run', {
      processId: 'audit.company',
      matterId: matter.id,
    });
    expect(res.ok).toBe(true);
    expect(res.result!.run.status).toBe('awaiting_approval');
    expect(res.result!.run.matrix.summary.passed).toBe(0);
    expect(res.result!.run.matrix.summary.warned).toBe(4);
    expect(
      res.result!.run.matrix.findings.every(
        f => f.evidence?.['semanticAnalysisStatus'] === 'semantic_analysis_not_run',
      ),
    ).toBe(true);
  });
});
