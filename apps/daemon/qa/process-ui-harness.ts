/**
 * Starts local daemons with SYNTHETIC vaults and deterministic stub models, so that a person can
 * click through the Process panel without a real model or a real document.
 *
 *   bun run --cwd apps/web build && bun apps/daemon/qa/process-ui-harness.ts
 *
 * All state is in a new temporary directory. The harness deletes it on Ctrl-C.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MatterLocality, RunEvent, VaultKind } from '@counsel-os/contracts';
import { startDaemon, type RunningDaemon } from '../src/index';
import { buildDocx } from '@counsel-os/documents/testing';
import { saveVaultManifest } from '@counsel-os/platform';
import { FakeDriver, type TurnRequest } from '@counsel-os/providers';

const MODEL_DELAY_MS = 3_000;
const webDistDir = resolve(import.meta.dir, '../../web/dist');
const home = mkdtempSync(join(tmpdir(), 'counsel-process-qa-'));
const env = { ...process.env, COUNSEL_OS_HOME: join(home, 'home'), COUNSEL_OS_SECRETS: 'file' };
mkdirSync(env.COUNSEL_OS_HOME, { recursive: true });
process.env['COUNSEL_OS_HOME'] = env.COUNSEL_OS_HOME;
process.env['COUNSEL_OS_SECRETS'] = 'file';

// The stub cites files by name. `resolveSources` puts in the ids that the prompt gives.
const source = (sourceUri: string) => ({ factId: 'stub', sourceUri });
const cite = (sourceUri: string) => (quote: string) => ({ ...source(sourceUri), quote });

const CHARTER = [
  '# Synthetic Company Records',
  '',
  'The Certificate of Incorporation was filed on 2024-01-15 and bears the filing stamp of the Secretary of State.',
  'The bylaws were adopted by the board but the signed copy is missing from the minute book.',
  'Three of four founders signed a Proprietary Information and Inventions Assignment Agreement.',
  'No signed agreement was found for the contractor Riley Chen.',
].join('\n');
const VENDOR = [
  '# Synthetic Hosting Agreement',
  '',
  'Northwind Hosting provides the service for an initial term that expires on 2027-10-01.',
  'The agreement renews for one year unless either party gives 60 days prior written notice of non-renewal.',
  "Customer's liability under this agreement is unlimited.",
].join('\n');
const MSA = [
  'SYNTHETIC SAAS MSA',
  'Section 4. Vendor accepts unlimited liability for all claims.',
  'Section 7. This Agreement expires on 2027-08-15 and renews unless either party gives 60 days prior written notice.',
  'Section 9. This Agreement is governed by the laws of the State of Delaware.',
];
const PERSONAL = [
  '# Synthetic Personal Records',
  '',
  'The apartment lease ends on 2027-09-30. The tenant must give 60 days written notice of non-renewal.',
  'The restricted stock grant date is 2026-12-15, and the shares vest over four years.',
  'No election under section 83(b) has been filed for this grant.',
  'The umbrella policy lapsed on 2026-06-30.',
].join('\n');

const charter = cite('company-records.md');
const vendor = cite('hosting-agreement.md');
const msa = cite('synthetic-msa.docx');
const personal = cite('personal-records.md');

const OUTPUTS: Record<string, unknown> = {
  'audit.company.extract': {
    governance: {
      charter: { status: 'executed', citation: charter('The Certificate of Incorporation was filed on 2024-01-15') },
      bylaws: { status: 'missing_or_negated', citation: charter('the signed copy is missing from the minute book') },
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
          description: 'The contractor Riley Chen has no signed agreement.',
          citation: charter('No signed agreement was found for the contractor Riley Chen.'),
        },
      ],
      priorInventionConflicts: [],
      citations: [charter('Three of four founders signed a Proprietary Information and Inventions Assignment Agreement.')],
    },
    commercialContracts: {
      contracts: [
        {
          ...source('hosting-agreement.md'),
          hasLiabilityCap: false,
          hasUncappedLiability: true,
          hasMfnOrExclusivity: false,
          hasChangeOfControlTrap: false,
          hasAutoRenewal: true,
          hasFixedTermOrNoAutoRenew: false,
          expirationDates: [
            { rawDateText: '2027-10-01', citation: vendor('an initial term that expires on 2027-10-01') },
          ],
          noticeWindows: [
            {
              value: 60,
              unit: 'days',
              appliesTo: 'renewal_opt_out',
              obligatedParty: 'mutual',
              citation: vendor('either party gives 60 days prior written notice of non-renewal'),
            },
          ],
          unparsedRenewalNoticeClause: false,
          riskCitations: [vendor("Customer's liability under this agreement is unlimited.")],
          termCitation: vendor('an initial term that expires on 2027-10-01'),
        },
      ],
    },
    privacyDpa: {
      dpa: { status: 'not_found' },
      subprocessorDisclosure: { status: 'not_found' },
      breachNotice: { status: 'not_stated' },
      aiTrainingExposure: { permissiveTrainingOnCustomerData: false },
    },
  },
  'deal.commercial.extract': {
    agreementType: 'MSA',
    representedSideInferred: 'vendor',
    intakeVerdict: 'RED',
    checksEvaluated: 8,
    redTriggers: [
      {
        id: 'uncapped-liability',
        rule: 'Unlimited liability',
        explanation: 'The vendor accepts unlimited liability.',
        citation: msa('Vendor accepts unlimited liability for all claims.'),
      },
    ],
    yellowTriggers: [],
    obligations: {
      hasGoverningLaw: true,
      governingLawCitation: msa('governed by the laws of the State of Delaware'),
      hasLiabilityCap: false,
      hasAutoRenewal: true,
      expirationDates: [
        {
          rawDateText: '2027-08-15',
          citation: msa('This Agreement expires on 2027-08-15'),
          noticeWindows: [
            {
              value: 60,
              unit: 'days',
              appliesTo: 'renewal_opt_out',
              obligatedParty: 'mutual',
              citation: msa('either party gives 60 days prior written notice'),
            },
          ],
        },
      ],
    },
    redlineProposals: [
      {
        current: 'unlimited liability',
        proposed: 'liability capped at the fees paid in the prior twelve (12) months',
        mode: 'edit',
        rationale: 'Limit general liability to twelve months of fees.',
        obligatedParty: 'vendor',
        citation: msa('Vendor accepts unlimited liability for all claims.'),
      },
    ],
  },
  'audit.personal.extract': {
    lease: {
      hasLeaseDoc: true,
      leaseEndDates: [
        {
          rawDateText: '2027-09-30',
          citation: personal('The apartment lease ends on 2027-09-30.'),
          noticeWindows: [
            {
              value: 60,
              unit: 'days',
              appliesTo: 'lease_non_renewal',
              obligatedParty: 'tenant',
              citation: personal('The tenant must give 60 days written notice of non-renewal.'),
            },
          ],
        },
      ],
      citations: [personal('The apartment lease ends on 2027-09-30.')],
    },
    employmentEquity: {
      hasEmploymentDoc: true,
      equityGrants: [
        {
          label: 'Restricted stock grant',
          grantRawDate: '2026-12-15',
          subjectTo83b: true,
          explicitlyUnfiled83b: true,
          citation: personal('The restricted stock grant date is 2026-12-15'),
        },
      ],
      citations: [personal('No election under section 83(b) has been filed for this grant.')],
    },
    insurance: {
      hasInsuranceDoc: true,
      lapsedPolicies: [
        { description: 'Umbrella policy', citation: personal('The umbrella policy lapsed on 2026-06-30.') },
      ],
      citations: [personal('The umbrella policy lapsed on 2026-06-30.')],
    },
    estate: {
      willOrTrust: { status: 'not_found' },
      durableFinancialPoa: { status: 'not_found' },
      advanceHealthcareDirective: { status: 'not_found' },
      beneficiaryDesignations: { status: 'not_found' },
    },
  },
};

/** Replaces each file name with the `factId` and `sourceUri` of that document in the prompt. */
function resolveSources(output: unknown, prompt: string): unknown {
  const docs = [...prompt.matchAll(/^factId: (.+)\nsourceUri: (.+)$/gm)].map(m => ({ factId: m[1]!, sourceUri: m[2]! }));
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]));
    const doc = docs.find(d => d.sourceUri.endsWith(`/${out['sourceUri']}`));
    return doc ? { ...out, ...doc } : out;
  };
  return visit(output);
}

/** Waits like a real model, then returns the fixed output for the task in the prompt. */
class StubModel extends FakeDriver {
  constructor(
    id: string,
    locality: 'local' | 'cloud',
    readonly baseURL?: string,
  ) {
    super([], { id, capabilities: { locality, auth: locality === 'local' ? 'local' : 'apikey' } });
  }

  override async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
    console.log(`[model call] ${this.id}`);
    if (this.baseURL) await fetch(this.baseURL, { signal: req.signal });
    await Bun.sleep(MODEL_DELAY_MS);
    const taskId = Object.keys(OUTPUTS).find(t => req.system?.includes(`Task: ${t} `));
    if (!taskId) yield { type: 'error', message: 'The stub model has no output for this task.' };
    else {
      yield {
        type: 'done',
        output: resolveSources(OUTPUTS[taskId], JSON.stringify(req.messages).replaceAll('\\n', '\n')),
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      };
    }
  }
}

const daemons: RunningDaemon[] = [];

async function boot(name: string, kind: VaultKind, drivers: StubModel[]): Promise<RunningDaemon> {
  const id = name.toLowerCase().replaceAll(' ', '-');
  const workspaceRoot = join(home, id);
  mkdirSync(workspaceRoot, { recursive: true });
  saveVaultManifest(workspaceRoot, {
    version: 1,
    id,
    name,
    kind,
    principal: 'Synthetic Principal LLC',
    defaultLocality: 'standard',
    autonomyCeiling: 'L2',
    defaultActor: { name: 'Alex Morgan', role: 'Counsel', jurisdiction: 'US-DE' },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  });
  const daemon = await startDaemon({ workspaceRoot, port: 0, drivers, webDistDir, env });
  daemons.push(daemon);
  console.log(`${name.padEnd(26)} ${daemon.url}/#token=${daemon.token}`);
  return daemon;
}

function addMatter(daemon: RunningDaemon, title: string, locality: MatterLocality, files: Record<string, string | Uint8Array>) {
  const matter = daemon.engine.createMatter({ title, locality });
  for (const [name, content] of Object.entries(files)) {
    const path = `matters/${matter.id}/${name}`;
    if (typeof content === 'string') daemon.engine.workspace.writeText(path, content);
    else daemon.engine.workspace.writeBytesExclusive(path, content);
  }
}

const msaDocx = () => buildDocx({ blocks: MSA.map(text => ({ runs: [text] })) });
const companyFiles = { 'company-records.md': CHARTER, 'hosting-agreement.md': VENDOR };
const cloud = () => new StubModel('openai/synthetic-cloud', 'cloud');
const local = () => new StubModel('ollama/synthetic-local', 'local');

const company = await boot('QA Company', 'company', [cloud(), local()]);
addMatter(company, 'Synthetic Company Audit', 'standard', companyFiles);
addMatter(company, 'Synthetic SaaS Deal', 'standard', { 'originals/synthetic-msa.docx': msaDocx() });
addMatter(company, 'Synthetic Local Only Audit', 'local_only', companyFiles);

const person = await boot('QA Personal', 'personal', [local()]);
addMatter(person, 'Synthetic Personal Checkup', 'local_only', { 'personal-records.md': PERSONAL });

const blocked = await boot('QA Cloud Model Only', 'company', [cloud()]);
addMatter(blocked, 'Synthetic Local Only Audit', 'local_only', companyFiles);
addMatter(blocked, 'Synthetic Enterprise Audit', 'enterprise_only', companyFiles);

const none = await boot('QA No Model', 'company', []);
addMatter(none, 'Synthetic Company Audit', 'standard', companyFiles);

// Port 9 on loopback has no server, so this model looks like a stopped Ollama.
const stopped = await boot('QA Stopped Local Model', 'company', [
  new StubModel('ollama/synthetic-stopped', 'local', 'http://127.0.0.1:9'),
]);
addMatter(stopped, 'Synthetic Local Only Audit', 'local_only', companyFiles);

console.log('\nOpen a link, then open Processes. Press Ctrl-C to stop.');

async function stop() {
  await Promise.all(daemons.map(d => d.stop()));
  rmSync(home, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
