import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultKind, VaultManifest } from '@counsel-os/contracts';
import { openDocx, paragraphViews } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { FakeDriver, type FakeTurnScript, type ProviderDriver } from '@counsel-os/providers';
import { z } from 'zod';
import { WorkspaceStore } from '@counsel-os/storage';
import {
  BASELINE_GUARDRAILS,
  citeDocumentQuote,
  createDefaultProcessRegistries,
  createStubSemanticExtractor,
  ProcessRunner,
  ProviderSemanticExtractor,
  type CommercialDealExtraction,
  type CompanyAuditExtraction,
  type ExtractedNoticeWindow,
  type ExtractedRedlineProposal,
  type PersonalAuditExtraction,
  type SemanticCitation,
  type SemanticDocumentInput,
} from './index';

/**
 * Regression suite for the K5 grounding-integrity defects: a verbatim quote must bind the
 * extracted value, the redline location, and the verdict — not merely exist in the document.
 * Every fixture is synthetic.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

type Responses = NonNullable<Parameters<typeof createStubSemanticExtractor>[0]>['responses'];

function createVault(kind: VaultKind, opts: { responses?: Responses; provider?: ProviderDriver }) {
  const root = mkdtempSync(join(tmpdir(), `counsel-k5-grounding-${kind}-`));
  const manifest: VaultManifest = {
    version: 1,
    id: `grounding-${kind}`,
    name: `Synthetic ${kind} Vault`,
    kind,
    principal: 'Synthetic Principal LLC',
    defaultLocality: 'standard',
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
  const registries = createDefaultProcessRegistries();
  const runner = new ProcessRunner({
    workspace,
    kernel,
    lawPacks: registries.lawPacks,
    partnerConnectors: registries.partnerConnectors,
    vaultManifest: manifest,
    provider: opts.provider,
    semanticExtractor: opts.responses
      ? createStubSemanticExtractor({ responses: opts.responses })
      : undefined,
    now: () => new Date('2026-06-15T12:00:00.000Z'),
  });
  cleanups.push(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  workspace.writeText(
    'matters/m/matter.md',
    '---\ntitle: Synthetic Matter\nlocality: standard\ninteraction_mode: working\n---\n',
  );
  return { workspace, kernel, runner };
}

type Vault = ReturnType<typeof createVault>;

function docOf(docs: readonly SemanticDocumentInput[], suffix: string): SemanticDocumentInput {
  const hit = docs.find(d => d.sourceUri.endsWith(suffix));
  if (!hit) throw new Error(`Missing document ending with "${suffix}"`);
  return hit;
}

function findingOf(view: Awaited<ReturnType<ProcessRunner['run']>>, verifierId: string) {
  const hit = view.run.matrix?.findings.find(f => f.verifierId === verifierId);
  if (!hit) throw new Error(`Missing finding ${verifierId}`);
  return hit;
}

function issuesOf(finding: { evidence?: Record<string, unknown> }): string[] {
  return (finding.evidence?.['groundingIssues'] as string[] | undefined) ?? [];
}

// ── deal.commercial ─────────────────────────────────────────────────────────

type DealOverrides = Partial<Omit<CommercialDealExtraction, 'obligations'>> & {
  obligations?: Partial<CommercialDealExtraction['obligations']>;
};

function dealExtraction(over: DealOverrides = {}): CommercialDealExtraction {
  return {
    agreementType: 'MSA',
    representedSideInferred: 'unknown',
    intakeVerdict: 'GREEN',
    checksEvaluated: 5,
    guardrailEvaluations: BASELINE_GUARDRAILS.map(g => ({ guardrailId: g.id, finding: 'absent' })),
    redTriggers: [],
    yellowTriggers: [],
    practiceRulesApplied: false,
    practiceRulesCount: 0,
    assessmentLimitations: [],
    redlineProposals: [],
    ...over,
    obligations: {
      hasGoverningLaw: false,
      hasLiabilityCap: false,
      hasAutoRenewal: false,
      expirationDates: [],
      effectiveDates: [],
      invoiceDates: [],
      paymentDueDates: [],
      ...over.obligations,
    },
  };
}

function runDealText(
  text: string,
  build: (doc: SemanticDocumentInput, docs: readonly SemanticDocumentInput[]) => DealOverrides,
) {
  const vault = createVault('client', {
    responses: {
      'deal.commercial.extract': req => dealExtraction(build(docOf(req.documents, 'msa.md'), req.documents)),
    },
  });
  vault.workspace.writeText('matters/m/msa.md', text);
  return vault.runner
    .run({ processId: 'deal.commercial', matterId: 'm' })
    .then(view => ({ vault, view }));
}

async function runDealDocx(
  paragraphs: string[],
  build: (doc: SemanticDocumentInput, docs: readonly SemanticDocumentInput[]) => ExtractedRedlineProposal[],
  extraFiles: Record<string, string> = {},
) {
  const vault = createVault('client', {
    responses: {
      'deal.commercial.extract': req =>
        dealExtraction({ redlineProposals: build(docOf(req.documents, 'msa.docx'), req.documents) }),
    },
  });
  vault.workspace.writeBytesExclusive(
    'matters/m/msa.docx',
    buildDocx({ blocks: paragraphs.map(p => ({ runs: [p] })) }),
  );
  for (const [name, text] of Object.entries(extraFiles)) {
    vault.workspace.writeText(`matters/m/${name}`, text);
  }
  const view = await vault.runner.run({
    processId: 'deal.commercial',
    matterId: 'm',
    inputs: { representedSide: 'vendor' },
  });
  const act = view.acts.find(a => a.kind === 'ooxml_tracked_redline');
  const revised = act
    ? paragraphViews(openDocx(vault.workspace.readBytes(act.artifactPaths[0]!))).map(p => p.revised)
    : null;
  return { vault, view, act, revised };
}

function proposal(
  citation: SemanticCitation,
  over: Partial<ExtractedRedlineProposal> = {},
): ExtractedRedlineProposal {
  return {
    current: 'unlimited liability',
    proposed: 'liability capped at 12 months of fees',
    mode: 'edit',
    rationale: 'Cap vendor liability.',
    obligatedParty: 'vendor',
    isProtectiveNegation: false,
    benefitsCounterparty: false,
    citation,
    ...over,
  };
}

const PROTECTIVE = 'In no event shall Vendor have unlimited liability under this Agreement.';
const EXPOSING = 'Vendor assumes unlimited liability for data incidents.';

describe('K5 grounding integrity 1: a redline edits only the clause that its citation quotes', () => {
  test('edits the cited exposing clause and leaves an earlier protective clause unchanged', async () => {
    const { revised } = await runDealDocx([PROTECTIVE, EXPOSING], doc => [
      proposal(citeDocumentQuote(doc, EXPOSING)),
    ]);
    expect(revised).toEqual([
      PROTECTIVE,
      'Vendor assumes liability capped at 12 months of fees for data incidents.',
    ]);
  });

  test('edits the cited sentence when both clauses are in one paragraph', async () => {
    const { revised } = await runDealDocx([`${PROTECTIVE} ${EXPOSING}`], doc => [
      proposal(citeDocumentQuote(doc, EXPOSING)),
    ]);
    expect(revised).toEqual([
      `${PROTECTIVE} Vendor assumes liability capped at 12 months of fees for data incidents.`,
    ]);
  });

  test('locates a quote that spans two paragraphs', async () => {
    const { revised } = await runDealDocx([PROTECTIVE, 'Section 9. Data.', EXPOSING], doc => {
      const start = doc.content.indexOf('Section 9. Data.');
      return [proposal(citeDocumentQuote(doc, doc.content.slice(start).trim()))];
    });
    expect(revised?.[0]).toBe(PROTECTIVE);
    expect(revised?.[2]).toContain('liability capped at 12 months of fees');
  });

  test('rejects a proposal whose current text is outside its own quote', async () => {
    const { act, view } = await runDealDocx([PROTECTIVE, EXPOSING, 'Vendor shall keep records.'], doc => [
      proposal(citeDocumentQuote(doc, 'Vendor shall keep records.')),
    ]);
    expect(act).toBeUndefined();
    expect(issuesOf(findingOf(view, 'verify-deal-governed-intake')).join(' ')).toMatch(/redlineProposal/);
  });

  test('rejects a proposal that cites a document other than the primary agreement', async () => {
    const { act, view } = await runDealDocx(
      [PROTECTIVE],
      (_doc, docs) => [proposal(citeDocumentQuote(docOf(docs, 'side-letter.md'), EXPOSING))],
      { 'side-letter.md': EXPOSING },
    );
    expect(act).toBeUndefined();
    expect(issuesOf(findingOf(view, 'verify-deal-governed-intake')).join(' ')).toMatch(/redlineProposal/);
  });

  test('does not edit when the quoted clause occurs more than once', async () => {
    const { act, view } = await runDealDocx([EXPOSING, 'Exhibit A.', EXPOSING], doc => [
      proposal(citeDocumentQuote(doc, EXPOSING)),
    ]);
    expect(act).toBeUndefined();
    expect(issuesOf(findingOf(view, 'verify-deal-governed-intake')).join(' ')).toMatch(/ambiguous/i);
  });

  test('comments but does not edit when the current text occurs twice in the quote', async () => {
    const both = `${PROTECTIVE} ${EXPOSING}`;
    const { revised, act } = await runDealDocx([both], doc => [proposal(citeDocumentQuote(doc, both))]);
    expect(act?.title).toMatch(/Review Comments/);
    expect(revised).toEqual([both]);
  });

  test('does not edit text that another proposal marks as a protective negation', async () => {
    const { revised } = await runDealDocx([PROTECTIVE, EXPOSING], doc => [
      proposal(citeDocumentQuote(doc, PROTECTIVE), { isProtectiveNegation: true }),
      proposal(citeDocumentQuote(doc, PROTECTIVE)),
    ]);
    if (revised) expect(revised).toEqual([PROTECTIVE, EXPOSING]);
  });

  for (const [name, over] of [
    ['text outside its quote', { current: 'Text that is not in the quote.' }],
    ['a fabricated quote', { citation: { quote: 'A fabricated protective clause.' } }],
  ] as const) {
    test(`a protective marker with ${name} still prevents the text edit`, async () => {
      const { revised, act, view } = await runDealDocx([PROTECTIVE, EXPOSING], doc => {
        const marker = proposal(citeDocumentQuote(doc, EXPOSING), { isProtectiveNegation: true });
        return [
          {
            ...marker,
            ...over,
            citation: { ...marker.citation, ...('citation' in over ? over.citation : {}) },
          },
          proposal(citeDocumentQuote(doc, EXPOSING)),
        ];
      });
      expect(act?.title).toMatch(/Review Comments/);
      expect(revised).toEqual([PROTECTIVE, EXPOSING]);
      if ('citation' in over) {
        expect(issuesOf(findingOf(view, 'verify-deal-governed-intake')).join(' ')).toMatch(/redlineProposal/);
      }
    });
  }

  test('a protective marker that quotes a different clause still prevents the text edit', async () => {
    const { revised, act, view } = await runDealDocx([PROTECTIVE, EXPOSING], doc => [
      proposal(citeDocumentQuote(doc, PROTECTIVE), { isProtectiveNegation: true, current: EXPOSING }),
      proposal(citeDocumentQuote(doc, EXPOSING)),
    ]);
    expect(act?.title).toMatch(/Review Comments/);
    expect(revised).toEqual([PROTECTIVE, EXPOSING]);
    expect(issuesOf(findingOf(view, 'verify-deal-governed-intake')).join(' ')).toMatch(/protective clause/);
  });

  test('does not accept part of a word as the current text', async () => {
    const { act } = await runDealDocx([EXPOSING], doc => [
      proposal(citeDocumentQuote(doc, EXPOSING), { current: 'limited liability' }),
    ]);
    expect(act).toBeUndefined();
  });
});

describe('K5 grounding integrity 2: the governed intake verdict comes from grounded evidence', () => {
  const TEXT = 'Vendor accepts unlimited liability for all claims.';
  const trigger = (citation: SemanticCitation) => ({
    id: 'uncapped',
    rule: 'Uncapped liability',
    explanation: 'Vendor exposure is unlimited.',
    citation,
  });
  const fabricated = (doc: SemanticDocumentInput) =>
    citeDocumentQuote(doc, 'This sentence is not in the agreement.');

  test('a dropped red trigger on a GREEN verdict gives warn, and the evidence has the grounding issue', async () => {
    const { view } = await runDealText(TEXT, doc => ({ redTriggers: [trigger(fabricated(doc))] }));
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('warn');
    expect(f.passed).toBe(false);
    expect(issuesOf(f).length).toBe(1);
  });

  test('a grounded red trigger on a GREEN verdict gives RED', async () => {
    const { view } = await runDealText(TEXT, doc => ({
      disposition: 'Approved for signature',
      redTriggers: [trigger(citeDocumentQuote(doc, TEXT))],
    }));
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('fail');
    expect(f.evidence?.['verdict']).toBe('RED');
    expect(f.title).not.toMatch(/Approved for signature/);
  });

  test('a grounded yellow trigger on a GREEN verdict gives YELLOW', async () => {
    const { view } = await runDealText(TEXT, doc => ({
      yellowTriggers: [trigger(citeDocumentQuote(doc, TEXT))],
    }));
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('warn');
    expect(f.evidence?.['verdict']).toBe('YELLOW');
  });

  test('zero checks or a stated limitation never gives PASS', async () => {
    for (const over of [
      { checksEvaluated: 0, assessmentLimitations: ['Could not read the agreement'] },
      { checksEvaluated: 0 },
      { assessmentLimitations: ['Exhibit B was not supplied'] },
    ]) {
      const { view } = await runDealText(TEXT, () => over);
      const f = findingOf(view, 'verify-deal-governed-intake');
      expect(f.status).toBe('warn');
      expect(f.summary).not.toMatch(/passed/i);
    }
  });

  test('a GREEN verdict with a grounded redline of the same agreement needs review', async () => {
    const { view, act } = await runDealDocx([EXPOSING], doc => [proposal(citeDocumentQuote(doc, EXPOSING))]);
    expect(act).toBeDefined();
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('warn');
    expect(f.evidence?.['verdict']).toBe('NEEDS_REVIEW');
    expect(f.summary).toContain('"unlimited liability"');
  });

  test('a GREEN verdict with a redline that grounding rejects needs review', async () => {
    const SAFE = 'Liability is capped at fees paid.';
    const rejected: Array<(doc: SemanticDocumentInput) => ExtractedRedlineProposal> = [
      doc => proposal(fabricated(doc)),
      doc => proposal(citeDocumentQuote(doc, SAFE)),
      doc => proposal(fabricated(doc), { isProtectiveNegation: true }),
      doc => proposal(citeDocumentQuote(doc, SAFE), { isProtectiveNegation: true }),
    ];
    for (const make of rejected) {
      const { view } = await runDealDocx([EXPOSING, SAFE], doc => [make(doc)]);
      const f = findingOf(view, 'verify-deal-governed-intake');
      expect(f.evidence?.['verdict']).toBe('NEEDS_REVIEW');
      expect(f.summary).toMatch(/without a grounded clause: "unlimited liability"/);
    }
    const other = await runDealDocx(
      [SAFE],
      (_, docs) => [proposal(citeDocumentQuote(docOf(docs, 'sow.md'), EXPOSING))],
      { 'sow.md': EXPOSING },
    );
    expect(findingOf(other.view, 'verify-deal-governed-intake').evidence?.['verdict']).toBe('NEEDS_REVIEW');
  });

  test('a GREEN verdict with only a grounded protective marker still gives PASS', async () => {
    const { view } = await runDealDocx([PROTECTIVE], doc => [
      proposal(citeDocumentQuote(doc, PROTECTIVE), { isProtectiveNegation: true }),
    ]);
    expect(findingOf(view, 'verify-deal-governed-intake').status).toBe('pass');
  });

  test('a supported GREEN verdict still gives PASS and reports an empty grounding issue list', async () => {
    const { view } = await runDealText('Liability is capped at fees paid.', () => ({}));
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('pass');
    expect(f.evidence?.['groundingIssues']).toEqual([]);
  });
});

// ── Value binding ───────────────────────────────────────────────────────────

function noticeWindow(citation: SemanticCitation, over: Partial<ExtractedNoticeWindow> = {}): ExtractedNoticeWindow {
  return {
    value: 90,
    unit: 'days',
    isBusinessDays: false,
    appliesTo: 'renewal_opt_out',
    obligatedParty: 'mutual',
    ambiguousOrConflicting: false,
    citation,
    ...over,
  };
}

function personalExtraction(over: {
  lease?: Partial<PersonalAuditExtraction['lease']>;
  employmentEquity?: Partial<PersonalAuditExtraction['employmentEquity']>;
  insurance?: Partial<PersonalAuditExtraction['insurance']>;
}): PersonalAuditExtraction {
  return {
    lease: { hasLeaseDoc: true, leaseEndDates: [], hasHabitabilityWaiver: false, citations: [], ...over.lease },
    employmentEquity: {
      hasEmploymentDoc: true,
      equityGrants: [],
      section83bFilings: [],
      hasNonCompete: false,
      hasBroadIpAssignmentWithoutOutsideCarveout: false,
      citations: [],
      ...over.employmentEquity,
    },
    insurance: {
      hasInsuranceDoc: true,
      lapsedPolicies: [],
      hasActiveUmbrella: false,
      policyExpirations: [],
      citations: [],
      ...over.insurance,
    },
    estate: {
      willOrTrust: { status: 'not_found' },
      durableFinancialPoa: { status: 'not_found' },
      advanceHealthcareDirective: { status: 'not_found' },
      beneficiaryDesignations: { status: 'not_found' },
    },
  };
}

async function runPersonal(
  files: Record<string, string>,
  build: (docs: readonly SemanticDocumentInput[]) => Parameters<typeof personalExtraction>[0],
) {
  const vault = createVault('personal', {
    responses: { 'audit.personal.extract': req => personalExtraction(build(req.documents)) },
  });
  for (const [name, text] of Object.entries(files)) vault.workspace.writeText(`matters/m/${name}`, text);
  const view = await vault.runner.run({ processId: 'audit.personal', matterId: 'm' });
  return { vault, view };
}

type Grant = PersonalAuditExtraction['employmentEquity']['equityGrants'][number];
type Filing = PersonalAuditExtraction['employmentEquity']['section83bFilings'][number];

function grant(citation: SemanticCitation, over: Partial<Grant> = {}): Grant {
  return {
    label: 'Founder RSA',
    grantRawDate: '2026-01-02',
    subjectTo83b: true,
    explicitlyUnfiled83b: false,
    citation,
    ...over,
  };
}

function filing(citation: SemanticCitation, over: Partial<Filing> = {}): Filing {
  return {
    filingRawDate: '2026-01-15',
    filedDirectlyWithIrs: true,
    isPastTenseActualFiling: true,
    isDatelessReceipt: false,
    isStandaloneReceipt: false,
    citation,
    ...over,
  };
}

const deadlines = (vault: Vault) => vault.kernel.listClocks({ matterId: 'm' }).map(c => c.computedDeadline);

describe('K5 grounding integrity 3: extracted dates and numbers must be in their own quotes', () => {
  test('deal.commercial: a false expiration date makes no Clock and a false notice value needs review', async () => {
    const text = 'This Agreement expires on 2027-09-30. Renewal requires 90 days prior written notice.';
    const falseDate = await runDealText(text, doc => ({
      obligations: {
        expirationDates: [
          {
            rawDateText: '2029-12-31',
            noticeWindows: [],
            unparsedNoticeClause: false,
            citation: citeDocumentQuote(doc, 'This Agreement expires on 2027-09-30.'),
          },
        ],
      },
    }));
    expect(deadlines(falseDate.vault)).toEqual([]);
    expect(issuesOf(findingOf(falseDate.view, 'verify-deal-obligations-compiled')).join(' ')).toMatch(/2029-12-31/);

    const falseNotice = await runDealText(text, doc => ({
      obligations: {
        expirationDates: [
          {
            rawDateText: '2027-09-30',
            noticeWindows: [noticeWindow(citeDocumentQuote(doc, '90 days prior written notice'), { value: 10 })],
            unparsedNoticeClause: false,
            citation: citeDocumentQuote(doc, 'This Agreement expires on 2027-09-30.'),
          },
        ],
      },
    }));
    const clock = falseNotice.vault.kernel
      .listClocks({ matterId: 'm' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out')!;
    expect(clock.metadata?.['noticeWindowNeedsReview']).toBe(true);
    // The safe deadline uses the period that the quote states (90 days), not the false value (10 days).
    expect(clock.computedDeadline).toBe('2027-07-02');
    expect(issuesOf(findingOf(falseNotice.view, 'verify-deal-obligations-compiled')).join(' ')).toMatch(/notice/i);
  });

  test('deal.commercial: false net days, survival years, and invoice dates make no Clock', async () => {
    const text =
      'This Agreement is effective 2026-01-01. Invoices dated 2026-07-01 are payable Net 45. Confidentiality survives three (3) years.';
    const build = (net: number, years: number, invoice: string) =>
      runDealText(text, doc => ({
        obligations: {
          netPaymentDays: net,
          paymentCitation: citeDocumentQuote(doc, 'payable Net 45'),
          confidentialitySurvivalYears: years,
          confidentialityCitation: citeDocumentQuote(doc, 'Confidentiality survives three (3) years.'),
          effectiveDates: [
            { rawDateText: 'January 1, 2026', citation: citeDocumentQuote(doc, 'effective 2026-01-01') },
          ],
          invoiceDates: [{ rawDateText: invoice, citation: citeDocumentQuote(doc, 'Invoices dated 2026-07-01') }],
        },
      }));
    expect(deadlines((await build(45, 3, '2026-07-01')).vault).sort()).toEqual(['2026-08-15', '2029-01-01']);
    expect(deadlines((await build(15, 7, '2026-07-01')).vault)).toEqual([]);
    expect(deadlines((await build(45, 3, '2026-09-01')).vault)).toEqual(['2029-01-01']);
  });

  test('audit.personal: a filing date that is absent from its quote never clears the fatal § 83(b) window', async () => {
    const run = (filingRawDate: string) =>
      runPersonal(
        {
          'equity.md':
            'Restricted stock Grant Date: 2026-01-02. The election was mailed to the IRS on 2026-04-20 by certified mail.',
        },
        docs => {
          const doc = docOf(docs, 'equity.md');
          return {
            employmentEquity: {
              equityGrants: [grant(citeDocumentQuote(doc, 'Grant Date: 2026-01-02.'))],
              section83bFilings: [
                filing(citeDocumentQuote(doc, 'was mailed to the IRS on 2026-04-20 by certified mail'), {
                  filingRawDate,
                }),
              ],
            },
          };
        },
      );
    const falseDate = findingOf((await run('2026-01-15')).view, 'verify-pers-employment-equity');
    expect(falseDate.evidence?.['is83bFiled']).toBe(false);
    expect(falseDate.evidence?.['timely83bGrants']).toEqual([]);
    expect(falseDate.severity).toBe('high');
    expect(falseDate.title).not.toMatch(/within window/i);
    expect(issuesOf(falseDate).join(' ')).toMatch(/2026-01-15/);

    const trueDate = findingOf((await run('2026-04-20')).view, 'verify-pers-employment-equity');
    expect(trueDate.status).toBe('fail');
    expect(trueDate.severity).toBe('critical');
    expect(trueDate.evidence?.['late83b']).toBe(true);
  });

  test('audit.personal: a filing quote that also has a date after the window does not clear the grant', async () => {
    const { view } = await runPersonal(
      {
        'equity.md':
          'Grant Date: 2026-01-02. Election signed 2026-01-15 and mailed to the IRS on 2026-04-20.',
      },
      docs => {
        const doc = docOf(docs, 'equity.md');
        return {
          employmentEquity: {
            equityGrants: [grant(citeDocumentQuote(doc, 'Grant Date: 2026-01-02.'))],
            section83bFilings: [
              filing(citeDocumentQuote(doc, 'Election signed 2026-01-15 and mailed to the IRS on 2026-04-20.')),
            ],
          },
        };
      },
    );
    const f = findingOf(view, 'verify-pers-employment-equity');
    expect(f.evidence?.['is83bFiled']).toBe(false);
    expect(f.evidence?.['unconfirmed83b']).toBe(true);
  });

  test('audit.personal: a false grant date or referenced grant date does not clear a grant', async () => {
    const files = {
      'grants.md': 'Grant A Date: 2026-06-01. Grant B Date: 2026-06-05.',
      'receipt.md': 'IRS certified mail receipt postmarked 2026-06-12.',
    };
    // The receipt names no grant, so the model cannot link it to Grant A.
    const linked = await runPersonal(files, docs => {
      const grants = docOf(docs, 'grants.md');
      return {
        employmentEquity: {
          equityGrants: [
            grant(citeDocumentQuote(grants, 'Grant A Date: 2026-06-01.'), { label: 'Grant A', grantRawDate: '2026-06-01' }),
            grant(citeDocumentQuote(grants, 'Grant B Date: 2026-06-05.'), { label: 'Grant B', grantRawDate: '2026-06-05' }),
          ],
          section83bFilings: [
            filing(citeDocumentQuote(docOf(docs, 'receipt.md'), 'IRS certified mail receipt postmarked 2026-06-12.'), {
              filingRawDate: '2026-06-12',
              isStandaloneReceipt: true,
              referencedGrantRawDate: '2026-06-01',
            }),
          ],
        },
      };
    });
    const linkedFinding = findingOf(linked.view, 'verify-pers-employment-equity');
    expect(linkedFinding.evidence?.['timely83bGrants']).toEqual([]);
    expect(linkedFinding.evidence?.['is83bFiled']).toBe(false);

    const falseGrant = await runPersonal(files, docs => ({
      employmentEquity: {
        equityGrants: [grant(citeDocumentQuote(docOf(docs, 'grants.md'), 'Grant A Date: 2026-06-01.'), { grantRawDate: '2026-06-10' })],
      },
    }));
    expect(deadlines(falseGrant.vault)).toEqual([]);
    expect(findingOf(falseGrant.view, 'verify-pers-employment-equity').evidence?.['unconfirmed83b']).toBe(true);
  });

  test('audit.personal: one filing in the grant document does not clear two grants', async () => {
    const { view } = await runPersonal(
      { 'equity.md': 'Grant A Date: 2026-06-01. Grant B Date: 2026-06-05. Election mailed to the IRS on 2026-06-12.' },
      docs => {
        const doc = docOf(docs, 'equity.md');
        return {
          employmentEquity: {
            equityGrants: [
              grant(citeDocumentQuote(doc, 'Grant A Date: 2026-06-01.'), { label: 'Grant A', grantRawDate: '2026-06-01' }),
              grant(citeDocumentQuote(doc, 'Grant B Date: 2026-06-05.'), { label: 'Grant B', grantRawDate: '2026-06-05' }),
            ],
            section83bFilings: [
              filing(citeDocumentQuote(doc, 'Election mailed to the IRS on 2026-06-12.'), { filingRawDate: '2026-06-12' }),
            ],
          },
        };
      },
    );
    const f = findingOf(view, 'verify-pers-employment-equity');
    expect(f.evidence?.['timely83bGrants']).toEqual([]);
    expect(f.evidence?.['unconfirmed83b']).toBe(true);
  });

  /** Runs § 83(b) matching for grants and filings that are in one document. */
  async function match83b(
    text: string,
    grantDates: string[],
    filings: Array<{ quote: string; over: Partial<Filing>; refQuote?: string }>,
  ) {
    const { view } = await runPersonal({ 'equity.md': text }, docs => {
      const doc = docOf(docs, 'equity.md');
      return {
        employmentEquity: {
          equityGrants: grantDates.map((d, i) =>
            grant(citeDocumentQuote(doc, `Grant ${i + 1}: ${d}.`), { label: `Grant ${i + 1}`, grantRawDate: d }),
          ),
          section83bFilings: filings.map(f =>
            filing(citeDocumentQuote(doc, f.quote), {
              ...f.over,
              ...(f.refQuote ? { referencedGrantCitation: citeDocumentQuote(doc, f.refQuote) } : {}),
            }),
          ),
        },
      };
    });
    const found = findingOf(view, 'verify-pers-employment-equity');
    return (found.evidence?.['timely83bGrants'] as Array<{ label: string }>).map(g => g.label);
  }

  test('audit.personal: a partial grant reference does not identify a grant', async () => {
    const text = 'Grant 1: 2026-01-02. Grant 2: 2026-01-05. 2026 election mailed to the IRS on 2026-01-15.';
    const quote = '2026 election mailed to the IRS on 2026-01-15.';
    expect(
      await match83b(text, ['2026-01-02', '2026-01-05'], [
        { quote, over: { filingRawDate: '2026-01-15', referencedGrantRawDate: '2026' }, refQuote: quote },
      ]),
    ).toEqual([]);
  });

  test('audit.personal: one filing that is extracted twice does not clear two grants', async () => {
    const text = 'Grant 1: 2026-01-02. Grant 2: 2026-01-05. Election mailed to the IRS on 2026-01-15 by certified mail.';
    const over = { filingRawDate: '2026-01-15' };
    expect(
      await match83b(text, ['2026-01-02', '2026-01-05'], [
        { quote: 'Election mailed to the IRS on 2026-01-15', over },
        { quote: 'mailed to the IRS on 2026-01-15 by certified mail', over },
      ]),
    ).toEqual([]);
  });

  test('audit.personal: two filings do not clear a chain of three grants, and three filings do', async () => {
    const text =
      'Grant 1: 2026-01-02. Grant 2: 2026-01-20. Grant 3: 2026-02-10. ' +
      'Mailed to the IRS on 2026-01-25. Mailed to the IRS on 2026-02-15. Mailed to the IRS on 2026-02-20.';
    const dates = ['2026-01-02', '2026-01-20', '2026-02-10'];
    const mailed = (d: string) => ({ quote: `Mailed to the IRS on ${d}.`, over: { filingRawDate: d } });
    expect(await match83b(text, dates, [mailed('2026-01-25'), mailed('2026-02-15')])).toEqual([]);
    expect(
      await match83b(text, dates, [mailed('2026-01-25'), mailed('2026-02-15'), mailed('2026-02-20')]),
    ).toEqual(['Grant 1', 'Grant 2', 'Grant 3']);
  });

  test('audit.personal: false lease, policy, vesting, and cliff dates make no Clock', async () => {
    const text =
      'Lease ends 2027-04-30. Policy expires 2026-12-31. Vesting starts 2026-06-10 with a cliff on 2027-06-10.';
    const run = (shift: boolean) =>
      runPersonal({ 'folder.md': text }, docs => {
        const doc = docOf(docs, 'folder.md');
        const pick = (good: string, bad: string) => (shift ? bad : good);
        return {
          lease: {
            leaseEndDates: [
              {
                rawDateText: pick('2027-04-30', '2028-04-30'),
                hasAutoRenewal: false,
                noticeWindows: [],
                unparsedNoticeClause: false,
                citation: citeDocumentQuote(doc, 'Lease ends 2027-04-30.'),
              },
            ],
          },
          employmentEquity: {
            equityGrants: [
              grant(citeDocumentQuote(doc, 'Vesting starts 2026-06-10 with a cliff on 2027-06-10.'), {
                subjectTo83b: false,
                grantRawDate: undefined,
                vestingCommencementRawDate: pick('2026-06-10', '2025-06-10'),
                explicitCliffRawDate: pick('2027-06-10', '2028-06-10'),
              }),
            ],
          },
          insurance: {
            policyExpirations: [
              {
                rawDateText: pick('2026-12-31', '2028-12-31'),
                citation: citeDocumentQuote(doc, 'Policy expires 2026-12-31.'),
              },
            ],
          },
        };
      });
    expect(deadlines((await run(false)).vault).sort()).toEqual(['2026-12-01', '2027-03-01', '2027-06-10']);
    const bad = await run(true);
    expect(deadlines(bad.vault)).toEqual([]);
    for (const id of ['verify-pers-residential-lease', 'verify-pers-employment-equity', 'verify-pers-insurance-declarations']) {
      const f = findingOf(bad.view, id);
      expect(f.evidence?.['proseConfirmOnly']).toBeUndefined();
      expect(f.summary).toMatch(/need review/i);
    }
  });

  test('audit.personal: false exercise days, holdover percent, and liability limit are not used', async () => {
    const text =
      'Options expire three (3) months after termination. Holdover rent is double the monthly rent. Personal liability limit: $100,000.';
    const run = (pte: number, holdover: number, limit: number) =>
      runPersonal({ 'folder.md': text }, docs => {
        const doc = docOf(docs, 'folder.md');
        return {
          lease: {
            holdoverMultiplierPercent: holdover,
            holdoverCitation: citeDocumentQuote(doc, 'Holdover rent is double the monthly rent.'),
          },
          employmentEquity: {
            postTerminationExerciseDays: pte,
            pteCitation: citeDocumentQuote(doc, 'Options expire three (3) months after termination.'),
          },
          insurance: {
            primaryLiabilityLimitUsd: limit,
            liabilityLimitCitation: citeDocumentQuote(doc, 'Personal liability limit: $100,000.'),
          },
        };
      });
    const good = (await run(90, 200, 100_000)).view;
    expect(findingOf(good, 'verify-pers-employment-equity').evidence?.['hasShortPte']).toBe(true);
    expect(findingOf(good, 'verify-pers-residential-lease').evidence?.['hasPunitiveHoldover']).toBe(true);
    expect(findingOf(good, 'verify-pers-insurance-declarations').evidence?.['liabilityLimit']).toBe(100_000);

    const bad = (await run(365, 100, 1_000_000)).view;
    for (const id of ['verify-pers-residential-lease', 'verify-pers-employment-equity', 'verify-pers-insurance-declarations']) {
      const f = findingOf(bad, id);
      expect(f.evidence?.['proseConfirmOnly']).toBeUndefined();
      expect(f.summary).toMatch(/need review/i);
    }
    expect(findingOf(bad, 'verify-pers-insurance-declarations').evidence?.['liabilityLimit']).toBeNull();
  });
});

// ── audit.company ───────────────────────────────────────────────────────────

type Contract = CompanyAuditExtraction['commercialContracts']['contracts'][number];

/** A fully grounded clean data room. Each test changes one value. */
const COMPANY_TEXT = [
  'Certificate of Incorporation filed and Bylaws adopted.',
  'Unanimous Written Consent of the Board executed.',
  'Capitalization Table reconciled 2026-06-01.',
  'Annual Report Due: 2027-03-01.',
  'Each contributor signed a PIIA and hereby assigns all work product.',
  'Liability is capped at fees paid.',
  'The term expires 2027-06-30.',
  'Either party may stop renewal with 30 days prior written notice.',
  'Executed Data Processing Addendum on file.',
  'Published subprocessor list maintained.',
  'Breach notice within 48 hours.',
  'Vendor shall not train AI models on customer data.',
].join('\n');

async function runCompany(mutate: (x: CompanyAuditExtraction, doc: SemanticDocumentInput) => void) {
  const vault = createVault('company', {
    responses: {
      'audit.company.extract': (req): CompanyAuditExtraction => {
        const doc = docOf(req.documents, 'room.md');
        const cite = (q: string) => citeDocumentQuote(doc, q);
        const contract: Contract = {
          factId: doc.factId,
          sourceUri: doc.sourceUri,
          hasLiabilityCap: true,
          hasUncappedLiability: false,
          hasMfnOrExclusivity: false,
          hasChangeOfControlTrap: false,
          hasAutoRenewal: true,
          hasFixedTermOrNoAutoRenew: false,
          expirationDates: [{ rawDateText: '2027-06-30', citation: cite('The term expires 2027-06-30.') }],
          noticeWindows: [noticeWindow(cite('30 days prior written notice'), { value: 30 })],
          unparsedRenewalNoticeClause: false,
          riskCitations: [],
          liabilityCitation: cite('Liability is capped at fees paid.'),
        };
        const x: CompanyAuditExtraction = {
          governance: {
            charter: { status: 'executed', citation: cite('Certificate of Incorporation filed') },
            bylaws: { status: 'executed', citation: cite('Bylaws adopted') },
            boardConsents: {
              status: 'executed',
              hasUnsignedConsent: false,
              citation: cite('Unanimous Written Consent of the Board executed.'),
            },
            capTable: {
              status: 'executed',
              lastUpdatedRawDate: '2026-06-01',
              isExplicitlyStale: false,
              citation: cite('Capitalization Table reconciled 2026-06-01.'),
            },
            filingStatus: { isDelinquent: false },
            missingSignedCopies: [],
            filingDeadlines: [
              { rawDateText: '2027-03-01', description: 'Annual report', citation: cite('Annual Report Due: 2027-03-01.') },
            ],
          },
          ipChain: {
            piiaStatus: 'executed_complete',
            presentTenseGrant: 'present_tense',
            partialCoverageDetails: [],
            missingSignatories: [],
            priorInventionConflicts: [],
            citations: [cite('Each contributor signed a PIIA and hereby assigns all work product.')],
          },
          commercialContracts: { contracts: [contract] },
          privacyDpa: {
            dpa: { status: 'executed', citation: cite('Executed Data Processing Addendum on file.') },
            subprocessorDisclosure: { status: 'executed', citation: cite('Published subprocessor list maintained.') },
            breachNotice: {
              status: 'contractual_commitment',
              hours: 48,
              citation: cite('Breach notice within 48 hours.'),
            },
            aiTrainingExposure: {
              permissiveTrainingOnCustomerData: false,
              citation: cite('Vendor shall not train AI models on customer data.'),
            },
          },
        };
        mutate(x, doc);
        return x;
      },
    },
  });
  vault.workspace.writeText('matters/m/room.md', COMPANY_TEXT);
  const view = await vault.runner.run({ processId: 'audit.company', matterId: 'm' });
  return { vault, view };
}

describe('K5 grounding integrity 3 (audit.company): values and risks are bound to their quotes', () => {
  test('the clean baseline has only confirm-the-original findings', async () => {
    const { vault, view } = await runCompany(() => {});
    expect(deadlines(vault).sort()).toEqual(['2027-02-14', '2027-05-31']);
    for (const f of view.run.matrix!.findings) expect(f.evidence?.['proseConfirmOnly']).toBe(true);
  });

  test('each expiration date needs its own citation; a notice-window citation is not sufficient', async () => {
    const { vault, view } = await runCompany((x, doc) => {
      x.commercialContracts.contracts[0]!.expirationDates = [
        { rawDateText: '2031-01-01', citation: citeDocumentQuote(doc, '30 days prior written notice') },
      ];
    });
    expect(deadlines(vault)).toEqual(['2027-02-14']);
    const f = findingOf(view, 'verify-co-commercial-contracts');
    expect(f.evidence?.['proseConfirmOnly']).toBeUndefined();
    expect(issuesOf(f).join(' ')).toMatch(/2031-01-01/);
  });

  test('false notice, filing-deadline, cap-table, and breach-hour values need review', async () => {
    const notice = await runCompany(x => {
      x.commercialContracts.contracts[0]!.noticeWindows[0]!.value = 5;
    });
    expect(deadlines(notice.vault)).toContain('2027-05-31');
    expect(findingOf(notice.view, 'verify-co-commercial-contracts').title).toMatch(/Require Review/);

    const gov = await runCompany(x => {
      x.governance.filingDeadlines[0]!.rawDateText = '2028-03-01';
    });
    expect(deadlines(gov.vault)).toEqual(['2027-05-31']);
    expect(findingOf(gov.view, 'verify-co-governance-hygiene').evidence?.['proseConfirmOnly']).toBeUndefined();

    const cap = await runCompany(x => {
      x.governance.capTable.lastUpdatedRawDate = '2026-05-01';
    });
    expect(findingOf(cap.view, 'verify-co-governance-hygiene').evidence?.['proseConfirmOnly']).toBeUndefined();

    const hours = await runCompany(x => {
      x.privacyDpa.breachNotice.hours = 24;
    });
    const priv = findingOf(hours.view, 'verify-co-privacy-dpa');
    expect(priv.evidence?.['has72hBreachNotice']).toBe(false);
    expect(priv.evidence?.['breachHours']).toBeNull();
  });

  test('an AI-training risk with an ungrounded or absent quote needs review and is never reported as verified', async () => {
    for (const fabricated of [true, false]) {
      const { view } = await runCompany((x, doc) => {
        x.privacyDpa.aiTrainingExposure = {
          permissiveTrainingOnCustomerData: true,
          ...(fabricated ? { citation: citeDocumentQuote(doc, 'Vendor may train on everything.') } : {}),
        };
      });
      const f = findingOf(view, 'verify-co-privacy-dpa');
      expect(f.title).toMatch(/Unconfirmed/);
      expect(f.summary).toMatch(/aiTrainingExposure/);
      expect(f.evidence?.['proseConfirmOnly']).toBeUndefined();
    }
  });
});

// ── Provider failure ────────────────────────────────────────────────────────

const PROCESS_CASES = [
  ['audit.company', 'company'],
  ['deal.commercial', 'client'],
  ['audit.personal', 'personal'],
] as const;

async function runWithProvider(processId: string, kind: VaultKind, script: FakeTurnScript) {
  const vault = createVault(kind, { provider: new FakeDriver([script]) });
  vault.workspace.writeText('matters/m/doc.md', 'Synthetic agreement text. Governing Law: Delaware.');
  const view = await vault.runner.run({ processId, matterId: 'm' });
  return { vault, view };
}

describe('K5 grounding integrity 4 and 5: provider failures degrade to warn', () => {
  for (const [processId, kind] of PROCESS_CASES) {
    test(`${processId}: a long schema error gives warn findings, not a failed run`, async () => {
      const { view } = await runWithProvider(processId, kind, {
        output: {
          redlineProposals: Array.from({ length: 40 }, () => ({})),
          commercialContracts: { contracts: Array.from({ length: 40 }, () => ({})) },
          employmentEquity: { equityGrants: Array.from({ length: 40 }, () => ({})) },
        },
      });
      expect(view.run.status).toBe('awaiting_approval');
      const failed = view.run.matrix!.findings.filter(
        f => f.evidence?.['semanticAnalysisStatus'] === 'semantic_analysis_error',
      );
      expect(failed.length).toBeGreaterThan(0);
      for (const f of failed) {
        expect(f.status).toBe('warn');
        expect(String(f.evidence?.['semanticNotRunReason']).length).toBeLessThanOrEqual(400);
      }
    });

    test(`${processId}: a long provider error message gives warn findings, not a failed run`, async () => {
      const { view } = await runWithProvider(processId, kind, { error: `upstream ${'x'.repeat(20_000)}` });
      expect(view.run.status).toBe('awaiting_approval');
    });
  }

  for (const [processId, kind] of [PROCESS_CASES[0], PROCESS_CASES[2]] as const) {
    test(`${processId}: a provider failure drafts no remediation`, async () => {
      const { view } = await runWithProvider(processId, kind, { error: 'connection refused' });
      expect(view.acts).toEqual([]);
      for (const f of view.run.matrix!.findings) {
        expect(f.status).toBe('warn');
        expect(f.evidence?.['semanticAnalysisStatus']).toBe('semantic_analysis_error');
      }
    });
  }

  test('deal.commercial: a provider failure drafts the same Acts as an absent provider', async () => {
    const failed = await runWithProvider('deal.commercial', 'client', { error: 'connection refused' });
    const absent = createVault('client', {});
    absent.workspace.writeText('matters/m/doc.md', 'Synthetic agreement text. Governing Law: Delaware.');
    const absentView = await absent.runner.run({ processId: 'deal.commercial', matterId: 'm' });
    expect(failed.view.acts.map(a => [a.kind, a.title])).toEqual(absentView.acts.map(a => [a.kind, a.title]));
  });
});

describe('K5 bounded extraction and findings', () => {
  test('a provider that never answers and ignores its signal gives an error after the time limit', async () => {
    const base = new FakeDriver([]);
    const hung: ProviderDriver = {
      id: 'ollama/hung',
      vendor: 'fake',
      kind: 'direct',
      capabilities: base.capabilities,
      async *runTurn() {
        await new Promise(() => {});
      },
    };
    const request = {
      taskId: 't',
      lawPackId: 'p',
      processId: 'p',
      matterId: 'm',
      matterLocality: 'local_only' as const,
      documents: [{ factId: 'f', sourceUri: 'a.md', label: 'a.md', content: 'Synthetic.' }],
      instructions: 'Extract.',
      schemaDescription: '{}',
      outputSchema: z.object({}),
    };
    const timedOut = await new ProviderSemanticExtractor({ provider: hung, timeoutMs: 20 }).extract(request);
    expect(timedOut.status).toBe('error');
    expect(timedOut.reason).toMatch(/no result after 20 ms/);

    const caller = new AbortController();
    const pending = new ProviderSemanticExtractor({ provider: hung }).extract({ ...request, signal: caller.signal });
    caller.abort(new Error('caller stopped'));
    expect((await pending).reason).toMatch(/caller stopped/);
  });

  test('endless white space from a constrained decoder gives one retry without the constraint', async () => {
    const outputSchema = z.object({ ok: z.boolean() });
    const makeDriver = (retryText?: string) => {
      const constrained: boolean[] = [];
      const signals: AbortSignal[] = [];
      const base = new FakeDriver([{}]);
      const driver: ProviderDriver = {
        id: 'fake/whitespace',
        vendor: 'fake',
        kind: 'direct',
        capabilities: base.capabilities,
        async *runTurn(req) {
          constrained.push(req.outputSchema !== undefined);
          signals.push(req.signal);
          if (req.outputSchema || retryText === undefined) {
            yield { type: 'text', text: '{ "ok":' };
            while (!req.signal.aborted) yield { type: 'text', text: ' \n  ' };
            return;
          }
          expect(req.system).toContain('"boolean"');
          yield { type: 'text', text: retryText };
          yield { type: 'done', output: retryText, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      return { driver, constrained, signals };
    };
    const request = {
      taskId: 't',
      lawPackId: 'l',
      processId: 'p',
      matterId: 'm',
      matterLocality: 'local_only' as const,
      documents: [{ factId: 'f', sourceUri: 'matters/m/a.md', label: 'a.md', content: 'Synthetic.' }],
      instructions: 'i',
      schemaDescription: 's',
      outputSchema,
    };

    const good = makeDriver('```json\n{ "ok": true }\n```');
    const result = await new ProviderSemanticExtractor({ provider: good.driver }).extract(request);
    expect(result).toMatchObject({ status: 'ok', data: { ok: true } });
    expect(good.constrained).toEqual([true, false]);
    expect(good.signals[0]!.aborted).toBe(true);

    const invalid = makeDriver('{ "ok": "maybe" }');
    expect((await new ProviderSemanticExtractor({ provider: invalid.driver }).extract(request)).status).toBe('error');

    const endless = makeDriver();
    const failed = await new ProviderSemanticExtractor({ provider: endless.driver }).extract(request);
    expect(failed.status).toBe('error');
    expect(failed.reason).toMatch(/white space/);
    expect(endless.constrained.length).toBe(2);
  });

  test('many long grounded triggers do not stop the run', async () => {
    const text = 'Vendor accepts unlimited liability for all claims.';
    const { view } = await runDealText(text, doc => ({
      intakeVerdict: 'RED',
      disposition: 'd'.repeat(240),
      redTriggers: Array.from({ length: 30 }, (_, i) => ({
        id: `t${i}`,
        rule: `${i} ${'r'.repeat(230)}`,
        explanation: 'Exposure.',
        citation: citeDocumentQuote(doc, text),
      })),
    }));
    const f = findingOf(view, 'verify-deal-governed-intake');
    expect(f.status).toBe('fail');
    expect((f.evidence?.['redTriggers'] as string[]).length).toBe(30);
  });

  test('the Position summary keeps "confirm this date" when the finding is long', async () => {
    const { vault } = await runCompany((x, doc) => {
      x.governance.missingSignedCopies = Array.from({ length: 6 }, (_, i) => ({
        description: `${i} ${'m'.repeat(390)}`,
        citation: citeDocumentQuote(doc, 'Bylaws adopted'),
      }));
    });
    const position = vault.kernel
      .listPositions({ matterId: 'm' })
      .find(p => p.id.endsWith('verify-co-governance-hygiene'))!;
    expect(position.summary.length).toBeLessThanOrEqual(1000);
    expect(position.summary).toMatch(/confirm this date/i);
  });
});
