import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyCeiling, MatterLocality, VaultKind, VaultManifest } from '@counsel-os/contracts';
import { applyRedlines, extractRedlines, openDocx, paragraphViews } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import {
  buildGroundedRedlineOps,
  citeDocumentQuote,
  createDefaultProcessRegistries,
  createStubSemanticExtractor,
  ProcessRunner,
  type CommercialDealExtraction,
  type CompanyAuditExtraction,
  type PersonalAuditExtraction,
  type SemanticDocumentInput,
  type SemanticExtractor,
} from './index';
import {
  computeNoticeDeadlineIso,
  parseDateToIso,
  resolveExtractedNoticeWindows,
} from './lawpacks/shared';

interface IsolatedVaultHarness {
  root: string;
  workspace: WorkspaceStore;
  kernel: KernelStore;
  runner: ProcessRunner;
  manifest: VaultManifest;
  cleanup: () => void;
}

const harnesses: IsolatedVaultHarness[] = [];

function createIsolatedVault(opts: {
  id: string;
  name: string;
  kind: VaultKind;
  principal: string;
  actorName: string;
  actorRole: string;
  locality?: MatterLocality;
  autonomyCeiling?: AutonomyCeiling;
  semanticExtractor?: SemanticExtractor;
}): IsolatedVaultHarness {
  const root = mkdtempSync(join(tmpdir(), `counsel-k5-${opts.kind}-`));
  const manifest: VaultManifest = {
    version: 1,
    id: opts.id,
    name: opts.name,
    kind: opts.kind,
    principal: opts.principal,
    defaultLocality: opts.locality ?? 'standard',
    autonomyCeiling: opts.autonomyCeiling ?? 'L2',
    defaultActor: {
      name: opts.actorName,
      role: opts.actorRole,
      jurisdiction: 'US-DE',
    },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  };
  saveVaultManifest(root, manifest);
  const workspace = new WorkspaceStore(root);
  workspace.ensureLayout();
  const kernel = new KernelStore(workspace);
  kernel.ensureVaultActor(manifest);
  const registries = createDefaultProcessRegistries();
  const runner = new ProcessRunner({
    workspace,
    kernel,
    lawPacks: registries.lawPacks,
    partnerConnectors: registries.partnerConnectors,
    vaultManifest: manifest,
    semanticExtractor: opts.semanticExtractor,
    now: () => new Date('2026-06-15T12:00:00.000Z'),
  });
  const harness: IsolatedVaultHarness = {
    root,
    workspace,
    kernel,
    runner,
    manifest,
    cleanup: () => {
      kernel.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

function findDoc(docs: readonly SemanticDocumentInput[], suffix: string): SemanticDocumentInput {
  const hit = docs.find(d => d.sourceUri.endsWith(suffix));
  if (!hit) throw new Error(`Missing test doc ending with "${suffix}"`);
  return hit;
}

afterEach(() => {
  while (harnesses.length > 0) {
    harnesses.pop()!.cleanup();
  }
});

describe('K4/K5 Compiled Processes (audit.company, deal.commercial, audit.personal) via SemanticExtractor + Deterministic Kernel', () => {
  test('1. audit.company (Company Vault, local_only): detects governance, PIIA/IP, commercial, and privacy/DPA gaps, computes Clocks deterministically, emits 3 Remediation Acts, and tracks L2 Disengagements', async () => {
    const stub = createStubSemanticExtractor({
      modelLocality: 'local',
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const govDoc = findDoc(req.documents, '01-governance.md');
          const ipDoc = findDoc(req.documents, '02-ip-roster.md');
          const msaDoc = findDoc(req.documents, '03-vendor-msa.md');
          const privDoc = findDoc(req.documents, '04-privacy-notes.md');
          return {
            governance: {
              charter: {
                status: 'executed',
                citation: citeDocumentQuote(govDoc, 'Certificate of Incorporation filed in Delaware on 2024-03-01.'),
              },
              bylaws: { status: 'not_found' },
              boardConsents: {
                status: 'missing_or_negated',
                hasUnsignedConsent: true,
                citation: citeDocumentQuote(govDoc, 'Board Consent: unsigned draft only for 2026 option grants.'),
              },
              capTable: { status: 'not_found', isExplicitlyStale: false },
              filingStatus: {
                isDelinquent: true,
                summary: 'Past due on foreign qualification filing',
                citation: citeDocumentQuote(govDoc, 'Status: Past due on foreign qualification filing.'),
              },
              missingSignedCopies: [],
              filingDeadlines: [
                {
                  rawDateText: '2027-03-01',
                  description: 'Annual report filing due',
                  citation: citeDocumentQuote(govDoc, 'Annual Report Due: 2027-03-01'),
                },
              ],
            },
            ipChain: {
              piiaStatus: 'partial_coverage',
              presentTenseGrant: 'future_tense_only',
              partialCoverageDetails: [
                {
                  description: 'Contractor B missing signed PIIA',
                  citation: citeDocumentQuote(ipDoc, 'Contractor B (Core Firmware): missing PIIA / unsigned contractor IP assignment.'),
                },
              ],
              missingSignatories: [
                {
                  description: 'Contractor B (Core Firmware)',
                  citation: citeDocumentQuote(ipDoc, 'Contractor B (Core Firmware): missing PIIA / unsigned contractor IP assignment.'),
                },
              ],
              priorInventionConflicts: [],
              citations: [
                citeDocumentQuote(ipDoc, 'Founder A: signed PIIA — contributor agrees to assign future inventions.'),
              ],
            },
            commercialContracts: {
              contracts: [
                {
                  factId: msaDoc.factId,
                  sourceUri: msaDoc.sourceUri,
                  title: 'Synthetic Cloud Vendor MSA',
                  hasLiabilityCap: false,
                  hasUncappedLiability: true,
                  hasMfnOrExclusivity: true,
                  hasChangeOfControlTrap: false,
                  hasAutoRenewal: true,
                  hasFixedTermOrNoAutoRenew: false,
                  expirationDates: [
                    {
                      rawDateText: '2027-08-31',
                      citation: citeDocumentQuote(msaDoc, 'Auto-renews on 2027-08-31'),
                    },
                  ],
                  noticeWindows: [
                    {
                      value: 60,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'renewal_opt_out',
                      obligatedParty: 'mutual',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(msaDoc, '60 days prior written notice'),
                    },
                  ],
                  unparsedRenewalNoticeClause: false,
                  riskCitations: [
                    citeDocumentQuote(msaDoc, 'Company assumes unlimited liability for data claims.'),
                    citeDocumentQuote(msaDoc, 'Customer receives most-favored-nation (MFN) pricing.'),
                  ],
                  termCitation: citeDocumentQuote(
                    msaDoc,
                    'Auto-renews on 2027-08-31 unless 60 days prior written notice is delivered.',
                  ),
                },
              ],
            },
            privacyDpa: {
              dpa: {
                status: 'missing_or_negated',
                citation: citeDocumentQuote(privDoc, 'DPA: missing — no executed DPA with analytics vendor.'),
              },
              subprocessorDisclosure: { status: 'not_found' },
              breachNotice: {
                status: 'contractual_commitment',
                hours: 360, // 15 days -> deterministic kernel check > 72h fails!
                citation: citeDocumentQuote(privDoc, 'Security incident notice window: 15 days after confirmation.'),
              },
              aiTrainingExposure: {
                permissiveTrainingOnCustomerData: true,
                citation: citeDocumentQuote(privDoc, 'Vendor may use customer data to train AI models under standard terms.'),
              },
            },
          };
        },
      },
    });

    const companyVault = createIsolatedVault({
      id: 'synth-co-vault',
      name: 'Synthetic Meridian Corp Vault',
      kind: 'company',
      principal: 'Meridian Synthetic Robotics Inc.',
      actorName: 'Avery Morales',
      actorRole: 'General Counsel',
      locality: 'local_only',
      autonomyCeiling: 'L2',
      semanticExtractor: stub,
    });

    companyVault.workspace.writeText(
      'matters/m-series-a-audit/matter.md',
      '---\ntitle: Series A Legal Audit\nlocality: local_only\ninteraction_mode: working\n---\n',
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/01-governance.md',
      [
        '# Corporate Governance Summary',
        'Certificate of Incorporation filed in Delaware on 2024-03-01.',
        'Board Consent: unsigned draft only for 2026 option grants.',
        'Annual Report Due: 2027-03-01',
        'Status: Past due on foreign qualification filing.',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/02-ip-roster.md',
      [
        '# PIIA & IP Assignment Roster',
        'Founder A: signed PIIA — contributor agrees to assign future inventions.',
        'Contractor B (Core Firmware): missing PIIA / unsigned contractor IP assignment.',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/03-vendor-msa.md',
      [
        '# Synthetic Cloud Vendor MSA',
        'Section 7. Liability: Company assumes unlimited liability for data claims.',
        'Section 9. Pricing: Customer receives most-favored-nation (MFN) pricing.',
        'Section 10. Term: Auto-renews on 2027-08-31 unless 60 days prior written notice is delivered.',
        'Section 12. Governing Law: State of [INSERT STATE].',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/04-privacy-notes.md',
      [
        '# Privacy & Data Processing Notes',
        'DPA: missing — no executed DPA with analytics vendor.',
        'Vendor may use customer data to train AI models under standard terms.',
        'Security incident notice window: 15 days after confirmation.',
      ].join('\n'),
    );

    const view = await companyVault.runner.run({
      processId: 'audit.company',
      matterId: 'm-series-a-audit',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix).not.toBeNull();
    expect(view.run.matrix!.summary.failed).toBe(4);
    expect(view.run.matrix!.summary.blockingFailures).toBe(4);

    for (const finding of view.run.matrix!.findings) {
      expect(finding.factIds.length).toBeGreaterThan(0);
      expect(finding.normIds.length).toBe(1);
      expect(finding.provenanceReceiptHash).toMatch(/^[0-9a-f]{64}$/);
      expect(finding.remediationActs.length).toBeGreaterThan(0);
    }

    // Kernel Positions & Clocks compiled deterministically (2027-08-31 - 60d = 2027-07-02; 2027-03-01 - 15d = 2027-02-14)
    const positions = companyVault.kernel.listPositions({ matterId: 'm-series-a-audit' });
    expect(positions.length).toBe(4);
    const clocks = companyVault.kernel.listClocks({ matterId: 'm-series-a-audit' });
    expect(clocks.some(c => c.computedDeadline === '2027-07-02' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2027-02-14' && c.consequenceSeverity === 'penalty')).toBe(true);
    // Every clock derived from document text MUST have dateConfirmed === false
    for (const clk of clocks) {
      expect(clk.metadata?.['dateConfirmed']).toBe(false);
    }

    // 3 draft Remediation Acts emitted
    expect(view.acts.length).toBe(3);
    const planAct = view.acts.find(a => a.kind === 'company_audit_remediation_plan')!;
    const ipAct = view.acts.find(a => a.kind === 'ip_chain_remediation_draft')!;
    const govAct = view.acts.find(a => a.kind === 'governance_consent_draft')!;
    expect(planAct).toBeDefined();
    expect(ipAct).toBeDefined();
    expect(govAct).toBeDefined();

    // Decide L2 gate per-act: edit plan (Disengagement), approve IP pack, reject consent
    const editRes = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'edit',
      actId: planAct.id,
      editedContent: '# Revised Company Audit Remediation Plan\nPrioritize Contractor B IP assignment before Series A term sheet.\n',
      disengagementCategory: 'commercial_posture',
      rationale: 'Re-sequenced remediation timeline for financing milestone.',
    });
    expect(editRes.outcome).toBe('edited');
    expect(editRes.run.status).toBe('awaiting_approval');

    const approveIp = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'approve',
      actId: ipAct.id,
    });
    expect(approveIp.outcome).toBe('accepted_as_is');
    expect(approveIp.run.status).toBe('awaiting_approval');

    const rejectGov = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'reject',
      actId: govAct.id,
      disengagementCategory: 'missing_context',
      rationale: 'Outside corporate counsel already preparing full charter restatement.',
    });
    expect(rejectGov.outcome).toBe('rejected');
    expect(rejectGov.run.status).toBe('completed');
    expect(rejectGov.run.gate?.status).toBe('partially_approved');

    const rate = companyVault.kernel.disengagementRate('process.audit.company');
    expect(rate.totalJudgments).toBe(3);
    expect(rate.acceptedAsIs).toBe(1);
    expect(rate.edited).toBe(1);
    expect(rate.rejected).toBe(1);
    // All three judgments are on one run, so the rate is 2 disengagements for 1 run.
    expect(rate.judgedRuns).toBe(1);
    expect(rate.per100Runs).toBe(200);

    const prov = verifyMatterProvenance(companyVault.workspace, 'm-series-a-audit');
    expect(prov.parseError).toBeUndefined();
    expect(prov.receipts.length).toBeGreaterThan(0);
    expect(prov.receipts.every(r => r.artifactIntegrity === 'verified' && !r.receiptTampered)).toBe(true);
  });

  test('1b. audit.company (Company Vault, L3): clean data room with grounded citations caps prose-only evidence at WARN ("Found — Confirm") with 0 remediation drafts and pauses at L2 review', async () => {
    const cleanStub = createStubSemanticExtractor({
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const gov = findDoc(req.documents, 'governance.md');
          const ip = findDoc(req.documents, 'ip-chain.md');
          const msa = findDoc(req.documents, 'customer-msa.md');
          const priv = findDoc(req.documents, 'privacy-dpa.md');
          return {
            governance: {
              charter: { status: 'executed', citation: citeDocumentQuote(gov, 'Certificate of Incorporation and adopted Bylaws on file.') },
              bylaws: { status: 'executed', citation: citeDocumentQuote(gov, 'Certificate of Incorporation and adopted Bylaws on file.') },
              boardConsents: {
                status: 'executed',
                hasUnsignedConsent: false,
                citation: citeDocumentQuote(gov, 'Unanimous Written Consent of the Board executed 2026-01-15.'),
              },
              capTable: {
                status: 'executed',
                lastUpdatedRawDate: '2026-06-01',
                isExplicitlyStale: false,
                citation: citeDocumentQuote(gov, 'Capitalization Table reconciled 2026-06-01.'),
              },
              filingStatus: { isDelinquent: false },
              missingSignedCopies: [],
              filingDeadlines: [
                {
                  rawDateText: '2027-03-01',
                  description: 'Annual report due',
                  citation: citeDocumentQuote(gov, 'Annual Report Due: 2027-03-01 (good standing verified).'),
                },
              ],
            },
            ipChain: {
              piiaStatus: 'executed_complete',
              presentTenseGrant: 'present_tense',
              partialCoverageDetails: [],
              missingSignatories: [],
              priorInventionConflicts: [],
              citations: [
                citeDocumentQuote(ip, 'All founders and employees have signed PIIAs: each contributor hereby assigns all work product.'),
              ],
            },
            commercialContracts: {
              contracts: [
                {
                  factId: msa.factId,
                  sourceUri: msa.sourceUri,
                  hasLiabilityCap: true,
                  hasUncappedLiability: false,
                  hasMfnOrExclusivity: false,
                  hasChangeOfControlTrap: false,
                  hasAutoRenewal: true,
                  hasFixedTermOrNoAutoRenew: false,
                  expirationDates: [
                    { rawDateText: '2027-06-30', citation: citeDocumentQuote(msa, 'Expiration Date: 2027-06-30') },
                  ],
                  noticeWindows: [
                    {
                      value: 30,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'renewal_opt_out',
                      obligatedParty: 'mutual',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(msa, '30 days prior written notice'),
                    },
                  ],
                  unparsedRenewalNoticeClause: false,
                  riskCitations: [],
                  termCitation: citeDocumentQuote(msa, 'Expiration Date: 2027-06-30 with 30 days prior written notice.'),
                  liabilityCitation: citeDocumentQuote(msa, 'Limitation of Liability: capped at 12 months fees.'),
                },
              ],
            },
            privacyDpa: {
              dpa: { status: 'executed', citation: citeDocumentQuote(priv, 'Executed Data Processing Addendum on file.') },
              subprocessorDisclosure: { status: 'executed', citation: citeDocumentQuote(priv, 'Published subprocessor list maintained.') },
              breachNotice: {
                status: 'contractual_commitment',
                hours: 48,
                citation: citeDocumentQuote(priv, 'Security incident breach notice within 48 hours.'),
              },
              aiTrainingExposure: {
                permissiveTrainingOnCustomerData: false,
                citation: citeDocumentQuote(priv, 'Vendor shall not train AI models on customer data.'),
              },
            },
          };
        },
      },
    });

    const cleanCompany = createIsolatedVault({
      id: 'synth-co-l3',
      name: 'Clean Synthetic Corp',
      kind: 'company',
      principal: 'Clean Synthetic Corp.',
      actorName: 'Jordan Lee',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
      semanticExtractor: cleanStub,
    });

    cleanCompany.workspace.writeText(
      'matters/m-clean-co/matter.md',
      '---\ntitle: Quarterly Clean Audit\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/governance.md',
      [
        '# Governance Folder',
        'Certificate of Incorporation and adopted Bylaws on file.',
        'Unanimous Written Consent of the Board executed 2026-01-15.',
        'Capitalization Table reconciled 2026-06-01.',
        'Annual Report Due: 2027-03-01 (good standing verified).',
      ].join('\n'),
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/ip-chain.md',
      'All founders and employees have signed PIIAs: each contributor hereby assigns all work product.',
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/customer-msa.md',
      [
        'Limitation of Liability: capped at 12 months fees.',
        'Expiration Date: 2027-06-30 with 30 days prior written notice.',
        'Governing Law: Delaware.',
      ].join('\n'),
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/privacy-dpa.md',
      [
        'Executed Data Processing Addendum on file.',
        'Published subprocessor list maintained.',
        'Security incident breach notice within 48 hours.',
        'Vendor shall not train AI models on customer data.',
      ].join('\n'),
    );

    const view = await cleanCompany.runner.run({
      processId: 'audit.company',
      matterId: 'm-clean-co',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix!.summary.failed).toBe(0);
    expect(view.run.matrix!.summary.passed).toBe(0);
    expect(view.run.matrix!.summary.warned).toBe(4);
    expect(view.acts.length).toBe(0);
    expect(view.run.matrix!.findings.every(f => f.evidence?.['proseConfirmOnly'] === true)).toBe(true);
  });

  test('1c. audit.company deterministic cap-table staleness math (> 365 days fails even if executed)', async () => {
    const staleStub = createStubSemanticExtractor({
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const gov = findDoc(req.documents, 'gov.md');
          return {
            governance: {
              charter: { status: 'executed', citation: citeDocumentQuote(gov, 'Certificate of Incorporation filed 2021.') },
              bylaws: { status: 'executed', citation: citeDocumentQuote(gov, 'Bylaws adopted 2021.') },
              boardConsents: { status: 'executed', hasUnsignedConsent: false, citation: citeDocumentQuote(gov, 'Board consent signed 2026.') },
              capTable: {
                status: 'executed',
                lastUpdatedRawDate: '2024-01-15',
                isExplicitlyStale: false,
                citation: citeDocumentQuote(gov, 'Capitalization Table last updated 2024-01-15.'),
              },
              filingStatus: { isDelinquent: false },
              missingSignedCopies: [],
              filingDeadlines: [],
            },
            ipChain: { piiaStatus: 'not_found', presentTenseGrant: 'not_stated', partialCoverageDetails: [], missingSignatories: [], priorInventionConflicts: [], citations: [] },
            commercialContracts: { contracts: [] },
            privacyDpa: {
              dpa: { status: 'not_found' },
              subprocessorDisclosure: { status: 'not_found' },
              breachNotice: { status: 'not_stated' },
              aiTrainingExposure: { permissiveTrainingOnCustomerData: false },
            },
          };
        },
      },
    });
    const vault = createIsolatedVault({
      id: 'co-stale-cap',
      name: 'Stale Cap Corp',
      kind: 'company',
      principal: 'Stale Cap Corp',
      actorName: 'Counsel',
      actorRole: 'GC',
      semanticExtractor: staleStub,
    });
    vault.workspace.writeText(
      'matters/m-stale/matter.md',
      '---\ntitle: Stale Cap Table\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    vault.workspace.writeText(
      'matters/m-stale/gov.md',
      'Certificate of Incorporation filed 2021. Bylaws adopted 2021. Board consent signed 2026. Capitalization Table last updated 2024-01-15.',
    );
    const view = await vault.runner.run({ processId: 'audit.company', matterId: 'm-stale' });
    const govFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-governance-hygiene')!;
    expect(govFinding.status).toBe('fail');
    expect(govFinding.summary).toMatch(/stale.*2024-01-15/i);
  });

  test('2. deal.commercial (Client Vault): .docx intake, bracket/QA, OOXML tracked-changes redline via grounded proposals, Clocks, and represented-side safety invariants', async () => {
    const dealStub = createStubSemanticExtractor({
      responses: {
        'deal.commercial.extract': (req): CommercialDealExtraction => {
          const doc = findDoc(req.documents, 'vendor-msa.docx');
          return {
            agreementType: 'MSA',
            representedSideInferred: 'vendor',
            intakeVerdict: 'RED',
            checksEvaluated: 9,
            guardrailEvaluations: [],
            redTriggers: [
              {
                id: 'uncapped-liability',
                rule: 'Uncapped general liability',
                explanation: 'Vendor assumes unlimited liability.',
                citation: citeDocumentQuote(doc, 'Vendor assumes unlimited liability for any claim arising hereunder.'),
              },
              {
                id: 'residual-knowledge',
                rule: 'Residual knowledge carve-out',
                explanation: 'Customer retains residual knowledge.',
                citation: citeDocumentQuote(doc, 'Customer retains residual knowledge from reviewing Confidential Information.'),
              },
            ],
            yellowTriggers: [],
            practiceRulesApplied: true,
            practiceRulesCount: 1,
            assessmentLimitations: [],
            obligations: {
              hasGoverningLaw: true,
              governingLawCitation: citeDocumentQuote(doc, 'Governing Law: State of [INSERT GOVERNING LAW].'),
              hasLiabilityCap: false,
              netPaymentDays: 45,
              paymentCitation: citeDocumentQuote(doc, 'Invoices are payable Net 45 from Initial Invoice Date: 2026-07-01.'),
              confidentialitySurvivalYears: 3,
              confidentialityCitation: citeDocumentQuote(doc, 'Confidentiality obligations survive 3 years after expiration.'),
              hasAutoRenewal: true,
              expirationDates: [
                {
                  rawDateText: '2027-09-30',
                  noticeWindows: [
                    {
                      value: 90,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'renewal_opt_out',
                      obligatedParty: 'vendor',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(doc, '90 days prior written notice'),
                    },
                  ],
                  unparsedNoticeClause: false,
                  citation: citeDocumentQuote(
                    doc,
                    'Expiration Date: 2027-09-30. Auto-renews unless Vendor shall give 90 days prior written notice.',
                  ),
                },
              ],
              effectiveDates: [],
              invoiceDates: [
                {
                  rawDateText: '2026-07-01',
                  citation: citeDocumentQuote(doc, 'Initial Invoice Date: 2026-07-01.'),
                },
              ],
              paymentDueDates: [],
            },
            redlineProposals: [
              {
                current: 'unlimited liability',
                proposed: 'liability capped at twelve (12) months of fees paid or payable',
                mode: 'edit',
                rationale: 'Replace uncapped general liability with standard 12-month fee cap.',
                obligatedParty: 'vendor',
                isProtectiveNegation: false,
                benefitsCounterparty: false,
                normCitation: 'DEAL-COM-01',
                citation: citeDocumentQuote(doc, 'Vendor assumes unlimited liability for any claim arising hereunder.'),
              },
              {
                current: '90 days',
                proposed: 'thirty (30) days',
                mode: 'edit',
                rationale: 'Shorten unilateral auto-renewal opt-out notice window to 30 days.',
                obligatedParty: 'vendor',
                isProtectiveNegation: false,
                benefitsCounterparty: false,
                normCitation: 'DEAL-COM-01',
                citation: citeDocumentQuote(doc, 'Auto-renews unless Vendor shall give 90 days prior written notice.'),
              },
              {
                current: 'residual knowledge',
                proposed: 'no residual knowledge or unaided memory license',
                mode: 'edit',
                rationale: 'Remove counterparty residual knowledge IP carve-out.',
                obligatedParty: 'customer',
                isProtectiveNegation: false,
                benefitsCounterparty: true,
                normCitation: 'DEAL-COM-01',
                citation: citeDocumentQuote(doc, 'Customer retains residual knowledge from reviewing Confidential Information.'),
              },
              // Protective negation MUST be ignored even if LLM emitted it
              {
                current: 'unlimited liability',
                proposed: 'capped liability',
                mode: 'edit',
                rationale: 'Protective clause should never be edited.',
                obligatedParty: 'vendor',
                isProtectiveNegation: true,
                benefitsCounterparty: false,
                citation: citeDocumentQuote(doc, 'In no event shall Vendor have unlimited liability for indirect damages.'),
              },
            ],
          };
        },
      },
    });

    const clientVault = createIsolatedVault({
      id: 'synth-client-vault',
      name: 'Synthetic Client Vault',
      kind: 'client',
      principal: 'Horizon Synthetic Technologies',
      actorName: 'Priya Nair',
      actorRole: 'Outside Commercial Counsel',
      autonomyCeiling: 'L2',
      semanticExtractor: dealStub,
    });

    clientVault.workspace.writeText(
      'matters/m-horizon-msa/matter.md',
      '---\ntitle: Horizon MSA\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    clientVault.workspace.writeText(
      'practice/practice.md',
      '# Your Practice\n## Escalation\n- Escalate any uncapped liability or residual knowledge clause.\n',
    );
    clientVault.workspace.writeBytesExclusive(
      'matters/m-horizon-msa/originals/vendor-msa.docx',
      buildDocx({
        blocks: [
          'HORIZON MASTER SERVICES AGREEMENT',
          'Section 3. Fees: Invoices are payable Net 45 from Initial Invoice Date: 2026-07-01.',
          'Section 5. Confidentiality: Confidentiality obligations survive 3 years after expiration. Customer retains residual knowledge from reviewing Confidential Information.',
          'Section 7. Liability: Vendor assumes unlimited liability for any claim arising hereunder. In no event shall Vendor have unlimited liability for indirect damages.',
          'Section 8. Term: Expiration Date: 2027-09-30. Auto-renews unless Vendor shall give 90 days prior written notice.',
          'Section 10. Governing Law: State of [INSERT GOVERNING LAW].',
        ].map(p => ({ runs: [p] })),
      }),
    );

    // 2a. With representedSide: 'vendor', unilateral vendor-burdening clauses & counterparty grants are cleanly redlined
    const view = await clientVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-horizon-msa',
      inputs: { representedSide: 'vendor' },
    });

    expect(view.run.status).toBe('awaiting_approval');
    const byVerifier = new Map(view.run.matrix!.findings.map(f => [f.verifierId, f]));
    expect(byVerifier.get('verify-deal-governed-intake')?.status).toBe('fail');
    expect(byVerifier.get('verify-deal-brackets-and-qa')?.status).toBe('fail');
    expect(byVerifier.get('verify-deal-rounds-and-restraint')?.status).toBe('pass');
    expect(byVerifier.get('verify-deal-rounds-and-restraint')?.evidence?.['analysisRun']).toBe(true);

    // Deterministic Clocks compiled: renewal opt-out (2027-09-30 - 90d = 2027-07-02), conf survival (2030-09-30), Net 45 (2026-08-15)
    const clocks = clientVault.kernel.listClocks({ matterId: 'm-horizon-msa' });
    expect(clocks.some(c => c.computedDeadline === '2027-07-02' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2030-09-30' && c.consequenceSeverity === 'advisory')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2026-08-15' && c.consequenceSeverity === 'penalty')).toBe(true);

    // OOXML Tracked-Changes Redline Act emitted and opens cleanly with tracked edits
    const redlineAct = view.acts.find(a => a.kind === 'ooxml_tracked_redline')!;
    expect(redlineAct).toBeDefined();
    const redlineBytes = clientVault.workspace.readBytes(redlineAct.artifactPaths[0]!);
    const extracted = extractRedlines(openDocx(redlineBytes), redlineAct.artifactPaths[0]!);
    expect(extracted.summary.changed_paragraphs).toBeGreaterThanOrEqual(2);
    expect(extracted.comments.length).toBeGreaterThanOrEqual(3);

    // 2b. Without representedSide, buildGroundedRedlineOps MUST downgrade ALL LLM proposals to comment-only (0 text edits!)
    const rawPkg = openDocx(clientVault.workspace.readBytes('matters/m-horizon-msa/originals/vendor-msa.docx'));
    const commentOnlyOps = buildGroundedRedlineOps(
      rawPkg,
      'Priya Nair',
      [
        {
          current: 'unlimited liability',
          proposed: 'liability capped at 12 months fees',
          mode: 'edit',
          rationale: 'Cap liability',
          obligatedParty: 'vendor',
          isProtectiveNegation: false,
          benefitsCounterparty: false,
          citation: { factId: 'f1', sourceUri: 'msa.docx', quote: 'Vendor assumes unlimited liability' },
        },
      ],
      {},
    );
    expect(commentOnlyOps.length).toBe(1);
    expect(commentOnlyOps[0]!.proposed).toBe(commentOnlyOps[0]!.current);
    const appliedCommentOnly = applyRedlines(rawPkg, commentOnlyOps, { track: true, defaultAuthor: 'Priya Nair' });
    expect(appliedCommentOnly.stats.regions).toBe(0);
    expect(appliedCommentOnly.stats.comments).toBe(1);
    expect(paragraphViews(rawPkg).some(p => p.revised.includes('Vendor assumes unlimited liability'))).toBe(true);
  });

  test('3. audit.personal (Personal Vault): fatal 30-day IRC § 83(b) math, multi-grant 1:1 IRS receipt matching, lease opt-out, insurance limit, and estate checklist', async () => {
    const persStub = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const leaseDoc = findDoc(req.documents, '01-lease.md');
          const eqDoc = findDoc(req.documents, '02-equity-offer.md');
          const insDoc = findDoc(req.documents, '03-insurance.md');
          const estDoc = findDoc(req.documents, '04-estate.md');
          return {
            lease: {
              hasLeaseDoc: true,
              leaseEndDates: [
                {
                  rawDateText: '2027-04-30',
                  hasAutoRenewal: true,
                  noticeWindows: [
                    {
                      value: 60,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'lease_non_renewal',
                      obligatedParty: 'tenant',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(leaseDoc, '60 days prior written notice'),
                    },
                  ],
                  unparsedNoticeClause: false,
                  citation: citeDocumentQuote(leaseDoc, 'Lease End Date: 2027-04-30; auto-renews unless 60 days prior written notice.'),
                },
              ],
              hasHabitabilityWaiver: true,
              habitabilityCitation: citeDocumentQuote(leaseDoc, 'Tenant waives warranty of habitability.'),
              holdoverMultiplierPercent: 250,
              holdoverCitation: citeDocumentQuote(leaseDoc, 'Holdover rent equals 250% of monthly rent.'),
              citations: [citeDocumentQuote(leaseDoc, 'Residential Lease Agreement')],
            },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: '2026 Restricted Stock Grant',
                  grantRawDate: '2026-06-10',
                  vestingCommencementRawDate: '2026-06-10',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: true,
                  citation: citeDocumentQuote(eqDoc, 'Restricted Stock Grant Date: 2026-06-10. Vesting Commencement Date: 2026-06-10.'),
                },
              ],
              section83bFilings: [
                // Non-IRS recipient form mailed to employee MUST be ignored by Kernel
                {
                  filingRawDate: '2026-06-12',
                  filedDirectlyWithIrs: false,
                  isPastTenseActualFiling: true,
                  isDatelessReceipt: false,
                  isStandaloneReceipt: false,
                  citation: citeDocumentQuote(eqDoc, 'Company emailed blank 83(b) form to employee on 2026-06-12 for later filing.'),
                },
              ],
              postTerminationExerciseDays: 90,
              pteCitation: citeDocumentQuote(eqDoc, 'Post-termination exercise period is 90 days.'),
              hasNonCompete: true,
              nonCompeteCitation: citeDocumentQuote(eqDoc, '12-month post-employment non-compete applies.'),
              hasBroadIpAssignmentWithoutOutsideCarveout: true,
              ipAssignmentCitation: citeDocumentQuote(eqDoc, 'Employee assigns all inventions with no outside inventions carve-out.'),
              citations: [citeDocumentQuote(eqDoc, 'Employment Offer Letter')],
            },
            insurance: {
              hasInsuranceDoc: true,
              lapsedPolicies: [],
              hasActiveUmbrella: false,
              primaryLiabilityLimitUsd: 100_000,
              liabilityLimitCitation: citeDocumentQuote(insDoc, 'Personal Liability Limit: $100,000.'),
              policyExpirations: [
                {
                  policyName: 'Renters Policy',
                  rawDateText: '2026-12-31',
                  citation: citeDocumentQuote(insDoc, 'Policy Expiration Date: 2026-12-31.'),
                },
              ],
              citations: [citeDocumentQuote(insDoc, 'Renters Insurance Declarations Page')],
            },
            estate: {
              willOrTrust: { status: 'missing_or_unexecuted', citation: citeDocumentQuote(estDoc, '- [ ] Last Will and Testament (pending)') },
              durableFinancialPoa: { status: 'missing_or_unexecuted', citation: citeDocumentQuote(estDoc, '- [ ] Durable Financial Power of Attorney (missing)') },
              advanceHealthcareDirective: { status: 'executed', citation: citeDocumentQuote(estDoc, '- [x] Advance Healthcare Directive signed 2025-05-01') },
              beneficiaryDesignations: { status: 'executed', citation: citeDocumentQuote(estDoc, '- [x] 401(k) beneficiaries updated 2026-01-10') },
            },
          };
        },
      },
    });

    const personalVault = createIsolatedVault({
      id: 'synth-personal-vault',
      name: 'Synthetic Personal Vault',
      kind: 'personal',
      principal: 'Casey Rivera',
      actorName: 'Casey Rivera',
      actorRole: 'Individual Owner',
      autonomyCeiling: 'L2',
      semanticExtractor: persStub,
    });

    personalVault.workspace.writeText(
      'matters/m-personal-2026/matter.md',
      '---\ntitle: Personal 2026\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    personalVault.workspace.writeText(
      'matters/m-personal-2026/01-lease.md',
      [
        'Residential Lease Agreement',
        'Lease End Date: 2027-04-30; auto-renews unless 60 days prior written notice.',
        'Tenant waives warranty of habitability.',
        'Holdover rent equals 250% of monthly rent.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-personal-2026/02-equity-offer.md',
      [
        'Employment Offer Letter',
        'Restricted Stock Grant Date: 2026-06-10. Vesting Commencement Date: 2026-06-10.',
        'Company emailed blank 83(b) form to employee on 2026-06-12 for later filing.',
        'Post-termination exercise period is 90 days.',
        '12-month post-employment non-compete applies.',
        'Employee assigns all inventions with no outside inventions carve-out.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-personal-2026/03-insurance.md',
      [
        'Renters Insurance Declarations Page',
        'Personal Liability Limit: $100,000.',
        'Policy Expiration Date: 2026-12-31.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-personal-2026/04-estate.md',
      [
        '- [ ] Last Will and Testament (pending)',
        '- [ ] Durable Financial Power of Attorney (missing)',
        '- [x] Advance Healthcare Directive signed 2025-05-01',
        '- [x] 401(k) beneficiaries updated 2026-01-10',
      ].join('\n'),
    );

    const view = await personalVault.runner.run({
      processId: 'audit.personal',
      matterId: 'm-personal-2026',
    });

    expect(view.run.status).toBe('awaiting_approval');
    const byId = new Map(view.run.matrix!.findings.map(f => [f.verifierId, f]));
    expect(byId.get('verify-pers-residential-lease')?.status).toBe('fail');
    expect(byId.get('verify-pers-employment-equity')?.status).toBe('fail');
    expect(byId.get('verify-pers-employment-equity')?.severity).toBe('critical');
    expect(byId.get('verify-pers-employment-equity')?.evidence?.['unfiled83b']).toBe(true);
    expect(byId.get('verify-pers-insurance-declarations')?.status).toBe('warn');
    expect(byId.get('verify-pers-estate-checklist')?.status).toBe('fail');

    // Deterministic Clocks:
    // - 83(b) fatal: 2026-06-10 + 30d = 2026-07-10
    // - Vesting cliff: 2027-06-10
    // - Lease opt-out: 2027-04-30 - 60d = 2027-03-01
    // - Insurance renewal: 2026-12-31 - 30d = 2026-12-01
    const clocks = personalVault.kernel.listClocks({ matterId: 'm-personal-2026' });
    expect(clocks.some(c => c.computedDeadline === '2026-07-10' && c.consequenceSeverity === 'fatal')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2027-06-10' && c.consequenceSeverity === 'forfeiture')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2027-03-01' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2026-12-01' && c.consequenceSeverity === 'penalty')).toBe(true);

    // Urgent IRC § 83(b) filing checklist + Action Plan emitted
    expect(view.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);
    expect(view.acts.some(a => a.kind === 'personal_legal_action_plan')).toBe(true);
  });

  test('3b. audit.personal deterministic IRC § 83(b) window math: Day-31 late filing FAILS critical; 1 unlinked receipt matching 2 overlapping grants WARNS and keeps 83(b) checklist open', async () => {
    // Late filing (Day 31: grant 2026-05-01 -> deadline 2026-05-31, filed 2026-06-01)
    const lateStub = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const doc = findDoc(req.documents, 'eq.md');
          return {
            lease: { hasLeaseDoc: false, leaseEndDates: [], hasHabitabilityWaiver: false, citations: [] },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: 'May RSA',
                  grantRawDate: '2026-05-01',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: false,
                  citation: citeDocumentQuote(doc, 'Grant Date: 2026-05-01.'),
                },
              ],
              section83bFilings: [
                {
                  filingRawDate: '2026-06-01',
                  filedDirectlyWithIrs: true,
                  isPastTenseActualFiling: true,
                  isDatelessReceipt: false,
                  isStandaloneReceipt: false,
                  referencedGrantRawDate: '2026-05-01',
                  citation: citeDocumentQuote(doc, 'Filed with IRS on 2026-06-01.'),
                },
              ],
              hasNonCompete: false,
              hasBroadIpAssignmentWithoutOutsideCarveout: false,
              citations: [citeDocumentQuote(doc, 'Grant Date: 2026-05-01.')],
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
    const lateVault = createIsolatedVault({
      id: 'pers-late-83b',
      name: 'Personal Late 83b',
      kind: 'personal',
      principal: 'Casey',
      actorName: 'Casey',
      actorRole: 'Owner',
      semanticExtractor: lateStub,
    });
    lateVault.workspace.writeText(
      'matters/m-late/matter.md',
      '---\ntitle: Late 83b\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    lateVault.workspace.writeText('matters/m-late/eq.md', 'Grant Date: 2026-05-01. Filed with IRS on 2026-06-01.');
    const lateView = await lateVault.runner.run({ processId: 'audit.personal', matterId: 'm-late' });
    const lateFinding = lateView.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(lateFinding.status).toBe('fail');
    expect(lateFinding.severity).toBe('critical');
    expect(lateFinding.evidence?.['late83b']).toBe(true);

    // Multi-grant ambiguity: 2 overlapping grants + 1 unlinked IRS receipt -> WARN (cannot clear both!) + preserves 83(b) checklist
    const ambigStub = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const grantsDoc = findDoc(req.documents, 'grants.md');
          const rcptDoc = findDoc(req.documents, 'irs-receipt.md');
          return {
            lease: { hasLeaseDoc: false, leaseEndDates: [], hasHabitabilityWaiver: false, citations: [] },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: 'Grant A',
                  grantRawDate: '2026-06-01',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: false,
                  citation: citeDocumentQuote(grantsDoc, 'Grant A Date: 2026-06-01.'),
                },
                {
                  label: 'Grant B',
                  grantRawDate: '2026-06-05',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: false,
                  citation: citeDocumentQuote(grantsDoc, 'Grant B Date: 2026-06-05.'),
                },
              ],
              section83bFilings: [
                {
                  filingRawDate: '2026-06-12',
                  filedDirectlyWithIrs: true,
                  isPastTenseActualFiling: true,
                  isDatelessReceipt: false,
                  isStandaloneReceipt: true,
                  citation: citeDocumentQuote(rcptDoc, 'IRS certified mail receipt postmarked 2026-06-12.'),
                },
              ],
              hasNonCompete: false,
              hasBroadIpAssignmentWithoutOutsideCarveout: false,
              citations: [citeDocumentQuote(grantsDoc, 'Grant A Date: 2026-06-01.')],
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
    const ambigVault = createIsolatedVault({
      id: 'pers-ambig-83b',
      name: 'Personal Ambig 83b',
      kind: 'personal',
      principal: 'Casey',
      actorName: 'Casey',
      actorRole: 'Owner',
      semanticExtractor: ambigStub,
    });
    ambigVault.workspace.writeText(
      'matters/m-ambig/matter.md',
      '---\ntitle: Ambig 83b\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    ambigVault.workspace.writeText('matters/m-ambig/grants.md', 'Grant A Date: 2026-06-01.\nGrant B Date: 2026-06-05.');
    ambigVault.workspace.writeText('matters/m-ambig/irs-receipt.md', 'IRS certified mail receipt postmarked 2026-06-12.');
    const ambigView = await ambigVault.runner.run({ processId: 'audit.personal', matterId: 'm-ambig' });
    const ambigFinding = ambigView.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(ambigFinding.status).toBe('warn');
    expect(ambigFinding.evidence?.['unconfirmed83b']).toBe(true);
    expect(ambigFinding.evidence?.['openUnconfirmed83b']).toBe(true);
    expect(ambigView.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);
  });

  test('4. Deterministic Kernel calendar & notice window math (parseDateToIso, months, business days, conflicting windows)', () => {
    expect(parseDateToIso('2027-03-01')).toBe('2027-03-01');
    expect(parseDateToIso('March 1, 2027')).toBe('2027-03-01');
    expect(parseDateToIso('15th of October, 2027')).toBe('2027-10-15');
    expect(parseDateToIso('03/15/2027')).toBe('2027-03-15');
    expect(parseDateToIso('15/03/2027')).toBe('2027-03-15');
    // M8: ambiguous numeric slash date 03/01/2027 (Jan 3 vs Mar 1) resolves conservatively to earlier date and can be rejected strictly
    expect(parseDateToIso('03/01/2027')).toBe('2027-01-03');
    expect(parseDateToIso('03/01/2027', { rejectAmbiguous: true })).toBeNull();
    expect(parseDateToIso('2027-02-30')).toBeNull();

    const cit = { factId: 'f1', sourceUri: 'm/a.md', quote: 'two months prior notice' };
    const twoMonths = resolveExtractedNoticeWindows(
      [{ value: 2, unit: 'months', isBusinessDays: false, appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', ambiguousOrConflicting: false, citation: cit }],
      30,
    );
    expect(twoMonths.needsReview).toBe(false);
    expect(computeNoticeDeadlineIso('2027-05-31', twoMonths)?.deadline).toBe('2027-03-31');

    // Business days ALWAYS set needsReview = true (public holidays unknown)
    const biz = resolveExtractedNoticeWindows(
      [{ value: 10, unit: 'days', isBusinessDays: true, appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', ambiguousOrConflicting: false, citation: cit }],
      30,
    );
    expect(biz.needsReview).toBe(true);
    expect(biz.isBusinessDays).toBe(true);
    expect(computeNoticeDeadlineIso('2027-03-15', biz)?.deadline).toBe('2027-03-01');

    // Conflicting opt-out windows pick the EARLIEST deadline and set conflict + needsReview
    const conflict = resolveExtractedNoticeWindows(
      [
        { value: 30, unit: 'days', isBusinessDays: false, appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', ambiguousOrConflicting: false, citation: cit },
        { value: 60, unit: 'days', isBusinessDays: false, appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', ambiguousOrConflicting: false, citation: cit },
      ],
      30,
    );
    expect(conflict.conflict).toBe(true);
    expect(conflict.needsReview).toBe(true);
    expect(computeNoticeDeadlineIso('2027-08-31', conflict)?.deadline).toBe('2027-07-02');
  });

  test('5. Vault kind enforcement: audit.company (company), deal.commercial (company|client), audit.personal (personal)', async () => {
    const clientVault = createIsolatedVault({
      id: 'vk-client',
      name: 'Client Vault',
      kind: 'client',
      principal: 'Client Co',
      actorName: 'Counsel',
      actorRole: 'Partner',
    });
    const personalVault = createIsolatedVault({
      id: 'vk-personal',
      name: 'Personal Vault',
      kind: 'personal',
      principal: 'Individual',
      actorName: 'Owner',
      actorRole: 'Owner',
    });

    await expect(
      clientVault.runner.run({ processId: 'audit.company', matterId: 'm1' }),
    ).rejects.toThrow(/not supported in "client" vault/i);
    await expect(
      clientVault.runner.run({ processId: 'audit.personal', matterId: 'm1' }),
    ).rejects.toThrow(/not supported in "client" vault/i);
    await expect(
      personalVault.runner.run({ processId: 'deal.commercial', matterId: 'm1' }),
    ).rejects.toThrow(/not supported in "personal" vault/i);
  });
});
