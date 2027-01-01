import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultKind, VaultManifest } from '@counsel-os/contracts';
import { KernelStore, MAX_POSITION_FACT_IDS } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { WorkspaceStore } from '@counsel-os/storage';
import {
  citeDocumentQuote,
  createDefaultProcessRegistries,
  createStubSemanticExtractor,
  ProcessRunner,
  type SemanticDocumentInput,
  type SemanticExtractor,
} from './index';

/**
 * Regression suite for checks that must cover a complete file or matter, not one ingested chunk,
 * and for the rule of one run in progress. Every fixture is synthetic.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

type Responses = NonNullable<Parameters<typeof createStubSemanticExtractor>[0]>['responses'];

function createVault(kind: VaultKind, opts: { responses?: Responses; files?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), `counsel-k5-coverage-${kind}-`));
  const manifest: VaultManifest = {
    version: 1,
    id: `coverage-${kind}`,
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
  const makeRunner = (semanticExtractor?: SemanticExtractor) =>
    new ProcessRunner({
      workspace,
      kernel,
      lawPacks: registries.lawPacks,
      partnerConnectors: registries.partnerConnectors,
      vaultManifest: manifest,
      semanticExtractor,
      now: () => new Date('2026-06-15T12:00:00.000Z'),
    });
  cleanups.push(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const matter of ['m', 'm2']) {
    workspace.writeText(
      `matters/${matter}/matter.md`,
      '---\ntitle: Synthetic Matter\nlocality: standard\ninteraction_mode: working\n---\n',
    );
  }
  for (const [name, text] of Object.entries(opts.files ?? {})) workspace.writeText(`matters/m/${name}`, text);
  const stub = opts.responses ? createStubSemanticExtractor({ responses: opts.responses }) : undefined;
  return { workspace, kernel, stub, makeRunner, runner: makeRunner(stub) };
}

type View = Awaited<ReturnType<ProcessRunner['run']>>;

function findingOf(view: View, verifierId: string) {
  const hit = view.run.matrix?.findings.find(f => f.verifierId === verifierId);
  if (!hit) throw new Error(`Missing finding ${verifierId}`);
  return hit;
}

function docWith(docs: readonly SemanticDocumentInput[], text: string): SemanticDocumentInput {
  const hit = docs.find(d => d.content.includes(text));
  if (!hit) throw new Error(`No document contains "${text}"`);
  return hit;
}

const FILLER = Array.from(
  { length: 110 },
  (_, i) => `Clause ${i + 1}. The parties act in good faith and keep complete records of the services.`,
).join('\n\n');

// ── audit.company: bracket coverage ─────────────────────────────────────────

const CAP = 'Liability is capped at fees paid.';
const TERM = 'This Agreement has a fixed term of one year.';
const OPEN_BRACKETS = 'The fee is [INSERT FEE] and the notice address is [TBD].';
const LONG_MSA = [CAP, TERM, FILLER, OPEN_BRACKETS].join('\n\n');

function companyResponse(contractQuotes: string[]) {
  return (req: { documents: readonly SemanticDocumentInput[] }) => ({
    governance: {
      charter: { status: 'not_found' },
      bylaws: { status: 'not_found' },
      boardConsents: { status: 'not_found' },
      capTable: { status: 'not_found' },
      filingStatus: {},
    },
    ipChain: {},
    commercialContracts: {
      contracts: contractQuotes.map(q => {
        const doc = docWith(req.documents, q);
        return {
          factId: doc.factId,
          sourceUri: doc.sourceUri,
          hasLiabilityCap: true,
          hasFixedTermOrNoAutoRenew: true,
          liabilityCitation: citeDocumentQuote(docWith(req.documents, CAP), CAP),
          termCitation: citeDocumentQuote(docWith(req.documents, TERM), TERM),
        };
      }),
    },
    privacyDpa: {
      dpa: { status: 'not_found' },
      subprocessorDisclosure: { status: 'not_found' },
      breachNotice: {},
      aiTrainingExposure: {},
    },
  });
}

async function runCompany(files: Record<string, string>, contractQuotes: string[]) {
  const vault = createVault('company', {
    files,
    responses: { 'audit.company.extract': companyResponse(contractQuotes) },
  });
  const view = await vault.runner.run({ processId: 'audit.company', matterId: 'm' });
  return { vault, view, finding: findingOf(view, 'verify-co-commercial-contracts') };
}

describe('audit.company scans every part of a file for drafting brackets', () => {
  test('a bracket only in the second chunk of a contract gives fail, the count, and a remediation step', async () => {
    const { vault, view, finding } = await runCompany({ 'msa.md': LONG_MSA }, [CAP]);
    expect(finding.status).toBe('fail');
    expect(finding.evidence?.['bracketCount']).toBe(2);
    const facts = finding.factIds.map(id => vault.kernel.getFact(id)!);
    expect(facts.some(f => f.content.includes('[INSERT FEE]'))).toBe(true);
    const plan = view.acts.find(a => a.kind === 'company_audit_remediation_plan')!;
    expect(vault.workspace.readText(plan.artifactPaths[0]!)).toContain('verify-co-commercial-contracts');
  });

  test('two contract entries for one file count its brackets one time', async () => {
    const { finding } = await runCompany({ 'msa.md': LONG_MSA }, [CAP, OPEN_BRACKETS]);
    expect(finding.evidence?.['bracketCount']).toBe(2);
  });

  test('a bracket in a file that is not classified as a contract gives a review warning with the file name', async () => {
    const files = { 'msa.md': [CAP, TERM].join('\n\n'), 'side-letter.md': OPEN_BRACKETS };
    for (const quotes of [[CAP], []]) {
      const { finding } = await runCompany(files, quotes);
      expect(finding.status).toBe('warn');
      expect(finding.severity).toBe('medium');
      expect(finding.summary).toMatch(/side-letter\.md \(2\)/);
      expect(finding.evidence?.['bracketCount']).toBe(0);
      expect(finding.evidence?.['otherFileBracketCount']).toBe(2);
      expect(finding.evidence?.['proseConfirmOnly']).toBeUndefined();
    }
  });

  test('a contract without brackets still gives only the confirm-the-portfolio finding', async () => {
    const { finding } = await runCompany({ 'msa.md': [CAP, TERM].join('\n\n') }, [CAP]);
    expect(finding.evidence?.['proseConfirmOnly']).toBe(true);
    expect(finding.evidence?.['bracketCount']).toBe(0);
  });

  test('a placeholder on the chunk boundary of one long line is not divided', async () => {
    const line = `${CAP} ${TERM} ${'word '.repeat(1382)}[INSERT THE COMPLETE ANNUAL SUBSCRIPTION FEE IN US DOLLARS] ${'word '.repeat(300)}`;
    const at = line.indexOf('[');
    expect(at).toBeLessThan(7000);
    expect(line.indexOf(']')).toBeGreaterThan(7000);
    const { finding } = await runCompany({ 'msa.md': line }, [CAP]);
    expect(finding.evidence?.['bracketCount']).toBe(1);
  });
});

// ── audit.personal: § 83(b) filing in another part of the grant file ────────

const GRANT = 'Restricted stock granted on 2026-01-02, subject to vesting.';
const IRS = 'The election was mailed to the IRS on 2026-01-15 by certified mail.';

function personalResponse(grantQuotes: string[]) {
  return (req: { documents: readonly SemanticDocumentInput[] }) => ({
    lease: {},
    employmentEquity: {
      hasEmploymentDoc: true,
      equityGrants: grantQuotes.map(q => ({
        label: q,
        grantRawDate: /\d{4}-\d{2}-\d{2}/.exec(q)![0],
        subjectTo83b: true,
        citation: citeDocumentQuote(docWith(req.documents, q), q),
      })),
      section83bFilings: [
        {
          filingRawDate: '2026-01-15',
          filedDirectlyWithIrs: true,
          isPastTenseActualFiling: true,
          citation: citeDocumentQuote(docWith(req.documents, IRS), IRS),
        },
      ],
    },
    insurance: {},
    estate: {
      willOrTrust: { status: 'not_found' },
      durableFinancialPoa: { status: 'not_found' },
      advanceHealthcareDirective: { status: 'not_found' },
      beneficiaryDesignations: { status: 'not_found' },
    },
  });
}

describe('audit.personal matches an in-document § 83(b) filing by file', () => {
  const runEmployment = async (files: Record<string, string>, grants: string[]) => {
    const vault = createVault('personal', {
      files,
      responses: { 'audit.personal.extract': personalResponse(grants) },
    });
    const view = await vault.runner.run({ processId: 'audit.personal', matterId: 'm' });
    return view.run.matrix!.findings.find(f => f.evidence && 'is83bFiled' in f.evidence)!;
  };

  test('a timely filing in the second chunk of the grant file clears the grant', async () => {
    const f = await runEmployment({ 'grant.md': [GRANT, FILLER, IRS].join('\n\n') }, [GRANT]);
    expect(f.evidence?.['is83bFiled']).toBe(true);
  });

  test('the same filing in a different file does not clear the grant', async () => {
    const f = await runEmployment({ 'grant.md': GRANT, 'other.md': IRS }, [GRANT]);
    expect(f.evidence?.['is83bFiled']).toBe(false);
    expect(f.status).toBe('fail');
  });

  test('one filing does not clear two grants in different chunks of one file', async () => {
    const second = 'Restricted stock granted on 2026-01-05, subject to vesting.';
    const f = await runEmployment({ 'grant.md': [GRANT, FILLER, second, IRS].join('\n\n') }, [GRANT, second]);
    expect(f.evidence?.['is83bFiled']).toBe(false);
  });
});

// ── More facts than one Position can link ───────────────────────────────────

const PROCESS_CASES = [
  ['audit.company', 'company'],
  ['deal.commercial', 'client'],
  ['audit.personal', 'personal'],
] as const;

describe('a matter with more files than one Position can link', () => {
  const files = Object.fromEntries(
    Array.from({ length: 70 }, (_, i) => [
      `note-${String(i).padStart(2, '0')}.md`,
      i === 69 ? 'Governing Law: Delaware applies to this agreement.' : `Synthetic note ${i}.`,
    ]),
  );

  for (const [processId, kind] of PROCESS_CASES) {
    test(`${processId}: 70 files complete, and the finding keeps the complete fact list`, async () => {
      const { kernel, runner } = createVault(kind, { files });
      const view = await runner.run({ processId, matterId: 'm' });
      expect(view.run.status).toBe('awaiting_approval');
      const longest = Math.max(...view.run.matrix!.findings.map(f => f.factIds.length));
      expect(longest).toBeGreaterThanOrEqual(70);
      for (const p of kernel.listPositions({ matterId: 'm' })) {
        expect(p.factIds.length).toBeLessThanOrEqual(MAX_POSITION_FACT_IDS);
      }
    });
  }

  test('deal.commercial: the Position links the analysis facts and the cited chunk first', async () => {
    const quote = 'Governing Law: Delaware applies to this agreement.';
    const { kernel, runner } = createVault('client', {
      files,
      responses: {
        'deal.commercial.extract': req => ({
          intakeVerdict: 'GREEN',
          checksEvaluated: 5,
          obligations: {
            hasGoverningLaw: true,
            governingLawCitation: citeDocumentQuote(docWith(req.documents, quote), quote),
          },
        }),
      },
    });
    const view = await runner.run({ processId: 'deal.commercial', matterId: 'm' });
    const finding = findingOf(view, 'verify-deal-obligations-compiled');
    const linked = kernel.getPosition(finding.positionId!)!.factIds.map(id => kernel.getFact(id)!);
    expect(linked.length).toBe(MAX_POSITION_FACT_IDS);
    expect(linked.some(f => f.content === quote)).toBe(true);
    expect(linked.some(f => f.id.startsWith('fact:semantic:'))).toBe(true);
  });
});

// ── One run in progress ─────────────────────────────────────────────────────

describe('one process has one run in progress for each matter', () => {
  function slowVault() {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const vault = createVault('client', {
      files: { 'msa.md': 'Synthetic agreement. Liability is capped at fees paid.' },
      responses: {
        'deal.commercial.extract': async () => {
          await gate;
          return { intakeVerdict: 'GREEN', checksEvaluated: 5, obligations: {} };
        },
      },
    });
    cleanups.push(release);
    vault.workspace.writeText('matters/m2/msa.md', 'A second synthetic agreement.');
    return { ...vault, stub: vault.stub!, release };
  }
  const REQUEST = { processId: 'deal.commercial', matterId: 'm' };

  test('an identical request joins the run, also from a second runner', async () => {
    const v = slowVault();
    const first = v.runner.run(REQUEST);
    const second = v.runner.run({ ...REQUEST, inputs: {} });
    const third = v.makeRunner(v.stub).run(REQUEST);
    v.release();
    const ids = (await Promise.all([first, second, third])).map(view => view.run.runId);
    expect(new Set(ids).size).toBe(1);
    expect(v.stub.recordedRequests.length).toBe(1);
    expect(v.runner.listRuns({ matterId: 'm' }).length).toBe(1);
  });

  test('a request with other inputs is refused, and another matter is not', async () => {
    const v = slowVault();
    const first = v.runner.run(REQUEST);
    await expect(v.runner.run({ ...REQUEST, inputs: { representedSide: 'vendor' } })).rejects.toThrow(
      /already running/,
    );
    await expect(v.runner.run({ ...REQUEST, forceGate: true })).rejects.toThrow(/already running/);
    const other = v.runner.run({ ...REQUEST, matterId: 'm2' });
    v.release();
    expect((await first).run.status).toBe('awaiting_approval');
    expect((await other).run.matterId).toBe('m2');
  });

  test('a new run can start after the first run stops or fails', async () => {
    const v = slowVault();
    v.release();
    const first = await v.runner.run(REQUEST);
    const second = await v.runner.run(REQUEST);
    expect(second.run.runId).not.toBe(first.run.runId);

    const failing = v.makeRunner({
      id: 'failing',
      kind: 'stub',
      canRunForLocality: () => ({ allowed: true }),
      extract: () => Promise.reject(new Error('synthetic crash')),
    });
    await expect(failing.run(REQUEST)).rejects.toThrow(/synthetic crash/);
    expect((await v.runner.run(REQUEST)).run.status).toBe('awaiting_approval');
  });
});
