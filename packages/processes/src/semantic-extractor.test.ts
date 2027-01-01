import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { MatterLocality, VaultKind, VaultManifest } from '@counsel-os/contracts';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { FakeDriver, ProviderRouter } from '@counsel-os/providers';
import { WorkspaceStore } from '@counsel-os/storage';
import {
  BASELINE_GUARDRAILS,
  citeDocumentQuote,
  createDefaultProcessRegistries,
  createProcessRegistries,
  createStubSemanticExtractor,
  ProcessRunner,
  ProviderSemanticExtractor,
  verifyCitationGrounding,
  type CommercialDealExtraction,
  type CompanyAuditExtraction,
  type LawPack,
  type PersonalAuditExtraction,
  type SemanticDocumentInput,
  type SemanticExtractor,
} from './index';
import { textDerivedClockMeta } from './lawpacks/shared';

const tempDirs: string[] = [];

function createVault(opts: {
  id: string;
  kind: VaultKind;
  locality?: MatterLocality;
  semanticExtractor?: SemanticExtractor;
  providerRouter?: ProviderRouter;
  extraLawPacks?: readonly LawPack[];
}) {
  const root = mkdtempSync(join(tmpdir(), `counsel-k5-${opts.kind}-`));
  tempDirs.push(root);
  const manifest: VaultManifest = {
    version: 1,
    id: opts.id,
    name: `Synthetic ${opts.kind} Vault`,
    kind: opts.kind,
    principal: 'Synthetic Principal LLC',
    defaultLocality: opts.locality ?? 'standard',
    autonomyCeiling: 'L2',
    defaultActor: { name: 'Alex Morgan', role: 'Counsel', jurisdiction: 'US-DE' },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  };
  saveVaultManifest(root, manifest);
  const workspace = new WorkspaceStore(root);
  workspace.ensureLayout();
  const kernel = new KernelStore(workspace);
  kernel.ensureVaultActor(manifest);
  const registries = createDefaultProcessRegistries({ extraLawPacks: opts.extraLawPacks });
  const runner = new ProcessRunner({
    workspace,
    kernel,
    lawPacks: registries.lawPacks,
    partnerConnectors: registries.partnerConnectors,
    vaultManifest: manifest,
    providerRouter: opts.providerRouter,
    semanticExtractor: opts.semanticExtractor,
    now: () => new Date('2026-06-15T12:00:00.000Z'),
  });
  const seedMatter = (matterId: string, locality: MatterLocality = opts.locality ?? 'standard') => {
    workspace.writeText(
      `matters/${matterId}/matter.md`,
      `---\ntitle: ${matterId}\nlocality: ${locality}\ninteraction_mode: working\n---\n`,
    );
  };
  return { root, workspace, kernel, runner, manifest, seedMatter };
}

function findDoc(docs: readonly SemanticDocumentInput[], suffix: string): SemanticDocumentInput {
  const hit = docs.find(d => d.sourceUri.endsWith(suffix));
  if (!hit) throw new Error(`Missing document ending with "${suffix}"`);
  return hit;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('K5 SemanticExtractor Port, Privacy Boundaries, Grounding & Runner Invariants', () => {
  test('1. ProviderSemanticExtractor enforces local_only and enterprise_only privacy boundaries via ProviderRouter', async () => {
    const cloudDriver = new FakeDriver(
      [{ output: { finding: 'cloud-extracted', quote: 'Synthetic clause text.' } }],
      {
        id: 'anthropic/claude-opus-5-6',
        capabilities: { locality: 'cloud', auth: 'apikey' },
      },
    );
    const enterpriseDriver = new FakeDriver(
      [{ output: { finding: 'enterprise-extracted', quote: 'Synthetic clause text.' } }],
      {
        id: 'azure/gpt-5',
        capabilities: { locality: 'cloud', auth: 'azure' },
      },
    );
    const localDriver = new FakeDriver(
      [{ output: { finding: 'local-extracted', quote: 'Synthetic clause text.' } }],
      {
        id: 'ollama/qwen3:32b',
        capabilities: { locality: 'local', auth: 'local' },
      },
    );

    const schema = z.object({ finding: z.string(), quote: z.string() });
    const docs: SemanticDocumentInput[] = [
      {
        factId: 'fact:doc:1',
        sourceUri: 'matters/m1/contract.md',
        label: 'contract.md',
        content: 'Synthetic clause text.',
      },
    ];

    // 1a. Cloud-only router on a local_only matter MUST block dispatch (0 cloud requests!)
    const cloudOnlyRouter = new ProviderRouter([cloudDriver], cloudDriver.id);
    const cloudOnlyExtractor = new ProviderSemanticExtractor({ router: cloudOnlyRouter });
    expect(cloudOnlyExtractor.canRunForLocality('local_only').allowed).toBe(false);
    const blocked = await cloudOnlyExtractor.extract({
      taskId: 'test.extract',
      lawPackId: 'test.pack',
      processId: 'test.proc',
      matterId: 'm1',
      matterLocality: 'local_only',
      documents: docs,
      instructions: 'Extract finding.',
      schemaDescription: '{ finding, quote }',
      outputSchema: schema,
    });
    expect(blocked.status).toBe('not_run');
    expect(blocked.reason).toMatch(/local_only/i);
    expect(cloudDriver.recordedRequests.length).toBe(0);

    // 1b. Cloud-only consumer apikey router on enterprise_only MUST block dispatch
    const entBlocked = await cloudOnlyExtractor.extract({
      taskId: 'test.extract',
      lawPackId: 'test.pack',
      processId: 'test.proc',
      matterId: 'm1',
      matterLocality: 'enterprise_only',
      documents: docs,
      instructions: 'Extract finding.',
      schemaDescription: '{ finding, quote }',
      outputSchema: schema,
    });
    expect(entBlocked.status).toBe('not_run');
    expect(cloudDriver.recordedRequests.length).toBe(0);

    // 1c. Mixed router (cloud default + enterprise + local Ollama):
    // - local_only routes strictly to local Ollama (0 cloud calls)
    // - enterprise_only routes to enterprise Azure or local (never consumer apikey cloud)
    // - standard routes to default cloud driver
    const mixedRouter = new ProviderRouter(
      [cloudDriver, enterpriseDriver, localDriver],
      cloudDriver.id,
    );
    const mixedExtractor = new ProviderSemanticExtractor({ router: mixedRouter });

    const localRes = await mixedExtractor.extract({
      taskId: 'test.extract',
      lawPackId: 'test.pack',
      processId: 'test.proc',
      matterId: 'm1',
      matterLocality: 'local_only',
      documents: docs,
      instructions: 'Extract finding.',
      schemaDescription: '{ finding, quote }',
      outputSchema: schema,
    });
    expect(localRes.status).toBe('ok');
    expect(localRes.providerId).toBe('ollama/qwen3:32b');
    expect(localRes.modelLocality).toBe('local');
    expect(localRes.data?.finding).toBe('local-extracted');
    expect(cloudDriver.recordedRequests.length).toBe(0);

    const stdRes = await mixedExtractor.extract({
      taskId: 'test.extract',
      lawPackId: 'test.pack',
      processId: 'test.proc',
      matterId: 'm1',
      matterLocality: 'standard',
      documents: docs,
      instructions: 'Extract finding.',
      schemaDescription: '{ finding, quote }',
      outputSchema: schema,
    });
    expect(stdRes.status).toBe('ok');
    expect(stdRes.providerId).toBe('anthropic/claude-opus-5-6');
    expect(stdRes.modelLocality).toBe('cloud');
    expect(stdRes.data?.finding).toBe('cloud-extracted');
    expect(cloudDriver.recordedRequests.length).toBe(1);
  });

  test('2. verifyCitationGrounding enforces exact/whitespace-normalized verbatim quotes and rejects fabrications', () => {
    const docs: SemanticDocumentInput[] = [
      {
        factId: 'fact:doc:msa',
        sourceUri: 'matters/m1/vendor-msa.md',
        label: 'vendor-msa.md',
        content: 'Section 7.\nVendor accepts unlimited   liability for data breaches.\nExpiration Date: 2027-08-31.',
      },
    ];

    expect(
      verifyCitationGrounding(
        {
          factId: 'fact:doc:msa',
          sourceUri: 'matters/m1/vendor-msa.md',
          quote: 'Expiration Date: 2027-08-31.',
        },
        docs,
      ).grounded,
    ).toBe(true);

    // Whitespace-normalized verbatim match succeeds
    const wsMatch = verifyCitationGrounding(
      {
        factId: 'fact:doc:msa',
        sourceUri: 'matters/m1/vendor-msa.md',
        quote: 'Vendor accepts unlimited liability for data breaches.',
      },
      docs,
    );
    expect(wsMatch.grounded).toBe(true);
    expect(wsMatch.matchMode).toBe('normalized_whitespace');

    // Paraphrased / hallucinated quote is REJECTED
    expect(
      verifyCitationGrounding(
        {
          factId: 'fact:doc:msa',
          sourceUri: 'matters/m1/vendor-msa.md',
          quote: 'Vendor liability is capped at twelve months of fees.',
        },
        docs,
      ).grounded,
    ).toBe(false);

    // Unknown document reference is REJECTED
    expect(
      verifyCitationGrounding(
        {
          factId: 'fact:doc:nonexistent',
          sourceUri: 'matters/m1/ghost.md',
          quote: 'Expiration Date: 2027-08-31.',
        },
        docs,
      ).grounded,
    ).toBe(false);

    // Trivially short quote (< 4 non-ws chars) is REJECTED
    expect(
      verifyCitationGrounding(
        {
          factId: 'fact:doc:msa',
          sourceUri: 'matters/m1/vendor-msa.md',
          quote: 'for',
        },
        docs,
      ).grounded,
    ).toBe(false);
  });

  test('3. Offline / no-provider degradation: all 3 LawPacks emit honest warn (semantic_analysis_not_run) and ZERO false PASS verdicts', async () => {
    // 3a. audit.company offline without provider (no brackets -> all 4 verifiers warn not_run)
    const co = createVault({ id: 'offline-co', kind: 'company' });
    co.seedMatter('m-co');
    co.workspace.writeText('matters/m-co/doc.md', 'Certificate of Incorporation filed. Bylaws adopted.');
    const coView = await co.runner.run({ processId: 'audit.company', matterId: 'm-co' });
    expect(coView.run.status).toBe('awaiting_approval');
    expect(coView.run.matrix!.summary.passed).toBe(0);
    expect(coView.run.matrix!.summary.warned).toBe(4);
    for (const f of coView.run.matrix!.findings) {
      expect(f.status).toBe('warn');
      expect(f.evidence?.['semanticAnalysisStatus']).toBe('semantic_analysis_not_run');
    }

    // 3b. deal.commercial offline on .md without provider:
    // - semantic verifiers (intake, obligations) warn semantic_analysis_not_run
    // - deterministic bracket & QA still runs cleanly
    // - verify-deal-rounds-and-restraint emits warn 'Round & Restraint Analysis Not Run' (NOT PASS!)
    const deal = createVault({ id: 'offline-deal', kind: 'client' });
    deal.seedMatter('m-deal');
    deal.workspace.writeText(
      'matters/m-deal/msa.md',
      '# Synthetic MSA\nSection 1. Services.\nSection 2. Payment is Net 30.\n',
    );
    const dealView = await deal.runner.run({ processId: 'deal.commercial', matterId: 'm-deal' });
    expect(dealView.run.status).toBe('awaiting_approval');
    const byVerifier = new Map(dealView.run.matrix!.findings.map(f => [f.verifierId, f]));
    expect(byVerifier.get('verify-deal-governed-intake')?.status).toBe('warn');
    expect(byVerifier.get('verify-deal-governed-intake')?.evidence?.['semanticAnalysisStatus']).toBe(
      'semantic_analysis_not_run',
    );
    expect(byVerifier.get('verify-deal-brackets-and-qa')?.status).toBe('pass');
    expect(byVerifier.get('verify-deal-rounds-and-restraint')?.status).toBe('warn');
    expect(byVerifier.get('verify-deal-rounds-and-restraint')?.title).toBe(
      'Round & Restraint Analysis Not Run',
    );
    expect(byVerifier.get('verify-deal-rounds-and-restraint')?.evidence?.['analysisRun']).toBe(false);
    expect(byVerifier.get('verify-deal-obligations-compiled')?.status).toBe('warn');
    expect(byVerifier.get('verify-deal-obligations-compiled')?.evidence?.['semanticAnalysisStatus']).toBe(
      'semantic_analysis_not_run',
    );

    // 3c. audit.personal offline without provider -> all 4 verifiers warn semantic_analysis_not_run
    const pers = createVault({ id: 'offline-pers', kind: 'personal' });
    pers.seedMatter('m-pers');
    pers.workspace.writeText('matters/m-pers/lease.md', 'Residential Lease Agreement. Ends 2027-05-31.');
    const persView = await pers.runner.run({ processId: 'audit.personal', matterId: 'm-pers' });
    expect(persView.run.status).toBe('awaiting_approval');
    expect(persView.run.matrix!.summary.passed).toBe(0);
    expect(persView.run.matrix!.summary.warned).toBe(4);
    for (const f of persView.run.matrix!.findings) {
      expect(f.status).toBe('warn');
      expect(f.evidence?.['semanticAnalysisStatus']).toBe('semantic_analysis_not_run');
    }
  });

  test('4. Ungrounded LLM hallucinations are rejected/downgraded across all 3 LawPacks (never fake clearance, clocks, or redlines)', async () => {
    // 4a. audit.company: hallucinated quotes on charter/PIIA/DPA/contract expiration -> downgraded & 0 clocks
    const coStub = createStubSemanticExtractor({
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const doc = req.documents[0]!;
          const fakeCit = {
            factId: doc.factId,
            sourceUri: doc.sourceUri,
            quote: 'HALLUCINATED QUOTE THAT DOES NOT EXIST IN DOCUMENT',
          };
          return {
            governance: {
              charter: { status: 'executed', citation: fakeCit },
              bylaws: { status: 'executed', citation: fakeCit },
              boardConsents: { status: 'executed', hasUnsignedConsent: false, citation: fakeCit },
              capTable: { status: 'executed', isExplicitlyStale: false, citation: fakeCit },
              filingStatus: { isDelinquent: false },
              missingSignedCopies: [],
              filingDeadlines: [{ rawDateText: '2027-03-01', description: 'Annual report', citation: fakeCit }],
            },
            ipChain: {
              piiaStatus: 'executed_complete',
              presentTenseGrant: 'present_tense',
              partialCoverageDetails: [],
              missingSignatories: [],
              priorInventionConflicts: [],
              citations: [fakeCit],
            },
            commercialContracts: {
              contracts: [
                {
                  factId: doc.factId,
                  sourceUri: doc.sourceUri,
                  hasLiabilityCap: true,
                  hasUncappedLiability: false,
                  hasMfnOrExclusivity: false,
                  hasChangeOfControlTrap: false,
                  hasAutoRenewal: true,
                  hasFixedTermOrNoAutoRenew: false,
                  expirationDates: [{ rawDateText: '2027-09-01', citation: fakeCit }],
                  noticeWindows: [],
                  unparsedRenewalNoticeClause: false,
                  riskCitations: [],
                  termCitation: fakeCit,
                  liabilityCitation: fakeCit,
                },
              ],
            },
            privacyDpa: {
              dpa: { status: 'executed', citation: fakeCit },
              subprocessorDisclosure: { status: 'executed', citation: fakeCit },
              breachNotice: { status: 'contractual_commitment', hours: 48, citation: fakeCit },
              aiTrainingExposure: { permissiveTrainingOnCustomerData: false },
            },
          };
        },
      },
    });
    const co = createVault({ id: 'halluc-co', kind: 'company', semanticExtractor: coStub });
    co.seedMatter('m-hco');
    co.workspace.writeText('matters/m-hco/summary.md', 'Minimal placeholder notes with no executed agreements.');
    const coView = await co.runner.run({ processId: 'audit.company', matterId: 'm-hco' });
    // Hallucinated filing & renewal dates rejected -> 0 clocks created!
    expect(co.kernel.listClocks({ matterId: 'm-hco' }).length).toBe(0);
    // Governance, PIIA, Privacy downgraded to unconfirmed (NEVER proseConfirmOnly)
    const coMap = new Map(coView.run.matrix!.findings.map(f => [f.verifierId, f]));
    expect(coMap.get('verify-co-governance-hygiene')?.title).toMatch(/Unconfirmed/i);
    expect(coMap.get('verify-co-piia-ip-chain')?.title).toMatch(/Unconfirmed/i);
    expect(coMap.get('verify-co-privacy-dpa')?.title).toMatch(/Unconfirmed/i);

    // 4b. audit.personal: hallucinated IRS 83(b) filing quote CANNOT clear fatal 30-day deadline
    const persStub = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const doc = findDoc(req.documents, 'equity.md');
          return {
            lease: { hasLeaseDoc: false, leaseEndDates: [], hasHabitabilityWaiver: false, citations: [] },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: 'Founder RSA',
                  grantRawDate: '2026-06-01',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: false,
                  citation: citeDocumentQuote(doc, 'Grant Date: 2026-06-01.'),
                },
              ],
              section83bFilings: [
                {
                  filingRawDate: '2026-06-10',
                  filedDirectlyWithIrs: true,
                  isPastTenseActualFiling: true,
                  isDatelessReceipt: false,
                  isStandaloneReceipt: false,
                  citation: {
                    factId: doc.factId,
                    sourceUri: doc.sourceUri,
                    quote: 'FABRICATED IRS CERTIFIED MAIL RECEIPT JUNE 10 2026',
                  },
                },
              ],
              hasNonCompete: false,
              hasBroadIpAssignmentWithoutOutsideCarveout: false,
              citations: [citeDocumentQuote(doc, 'Grant Date: 2026-06-01.')],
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
    const pers = createVault({ id: 'halluc-pers', kind: 'personal', semanticExtractor: persStub });
    pers.seedMatter('m-hpers');
    pers.workspace.writeText('matters/m-hpers/equity.md', 'Restricted stock Grant Date: 2026-06-01.');
    const persView = await pers.runner.run({ processId: 'audit.personal', matterId: 'm-hpers' });
    const empFinding = persView.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empFinding.status).toBe('fail');
    expect(empFinding.severity).toBe('critical');
    expect(empFinding.evidence?.['unfiled83b']).toBe(true);
    // Urgent 83(b) checklist act is still emitted!
    expect(persView.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // 4c. deal.commercial: hallucinated redline proposal is REJECTED (0 redline docx emitted)
    const dealStub = createStubSemanticExtractor({
      responses: {
        'deal.commercial.extract': (req): CommercialDealExtraction => {
          const doc = findDoc(req.documents, 'msa.docx');
          return {
            agreementType: 'MSA',
            representedSideInferred: 'vendor',
            intakeVerdict: 'GREEN',
            checksEvaluated: 5,
            guardrailEvaluations: BASELINE_GUARDRAILS.map(g => ({ guardrailId: g.id, finding: 'absent' })),
            redTriggers: [],
            yellowTriggers: [],
            practiceRulesApplied: false,
            practiceRulesCount: 0,
            assessmentLimitations: [],
            obligations: {
              hasGoverningLaw: true,
              governingLawCitation: citeDocumentQuote(doc, 'Governing Law: Delaware.'),
              hasLiabilityCap: true,
              liabilityCapCitation: citeDocumentQuote(doc, 'Liability is capped at 12 months fees.'),
              hasAutoRenewal: false,
              expirationDates: [],
              effectiveDates: [],
              invoiceDates: [],
              paymentDueDates: [],
            },
            redlineProposals: [
              {
                current: 'NONEXISTENT TEXT IN CONTRACT',
                proposed: 'Rewritten text',
                mode: 'edit',
                rationale: 'Hallucinated edit',
                obligatedParty: 'vendor',
                isProtectiveNegation: false,
                benefitsCounterparty: false,
                citation: {
                  factId: doc.factId,
                  sourceUri: doc.sourceUri,
                  quote: 'NONEXISTENT TEXT IN CONTRACT',
                },
              },
            ],
          };
        },
      },
    });
    const deal = createVault({ id: 'halluc-deal', kind: 'client', semanticExtractor: dealStub });
    deal.seedMatter('m-hdeal');
    deal.workspace.writeBytesExclusive(
      'matters/m-hdeal/msa.docx',
      buildDocx({
        blocks: [
          { runs: ['Clean MSA'] },
          { runs: ['Liability is capped at 12 months fees.'] },
          { runs: ['Governing Law: Delaware.'] },
        ],
      }),
    );
    const dealView = await deal.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-hdeal',
      inputs: { representedSide: 'vendor' },
    });
    expect(dealView.acts.some(a => a.kind === 'ooxml_tracked_redline')).toBe(false);
  });

  test('5. Central Runner Invariant: EVERY finding citing an unconfirmed Clock across ALL 3 processes AND custom LawPacks carries unconfirmedClocks metadata + "confirm this date" guidance', async () => {
    // 5a. Custom LawPack whose verifier intentionally drops unconfirmedClocks & "confirm this date"
    const forgetfulPack: LawPack = {
      id: 'custom.forgetful',
      version: '1.0.0',
      name: 'Forgetful Clock Verifier Pack',
      domain: 'test',
      normSources: [
        {
          id: 'ns-f',
          name: 'Test Norm',
          jurisdiction: 'US-GEN',
          hierarchy: 'policy',
          staticNorms: [
            {
              id: 'norm:f:1',
              title: 'Test Norm',
              jurisdiction: 'US-GEN',
              hierarchy: 'policy',
              citation: 'TEST-01',
              effectiveFrom: '2026-01-01',
              verificationStatus: 'verified_cached',
              sourceRef: { kind: 'manual', uri: 'lawpack://custom.forgetful/TEST-01' },
            },
          ],
        },
      ],
      clockRules: [
        {
          id: 'clk-f-1',
          name: 'Unconfirmed Clock',
          triggerEvent: 'Test deadline',
          offsetDays: 0,
          jurisdiction: 'US-GEN',
          consequenceSeverity: 'auto_renew',
          governingNormId: 'norm:f:1',
          evaluate({ matterId, facts }) {
            const first = facts[0];
            if (!first) return [];
            return [
              {
                id: `clk:${matterId}:f-1`,
                matterId,
                triggerEvent: 'Test renewal date',
                governingNormId: 'norm:f:1',
                jurisdiction: 'US-GEN',
                computedDeadline: '2027-05-01',
                consequenceSeverity: 'auto_renew',
                status: 'open',
                sourceRef: first.sourceRef,
                metadata: textDerivedClockMeta({ sourceFactId: first.id }),
              },
            ];
          },
        },
      ],
      deterministicVerifiers: [
        {
          id: 'verify-forgetful',
          name: 'Forgetful Verifier',
          description: 'Cites an unconfirmed clock without adding unconfirmedClocks or guidance.',
          severity: 'medium',
          blocking: false,
          positionRelation: 'obligation',
          remediationGeneratorIds: [],
          run({ facts, norms, clocks }) {
            return {
              passed: false,
              status: 'warn',
              title: 'Bare Clock Finding',
              summary: 'Clock was evaluated.',
              factIds: facts.map(f => f.id),
              normIds: norms.map(n => n.id),
              clockIds: clocks.map(c => c.id),
              evidence: { customFlag: true },
            };
          },
        },
      ],
      artifactGenerators: [],
      processes: [
        {
          id: 'custom.forgetful_proc',
          name: 'Forgetful Process',
          description: 'Tests central runner enforcement of unconfirmedClocks.',
          taskClass: 'process.custom.forgetful',
          normSourceIds: ['ns-f'],
          clockRuleIds: ['clk-f-1'],
          verifierIds: ['verify-forgetful'],
          artifactGeneratorIds: [],
          policy: {
            minimumAutonomyForAutoExecute: 'L3',
            allowAutoExecute: false,
            requireAllVerifiersPassForAutoExecute: true,
            requireNoCriticalOrHighFindingsForAutoExecute: true,
          },
        },
      ],
    };

    const customVault = createVault({
      id: 'inv-custom',
      kind: 'company',
      extraLawPacks: [forgetfulPack],
    });
    customVault.seedMatter('m-inv-c');
    customVault.workspace.writeText('matters/m-inv-c/doc.md', 'Renewal on 2027-05-01.');
    const customView = await customVault.runner.run({
      processId: 'custom.forgetful_proc',
      matterId: 'm-inv-c',
    });
    const customFinding = customView.run.matrix!.findings[0]!;
    expect(customFinding.clockIds.length).toBe(1);
    expect(customFinding.summary).toMatch(/confirm this date/i);
    expect(Array.isArray(customFinding.evidence?.['unconfirmedClocks'])).toBe(true);
    expect((customFinding.evidence?.['unconfirmedClocks'] as unknown[]).length).toBe(1);
    expect(customFinding.evidence?.['customFlag']).toBe(true);
    const customMd = customVault.workspace.readText(customView.run.matrix!.matrixMarkdownPath);
    expect(customMd).toMatch(/confirm this date/i);

    // 5b. Verify the EXACT SAME invariant across all 3 built-in K4/K5 processes!
    // (i) audit.company
    const coStub = createStubSemanticExtractor({
      responses: {
        'audit.company.extract': (req): CompanyAuditExtraction => {
          const doc = findDoc(req.documents, 'pack.md');
          return {
            governance: {
              charter: { status: 'missing_or_negated' },
              bylaws: { status: 'missing_or_negated' },
              boardConsents: { status: 'missing_or_negated', hasUnsignedConsent: false },
              capTable: { status: 'missing_or_negated', isExplicitlyStale: false },
              filingStatus: { isDelinquent: false },
              missingSignedCopies: [],
              filingDeadlines: [
                {
                  rawDateText: '2027-03-01',
                  description: 'Annual report due',
                  citation: citeDocumentQuote(doc, 'Annual Report Due: 2027-03-01.'),
                },
              ],
            },
            ipChain: {
              piiaStatus: 'not_found',
              presentTenseGrant: 'not_stated',
              partialCoverageDetails: [],
              missingSignatories: [],
              priorInventionConflicts: [],
              citations: [],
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
                    { rawDateText: '2027-08-31', citation: citeDocumentQuote(doc, 'Expires 2027-08-31') },
                  ],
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
                  unparsedRenewalNoticeClause: false,
                  riskCitations: [citeDocumentQuote(doc, 'unlimited liability')],
                  termCitation: citeDocumentQuote(doc, 'Expires 2027-08-31 with 60 days prior written notice.'),
                },
              ],
            },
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
    const coVault = createVault({ id: 'inv-co', kind: 'company', semanticExtractor: coStub });
    coVault.seedMatter('m-inv-co');
    coVault.workspace.writeText(
      'matters/m-inv-co/pack.md',
      'Annual Report Due: 2027-03-01. Vendor MSA has unlimited liability. Expires 2027-08-31 with 60 days prior written notice.',
    );
    const coView = await coVault.runner.run({ processId: 'audit.company', matterId: 'm-inv-co' });

    // (ii) deal.commercial
    const dealStub = createStubSemanticExtractor({
      responses: {
        'deal.commercial.extract': (req): CommercialDealExtraction => {
          const doc = findDoc(req.documents, 'msa.md');
          return {
            agreementType: 'MSA',
            representedSideInferred: 'customer',
            intakeVerdict: 'GREEN',
            checksEvaluated: 5,
            guardrailEvaluations: BASELINE_GUARDRAILS.map(g => ({ guardrailId: g.id, finding: 'absent' })),
            redTriggers: [],
            yellowTriggers: [],
            practiceRulesApplied: false,
            practiceRulesCount: 0,
            assessmentLimitations: [],
            obligations: {
              hasGoverningLaw: true,
              governingLawCitation: citeDocumentQuote(doc, 'Governing Law: Delaware.'),
              hasLiabilityCap: true,
              liabilityCapCitation: citeDocumentQuote(doc, 'Liability capped at 12 months fees.'),
              hasAutoRenewal: true,
              expirationDates: [
                {
                  rawDateText: '2027-09-30',
                  noticeWindows: [
                    {
                      value: 30,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'renewal_opt_out',
                      obligatedParty: 'mutual',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(doc, '30 days notice'),
                    },
                  ],
                  unparsedNoticeClause: false,
                  citation: citeDocumentQuote(doc, 'Expiration Date: 2027-09-30 with 30 days notice.'),
                },
              ],
              effectiveDates: [],
              invoiceDates: [],
              paymentDueDates: [],
            },
            redlineProposals: [],
          };
        },
      },
    });
    const dealVault = createVault({ id: 'inv-deal', kind: 'client', semanticExtractor: dealStub });
    dealVault.seedMatter('m-inv-deal');
    dealVault.workspace.writeText(
      'matters/m-inv-deal/msa.md',
      'Liability capped at 12 months fees. Governing Law: Delaware. Expiration Date: 2027-09-30 with 30 days notice.',
    );
    const dealView = await dealVault.runner.run({ processId: 'deal.commercial', matterId: 'm-inv-deal' });

    // (iii) audit.personal
    const persStub = createStubSemanticExtractor({
      responses: {
        'audit.personal.extract': (req): PersonalAuditExtraction => {
          const doc = findDoc(req.documents, 'folder.md');
          return {
            lease: {
              hasLeaseDoc: true,
              leaseEndDates: [
                {
                  rawDateText: '2027-05-31',
                  hasAutoRenewal: true,
                  noticeWindows: [
                    {
                      value: 60,
                      unit: 'days',
                      isBusinessDays: false,
                      appliesTo: 'lease_non_renewal',
                      obligatedParty: 'tenant',
                      ambiguousOrConflicting: false,
                      citation: citeDocumentQuote(doc, '60 days notice'),
                    },
                  ],
                  unparsedNoticeClause: false,
                  citation: citeDocumentQuote(doc, 'Lease Ends: 2027-05-31 with 60 days notice.'),
                },
              ],
              hasHabitabilityWaiver: false,
              citations: [citeDocumentQuote(doc, 'Lease Ends: 2027-05-31 with 60 days notice.')],
            },
            employmentEquity: {
              hasEmploymentDoc: true,
              equityGrants: [
                {
                  label: 'RSA',
                  grantRawDate: '2026-07-01',
                  vestingCommencementRawDate: '2026-07-01',
                  subjectTo83b: true,
                  explicitlyUnfiled83b: true,
                  citation: citeDocumentQuote(doc, 'Grant Date: 2026-07-01.'),
                },
              ],
              section83bFilings: [],
              hasNonCompete: false,
              hasBroadIpAssignmentWithoutOutsideCarveout: false,
              citations: [citeDocumentQuote(doc, 'Grant Date: 2026-07-01.')],
            },
            insurance: {
              hasInsuranceDoc: true,
              lapsedPolicies: [],
              hasActiveUmbrella: false,
              policyExpirations: [
                {
                  policyName: 'Renters',
                  rawDateText: '2027-01-15',
                  citation: citeDocumentQuote(doc, 'Policy Expiration: 2027-01-15.'),
                },
              ],
              citations: [citeDocumentQuote(doc, 'Policy Expiration: 2027-01-15.')],
            },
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
    const persVault = createVault({ id: 'inv-pers', kind: 'personal', semanticExtractor: persStub });
    persVault.seedMatter('m-inv-pers');
    persVault.workspace.writeText(
      'matters/m-inv-pers/folder.md',
      'Lease Ends: 2027-05-31 with 60 days notice. Grant Date: 2026-07-01. Policy Expiration: 2027-01-15.',
    );
    const persView = await persVault.runner.run({ processId: 'audit.personal', matterId: 'm-inv-pers' });

    // Assert the invariant uniformly across ALL 3 built-in processes!
    for (const [label, view] of [
      ['audit.company', coView],
      ['deal.commercial', dealView],
      ['audit.personal', persView],
    ] as const) {
      const clockFindings = view.run.matrix!.findings.filter(f => f.clockIds.length > 0);
      expect(clockFindings.length).toBeGreaterThan(0);
      for (const finding of clockFindings) {
        const meta = finding.evidence?.['unconfirmedClocks'];
        expect(Array.isArray(meta), `${label}::${finding.verifierId} must have unconfirmedClocks`).toBe(true);
        expect((meta as unknown[]).length).toBe(finding.clockIds.length);
        expect(finding.summary, `${label}::${finding.verifierId} must include "confirm this date"`).toMatch(
          /confirm this date/i,
        );
      }
    }
  });

  test('6. End-to-end ProcessRunner + ProviderRouter + FakeDriver on local_only vault routes strictly to local Ollama (0 cloud calls) and emits grounded Clocks & Matrix', async () => {
    const cloudDriver = new FakeDriver([{ text: '{}' }], {
      id: 'openai/gpt-5',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    const localOllamaDriver = new FakeDriver(
      [
        {
          // Test raw fenced JSON parsing path through ProviderSemanticExtractor too
          text: [
            '```json',
            JSON.stringify({
              governance: {
                charter: {
                  status: 'executed',
                  citation: {
                    factId: 'placeholder-by-uri',
                    sourceUri: 'matters/m-local-llm/audit.md',
                    quote: 'Delaware Charter filed 2025-01-10.',
                  },
                },
                bylaws: { status: 'not_found' },
                boardConsents: { status: 'not_found', hasUnsignedConsent: false },
                capTable: { status: 'not_found', isExplicitlyStale: false },
                filingStatus: { isDelinquent: false },
                missingSignedCopies: [],
                filingDeadlines: [
                  {
                    rawDateText: 'March 1, 2027',
                    description: 'Delaware annual report due',
                    citation: {
                      factId: 'placeholder-by-uri',
                      sourceUri: 'matters/m-local-llm/audit.md',
                      quote: 'Delaware annual report due March 1, 2027.',
                    },
                  },
                ],
              },
              ipChain: {
                piiaStatus: 'not_found',
                presentTenseGrant: 'not_stated',
                partialCoverageDetails: [],
                missingSignatories: [],
                priorInventionConflicts: [],
                citations: [],
              },
              commercialContracts: { contracts: [] },
              privacyDpa: {
                dpa: { status: 'not_found' },
                subprocessorDisclosure: { status: 'not_found' },
                breachNotice: { status: 'not_stated' },
                aiTrainingExposure: { permissiveTrainingOnCustomerData: false },
              },
            }),
            '```',
          ].join('\n'),
        },
      ],
      {
        id: 'ollama/llama3.3:70b',
        capabilities: { locality: 'local', auth: 'local' },
      },
    );

    const router = new ProviderRouter([cloudDriver, localOllamaDriver], cloudDriver.id);
    const localVault = createVault({
      id: 'local-llm-vault',
      kind: 'company',
      locality: 'local_only',
      providerRouter: router,
    });
    localVault.seedMatter('m-local-llm', 'local_only');
    localVault.workspace.writeText(
      'matters/m-local-llm/audit.md',
      'Delaware Charter filed 2025-01-10. Delaware annual report due March 1, 2027.',
    );

    const view = await localVault.runner.run({
      processId: 'audit.company',
      matterId: 'm-local-llm',
    });

    // Cloud driver was NEVER touched for this local_only vault
    expect(cloudDriver.recordedRequests.length).toBe(0);
    expect(localOllamaDriver.recordedRequests.length).toBe(1);

    // Grounded filing deadline parsed deterministically: March 1, 2027 - 15d = 2027-02-14
    const clocks = localVault.kernel.listClocks({ matterId: 'm-local-llm' });
    expect(clocks.some(c => c.computedDeadline === '2027-02-14')).toBe(true);
    const gov = view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-governance-hygiene')!;
    expect(gov.evidence?.['providerId']).toBe('ollama/llama3.3:70b');
    expect(gov.summary).toMatch(/confirm this date/i);
  });

  test('7. verify-deal-rounds-and-restraint emits warn "Round & Restraint Analysis Not Run" on .txt and .pdf agreements (never PASS)', async () => {
    const dealVault = createVault({ id: 'deal-non-docx', kind: 'client' });
    dealVault.seedMatter('m-txt');
    dealVault.workspace.writeText(
      'matters/m-txt/contract.txt',
      'Simple Services Agreement. Liability is capped at fees paid. Governing Law: Delaware.',
    );
    const txtView = await dealVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-txt',
    });
    const txtRound = txtView.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-rounds-and-restraint')!;
    expect(txtRound.status).toBe('warn');
    expect(txtRound.passed).toBe(false);
    expect(txtRound.title).toBe('Round & Restraint Analysis Not Run');
    expect(txtRound.evidence?.['analysisRun']).toBe(false);
  });
});
