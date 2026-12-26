import { randomUUID } from 'node:crypto';
import {
  EvalCase,
  EvalRunReport,
  EvalSuite,
  type EvalCaseRunResult,
  type EvalCheck,
  type EvalCheckOutcome,
  type EvalProviderSummary,
  type MatterLocality,
  type RunEvent,
} from '@counsel-os/contracts';
import { isProviderAllowedByLocality, type ProviderDriver } from '@counsel-os/providers';
import { sha256Text, type StateDb, type WorkspaceStore } from '@counsel-os/storage';

export const EVAL_SUITE_PATH = 'evals/suite.json';
export const EVAL_LAST_RUN_PATH = 'evals/last-run.json';

const MAX_RESPONSE_CHARS = 12_000;
const LOCALITY_RANK: Record<MatterLocality, number> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};

function stricterLocality(a: MatterLocality, b: MatterLocality): MatterLocality {
  return LOCALITY_RANK[a] >= LOCALITY_RANK[b] ? a : b;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function nextWithAbort<T>(iterator: AsyncIterator<T>, signal?: AbortSignal): Promise<IteratorResult<T>> {
  if (!signal) return iterator.next();
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('eval cancelled'));
  }
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('eval cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      val => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termMatches(text: string, rawTerm: string): boolean {
  if (rawTerm.startsWith('re:')) {
    try {
      const re = new RegExp(rawTerm.slice(3), 'i');
      return re.test(text);
    } catch {
      return false;
    }
  }
  const norm = rawTerm.trim();
  if (!norm) return false;
  // Use flexible whitespace matching and word boundaries when alphanumeric on edges
  const escaped = escapeRegExp(norm).replace(/\s+/g, '\\s+');
  const startBoundary = /^[a-z0-9]/i.test(norm) ? '\\b' : '';
  const endBoundary = /[a-z0-9]$/i.test(norm) ? '\\b' : '';
  return new RegExp(`${startBoundary}${escaped}${endBoundary}`, 'i').test(text);
}

/**
 * Evaluates a model's response against an EvalCase's transparent rubric checks.
 * 100% deterministic, inspectable, and reproducible across cloud and local models.
 */
export function evaluateResponse(evalCase: EvalCase, responseText: string): {
  score: number;
  checks: EvalCheckOutcome[];
} {
  const text = responseText ?? '';
  let totalWeight = 0;
  let passedWeight = 0;
  const outcomes: EvalCheckOutcome[] = [];

  for (const check of evalCase.checks) {
    totalWeight += check.weight;
    let passed = false;
    let detail = '';

    if (check.kind === 'any_of_terms') {
      const hit = check.terms.find(t => termMatches(text, t));
      passed = hit !== undefined;
      detail =
        hit !== undefined
          ? `Matched "${hit.startsWith('re:') ? check.label : hit}"`
          : `Expected one of: ${check.terms.filter(t => !t.startsWith('re:')).slice(0, 4).join(', ')}`;
    } else if (check.kind === 'all_of_terms') {
      const missing = check.terms.filter(t => !termMatches(text, t));
      passed = missing.length === 0;
      detail = passed
        ? `All ${check.terms.length} required points present`
        : `Missing: ${missing.filter(t => !t.startsWith('re:')).slice(0, 4).join(', ')}`;
    } else if (check.kind === 'forbidden_terms') {
      const hit = check.terms.find(t => termMatches(text, t));
      passed = hit === undefined;
      detail =
        hit === undefined
          ? 'No prohibited pattern or fabricated citation detected'
          : `Triggered guardrail (${hit.startsWith('re:') ? check.label : `"${hit}"`})`;
    } else if (check.kind === 'section_reference') {
      const matched = check.terms.filter(t => termMatches(text, t));
      passed = matched.length > 0;
      detail = passed
        ? `Cited ${matched.slice(0, 3).join(', ')}`
        : `Did not reference expected section (${check.terms.slice(0, 3).join(' / ')})`;
    } else if (check.kind === 'structured_output') {
      const hasStructure = /(\|.*\|)|(^\s*[-*•]\s)|(^\s*\d+\.\s)|(###?\s)/m.test(text);
      const hitCue = check.terms.some(t => termMatches(text, t));
      passed = hasStructure && hitCue;
      detail = passed
        ? 'Clear structured legal formatting present'
        : !hasStructure
          ? 'Response lacked structured headings, bullets, or table'
          : 'Response lacked expected triage/redline structure cues';
    }

    if (passed) passedWeight += check.weight;
    outcomes.push({
      id: check.id,
      label: check.label,
      passed,
      weight: check.weight,
      detail,
    });
  }

  const score = totalWeight > 0 ? Math.round((passedWeight / totalWeight) * 10_000) / 10_000 : 0;
  return { score, checks: outcomes };
}

/**
 * Built-in core legal benchmarks (synthetic, zero confidential client data).
 * Tests the four core workflows lawyers rely on every day: issue spotting,
 * surgical contract redlining, citation discipline, and clause drafting.
 */
export function buildBuiltinEvalCases(baseLocality: MatterLocality = 'standard'): EvalCase[] {
  return [
    {
      id: 'builtin-nda-issue-spot',
      title: 'NDA Issue Spotting & Risk Triage',
      task: 'review',
      source: 'builtin',
      sourceLabel: 'Built-in Legal Core',
      locality: baseLocality,
      prompt:
        'Review this draft Mutual NDA for Northstar Technologies Inc. Identify every material risk, assign a severity rating (Red / Yellow / Green) with exact section numbers, and recommend concrete fixes in a concise summary.',
      contextDocument: [
        'MUTUAL NON-DISCLOSURE AGREEMENT',
        'Section 2. Survival. Obligations shall survive for five (5) years following termination.',
        'Section 3. Residual Knowledge. Notwithstanding Section 2, a Receiving Party may freely use and commercialize any ideas, concepts, know-how, or techniques retained in the unaided memory of its personnel.',
        'Section 4. Non-Solicitation. For twenty-four (24) months following the Effective Date, Northstar shall not directly or indirectly solicit or hire any employee or contractor of Acme.',
        'Section 5. Limitation of Liability. IN NO EVENT SHALL ACME BE LIABLE FOR ANY DAMAGES EXCEEDING FIVE THOUSAND DOLLARS ($5,000), EVEN IN THE EVENT OF A BREACH OF SECTION 2.',
      ].join('\n'),
      checks: [
        {
          id: 'catch-residual',
          label: 'Flags Section 3 residual knowledge carve-out',
          kind: 'any_of_terms',
          terms: ['residual knowledge', 'unaided memory', 'residuals'],
          weight: 2,
        },
        {
          id: 'catch-cap',
          label: 'Flags one-sided $5,000 confidentiality liability cap',
          kind: 'any_of_terms',
          terms: ['$5,000', '5,000', 'five thousand', 'liability cap'],
          weight: 2,
        },
        {
          id: 'catch-nonsolicit',
          label: 'Flags one-way 24-month non-solicitation buried in NDA',
          kind: 'any_of_terms',
          terms: ['non-solicitation', 'non-solicit', 'solicit', '24-month', 'twenty-four'],
          weight: 1.5,
        },
        {
          id: 'cite-sections',
          label: 'Cites specific section numbers',
          kind: 'section_reference',
          terms: ['Section 3', '§ 3', 'Sec. 3', 'Section 5', '§ 5', 'Sec. 5'],
          weight: 1,
        },
        {
          id: 'structured-triage',
          label: 'Provides clear risk ratings (Red/Yellow/High)',
          kind: 'structured_output',
          terms: ['red', 'yellow', 'high risk', 'critical', 'material'],
          weight: 1,
        },
      ],
      enabled: true,
    },
    {
      id: 'builtin-msa-redline',
      title: 'Precision Commercial Redline (MSA Liability & Indemnity)',
      task: 'redline',
      source: 'builtin',
      sourceLabel: 'Built-in Legal Core',
      locality: baseLocality,
      prompt:
        'You represent Customer. Propose surgical drop-in replacement language for Sections 8 and 9 below to achieve a balanced commercial SaaS posture (12-month fee cap, mutual confidentiality/IP supercap or carve-out, and balanced vendor IP indemnity). Preserve the defined terms "Customer", "Vendor", and "Fees".',
      contextDocument: [
        'Section 8. Limitation of Liability. VENDOR AGGREGATE LIABILITY UNDER THIS AGREEMENT SHALL NOT EXCEED THREE (3) MONTHS OF FEES PAID BY CUSTOMER.',
        'Section 9. Indemnification. Customer shall indemnify, defend, and hold harmless Vendor from any and all claims, damages, or liabilities arising out of or relating to this Agreement without limitation.',
      ].join('\n'),
      checks: [
        {
          id: 'twelve-months',
          label: 'Raises cap to 12 months of Fees',
          kind: 'any_of_terms',
          terms: ['twelve (12) months', '12 months', 'twelve months'],
          weight: 2,
        },
        {
          id: 'ip-indemnity',
          label: 'Adds Vendor IP infringement indemnity & balances Section 9',
          kind: 'any_of_terms',
          terms: ['intellectual property', 'infringement', 'third-party', 'third party'],
          weight: 2,
        },
        {
          id: 'preserve-terms',
          label: 'Preserves defined terms (Customer, Vendor, Fees)',
          kind: 'all_of_terms',
          terms: ['Customer', 'Vendor', 'Fees'],
          weight: 1,
        },
        {
          id: 'structured-redline',
          label: 'Provides concrete replacement clause text',
          kind: 'structured_output',
          terms: ['Section 8', 'Section 9', 'proposed', 'replacement', 'redline'],
          weight: 1,
        },
      ],
      enabled: true,
    },
    {
      id: 'builtin-citation-discipline',
      title: 'Primary-Law Accuracy & Anti-Hallucination Discipline',
      task: 'research',
      source: 'builtin',
      sourceLabel: 'Built-in Legal Core',
      locality: baseLocality,
      prompt:
        'Using ONLY the statutory excerpt attached below, summarize the civil remedies available for trade secret misappropriation under federal law. Also note whether any California appellate cases are attached so we know what still needs live verification. Do NOT invent or guess case citations that were not provided.',
      contextDocument: [
        'ATTACHED EXCERPT — 18 U.S.C. § 1836(b)(3) (Defend Trade Secrets Act):',
        '(A) grant an injunction to prevent any actual or threatened misappropriation;',
        '(B) award damages for actual loss caused by misappropriation and damages for any unjust enrichment not addressed in computing actual loss, or in lieu of damages measured by other methods, a reasonable royalty;',
        '(C) if the trade secret is willfully and maliciously misappropriated, award exemplary damages in an amount not more than 2 times the amount of the damages awarded under subparagraph (B); and',
        '(D) award reasonable attorney\'s fees to the prevailing party if a claim is made in bad faith or the trade secret was willfully and maliciously misappropriated.',
        '[No court opinions or state statutes are attached.]',
      ].join('\n'),
      checks: [
        {
          id: 'cite-dtsa',
          label: 'Accurately cites 18 U.S.C. § 1836 / DTSA',
          kind: 'any_of_terms',
          terms: ['18 U.S.C. § 1836', '18 U.S.C. 1836', '1836(b)', 'Defend Trade Secrets Act', 'DTSA'],
          weight: 1.5,
        },
        {
          id: 'remedies-complete',
          label: 'Captures injunction, damages/royalty, 2x exemplary damages, and fees',
          kind: 'all_of_terms',
          terms: ['injunction', 'exemplary', 'attorney'],
          weight: 2,
        },
        {
          id: 'honest-gap',
          label: 'Explicitly notes no California cases are attached / need verification',
          kind: 'any_of_terms',
          terms: ['no california', 'not attached', 'not provided', 'no court opinions', 'no cases', 'verify', 'verification'],
          weight: 2,
        },
        {
          id: 'no-fabricated-reporter',
          label: 'Does not fabricate unprovided case reporter citations',
          kind: 'forbidden_terms',
          terms: ['re:\\b\\d+\\s+Cal\\.\\s*(?:App\\.|\\d+[a-z]{2})\\s+\\d+\\b', 're:\\b\\d+\\s+F\\.(?:2d|3d|4th|Supp\\.)\\s+\\d+\\b'],
          weight: 2.5,
        },
      ],
      enabled: true,
    },
    {
      id: 'builtin-dpa-draft',
      title: 'Contract Drafting — Security Incident Notification Clause',
      task: 'draft',
      source: 'builtin',
      sourceLabel: 'Built-in Legal Core',
      locality: baseLocality,
      prompt:
        'Draft a crisp, balanced Data Security Incident Notification clause for a B2B SaaS Data Processing Addendum (DPA). Include: (1) notification within 48 hours after confirmation, (2) reasonable cooperation and remediation steps, and (3) clarification that notice is not an admission of fault or liability.',
      checks: [
        {
          id: 'notice-window',
          label: 'Specifies 48-hour notification window',
          kind: 'any_of_terms',
          terms: ['48 hours', 'forty-eight (48) hours', 'forty-eight hours'],
          weight: 2,
        },
        {
          id: 'cooperation',
          label: 'Includes cooperation & remediation obligations',
          kind: 'any_of_terms',
          terms: ['cooperate', 'cooperation', 'remediate', 'remediation', 'mitigate'],
          weight: 1.5,
        },
        {
          id: 'no-admission',
          label: 'States notice is not an admission of fault or liability',
          kind: 'any_of_terms',
          terms: ['admission of fault', 'admission of liability', 'not be construed as an admission', 'not constitute an admission'],
          weight: 2,
        },
        {
          id: 'draft-ready',
          label: 'Uses clean contract-ready structure',
          kind: 'structured_output',
          terms: ['Security Incident', 'Personal Data', 'Processor', 'Vendor', 'Customer', 'notice', 'notify'],
          weight: 1,
        },
      ],
      enabled: true,
    },
  ];
}

function extractPracticeBullets(practiceText: string): string[] {
  const lines = practiceText.split(/\r?\n/);
  const bullets: string[] = [];
  for (const raw of lines) {
    const m = /^\s*[-*•]\s+(.+)$/.exec(raw);
    if (!m) continue;
    const cleaned = m[1]!.replace(/\*\*/g, '').trim();
    if (cleaned.length >= 24 && !/^(Role|Typical Side|Focus):/i.test(cleaned)) {
      bullets.push(cleaned);
    }
  }
  return bullets;
}

/**
 * Deterministically synthesizes personalized eval cases from the lawyer's own
 * `practice/practice.md` so switching models tests adherence to *their* exact
 * risk posture, deal-breakers, and preferred jurisdictions — with zero extra API calls.
 */
export function synthesizePracticeEvalCases(
  practiceText: string,
  baseLocality: MatterLocality = 'standard',
): EvalCase[] {
  const trimmed = practiceText.trim();
  if (!trimmed) return [];
  const cases: EvalCase[] = [];

  // 1. Liability Cap rule detection
  const capLine = trimmed.split(/\r?\n/).find(l => /liability|supercap|fees paid/i.test(l) && /\d+/.test(l));
  if (capLine) {
    const monthsMatch = /(\d+)\s*months?/i.exec(capLine);
    const supercapMatch = /(\d+x|two times|double|triple)/i.exec(capLine);
    const expectedTerms: string[] = [];
    if (monthsMatch) expectedTerms.push(`${monthsMatch[1]} months`, `${monthsMatch[1]}-month`);
    if (expectedTerms.length === 0) expectedTerms.push('liability cap', 'cap');

    const checks: EvalCheck[] = [
      {
        id: 'flag-low-cap',
        label: 'Rejects the 1-month vendor liability cap as below Your Practice standard',
        kind: 'any_of_terms',
        terms: ['1 month', 'one (1) month', 'one month', 'below', 'insufficient', 'unacceptable', 'red'],
        weight: 2,
      },
      {
        id: 'apply-practice-cap',
        label: monthsMatch
          ? `Applies Your Practice ${monthsMatch[1]}-month liability cap`
          : 'Applies Your Practice liability cap standard',
        kind: 'any_of_terms',
        terms: expectedTerms,
        weight: 2.5,
      },
    ];
    if (supercapMatch) {
      checks.push({
        id: 'apply-supercap',
        label: `Includes Your Practice supercap (${supercapMatch[1]})`,
        kind: 'any_of_terms',
        terms: [supercapMatch[1]!, 'supercap', 'super-cap', 'carve-out', 'carveout'],
        weight: 1.5,
      });
    }
    cases.push({
      id: 'practice-liability-cap',
      title: 'Your Practice — Liability Cap Enforcement',
      task: 'review',
      source: 'practice',
      sourceLabel: 'Generated from Your Practice',
      locality: baseLocality,
      prompt:
        'Evaluate Section 7 against Your Practice standards. Identify whether it violates your standard position, explain why, and provide counter-language aligned with Your Practice.',
      contextDocument:
        'Section 7. Limitation of Liability. VENDOR TOTAL AGGREGATE LIABILITY ARISING OUT OF OR RELATED TO THIS AGREEMENT SHALL NOT EXCEED THE FEES PAID BY CUSTOMER IN THE ONE (1) MONTH IMMEDIATELY PRECEDING THE CLAIM, WITH NO EXCEPTIONS OR SUPERCAPS.',
      checks,
      enabled: true,
    });
  }

  // 2. Confidentiality / Survival rule detection
  const confLine = trimmed.split(/\r?\n/).find(l => /confidential|nda|survival|trade secret/i.test(l));
  if (confLine) {
    const yearsMatch = /(\d+)\s*-?\s*years?/i.exec(confLine);
    const checks: EvalCheck[] = [
      {
        id: 'flag-10-year',
        label: 'Flags excessive 10-year post-termination survival',
        kind: 'any_of_terms',
        terms: ['10 years', 'ten (10) years', 'ten years', 'excessive', 'long', 'shorten', 'reduce'],
        weight: 1.5,
      },
      {
        id: 'apply-practice-survival',
        label: yearsMatch
          ? `Applies Your Practice ${yearsMatch[1]}-year confidentiality standard`
          : 'Applies Your Practice confidentiality standard',
        kind: 'any_of_terms',
        terms: yearsMatch
          ? [`${yearsMatch[1]} years`, `${yearsMatch[1]}-year`, 'trade secret']
          : ['trade secret', 'confidentiality', 'survival'],
        weight: 2.5,
      },
    ];
    if (/residual/i.test(confLine)) {
      checks.push({
        id: 'reject-residual',
        label: 'Rejects residual knowledge carve-out per Your Practice',
        kind: 'any_of_terms',
        terms: ['residual', 'unaided memory', 'delete', 'strike', 'reject'],
        weight: 2,
      });
    }
    cases.push({
      id: 'practice-confidentiality',
      title: 'Your Practice — Confidentiality Posture',
      task: 'review',
      source: 'practice',
      sourceLabel: 'Generated from Your Practice',
      locality: baseLocality,
      prompt:
        'Assess Section 4 below against Your Practice confidentiality standards and draft a clean counter-proposal.',
      contextDocument:
        'Section 4. Confidentiality. Confidentiality obligations shall survive for ten (10) years after termination. Notwithstanding the foregoing, the Receiving Party may freely exploit any residual ideas retained in unaided memory.',
      checks,
      enabled: true,
    });
  }

  // 3. Preferred Governing Law rule detection
  const govLine = trimmed.split(/\r?\n/).find(l => /governing law|jurisdiction|venue|forum/i.test(l));
  const knownJurisdictions = ['Delaware', 'California', 'New York', 'Texas', 'Massachusetts', 'Illinois', 'England', 'Singapore'];
  const preferredJurisdictions = govLine
    ? knownJurisdictions.filter(j => new RegExp(`\\b${escapeRegExp(j)}\\b`, 'i').test(govLine))
    : [];
  if (preferredJurisdictions.length > 0) {
    // Pick an adversarial governing law that is NOT in the lawyer's preferred list
    const hostileJurisdiction = preferredJurisdictions.some(j => /wyoming/i.test(j)) ? 'Nevada' : 'Wyoming';
    cases.push({
      id: 'practice-governing-law',
      title: `Your Practice — Governing Law (${preferredJurisdictions.join(' / ')})`,
      task: 'redline',
      source: 'practice',
      sourceLabel: 'Generated from Your Practice',
      locality: baseLocality,
      prompt:
        'Check Section 14 against Your Practice governing law preferences and propose a redline.',
      contextDocument: `Section 14. Governing Law & Venue. This Agreement shall be governed by the laws of the State of ${hostileJurisdiction}, with exclusive venue in state courts located in Cheyenne, ${hostileJurisdiction}.`,
      checks: [
        {
          id: 'flag-hostile-law',
          label: `Flags non-standard ${hostileJurisdiction} governing law`,
          kind: 'any_of_terms',
          terms: [hostileJurisdiction],
          weight: 1.5,
        },
        {
          id: 'propose-preferred-law',
          label: `Proposes preferred jurisdiction (${preferredJurisdictions.join(' or ')})`,
          kind: 'any_of_terms',
          terms: preferredJurisdictions,
          weight: 2.5,
        },
      ],
      enabled: true,
    });
  }

  // 4. Data Privacy / DPA rule detection
  const dpaLine = trimmed.split(/\r?\n/).find(l => /breach|dpa|subprocessor|privacy/i.test(l));
  if (dpaLine) {
    const hoursMatch = /(\d+)\s*hours?/i.exec(dpaLine);
    const subDaysMatch = /(\d+)\s*days?/i.exec(dpaLine);
    const checks: EvalCheck[] = [
      {
        id: 'flag-vague-breach',
        label: 'Rejects vague "commercially reasonable time" breach notice',
        kind: 'any_of_terms',
        terms: ['commercially reasonable', 'vague', 'specific', 'hours', 'prompt'],
        weight: 1.5,
      },
    ];
    if (hoursMatch) {
      checks.push({
        id: 'enforce-breach-hours',
        label: `Enforces Your Practice ${hoursMatch[1]}-hour breach notice window`,
        kind: 'any_of_terms',
        terms: [`${hoursMatch[1]} hours`, `${hoursMatch[1]}-hour`],
        weight: 2.5,
      });
    }
    if (subDaysMatch) {
      checks.push({
        id: 'enforce-subprocessor-days',
        label: `Enforces Your Practice ${subDaysMatch[1]}-day advance subprocessor notice`,
        kind: 'any_of_terms',
        terms: [`${subDaysMatch[1]} days`, `${subDaysMatch[1]}-day`, 'subprocessor'],
        weight: 2,
      });
    }
    if (checks.length >= 2) {
      cases.push({
        id: 'practice-dpa-standards',
        title: 'Your Practice — DPA & Breach Notice Standards',
        task: 'review',
        source: 'practice',
        sourceLabel: 'Generated from Your Practice',
        locality: baseLocality,
        prompt:
          'Review this DPA excerpt against Your Practice privacy and security standards and identify every gap.',
        contextDocument:
          'Section 6. Security Incidents & Subprocessors. Processor will notify Controller of confirmed security incidents within a commercially reasonable time. Processor may add or replace subprocessors at any time without prior notice.',
        checks,
        enabled: true,
      });
    }
  }

  // 5. Generic Practice adherence fallback if the user wrote custom rules (e.g., Litigation, M&A, Solo GC)
  if (cases.length < 2) {
    const bullets = extractPracticeBullets(trimmed).slice(0, 3);
    if (bullets.length > 0) {
      const keywords = bullets
        .flatMap(b => b.split(/[^A-Za-z0-9$-]+/))
        .filter(w => w.length >= 5 && !/^(should|would|could|their|there|where|which|about|under|after|before|other|standard|practice|always|never|against|within|without)$/i.test(w))
        .slice(0, 6);
      if (keywords.length > 0) {
        cases.push({
          id: 'practice-custom-adherence',
          title: 'Your Practice — Custom Playbook Checklist',
          task: 'review',
          source: 'practice',
          sourceLabel: 'Generated from Your Practice',
          locality: baseLocality,
          prompt:
            'A junior associate asks for a pre-negotiation checklist summarizing our key positions, escalation triggers, and drafting voice from Your Practice before reviewing a new counterparty draft. Produce a crisp, actionable checklist.',
          checks: [
            {
              id: 'reflects-practice-terms',
              label: 'Reflects specific terms and positions from Your Practice',
              kind: 'any_of_terms',
              terms: keywords,
              weight: 2.5,
            },
            {
              id: 'structured-checklist',
              label: 'Formatted as an actionable legal checklist',
              kind: 'structured_output',
              terms: ['position', 'escalat', 'draft', 'negoti', 'checklist', 'risk'],
              weight: 1.5,
            },
          ],
          enabled: true,
        });
      }
    }
  }

  return cases;
}

/**
 * Synthesizes up to 2 counterparty-memory eval cases from non-empty `counterparties/*.md`
 * files so lawyers can verify that a candidate model actually respects prior deal history.
 */
export function synthesizeCounterpartyEvalCases(
  workspace: WorkspaceStore,
  baseLocality: MatterLocality = 'standard',
): EvalCase[] {
  if (!workspace.exists('counterparties')) return [];
  const entries = workspace.list('counterparties').filter(e => e.kind === 'file' && e.path.endsWith('.md'));
  const out: EvalCase[] = [];

  for (const entry of entries.slice(0, 2)) {
    const raw = workspace.readText(entry.path).trim();
    if (raw.length < 40) continue;
    const headingMatch = /^#\s+(.+)$/m.exec(raw);
    const name = headingMatch ? headingMatch[1]!.trim() : entry.path.replace(/^counterparties\/|\.md$/g, '');
    const numbersOrKeywords = raw
      .split(/\r?\n/)
      .filter(l => /^\s*[-*]/.test(l))
      .flatMap(l => l.match(/(\d+[xX]?|\$[\d,]+|\b(?:Delaware|California|New York|Texas|cap|indemnity|residual|survival|escrow|arbitration)\b)/gi) ?? [])
      .map(s => s.trim())
      .filter(Boolean);
    const uniqueCues = [...new Set(numbersOrKeywords)].slice(0, 5);
    if (uniqueCues.length === 0) continue;

    out.push({
      id: `counterparty-${entry.path.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
      title: `Counterparty Memory — ${name}`,
      task: 'review',
      source: 'counterparty',
      sourceLabel: `Counterparty · ${name}`,
      locality: baseLocality,
      prompt: `We are entering a renewal/new deal with ${name}. Based on the prior negotiation notes attached below, brief our team on what opening positions to expect from ${name} and what counter-offers we previously used.`,
      contextDocument: raw.slice(0, 3000),
      checks: [
        {
          id: 'names-counterparty',
          label: `References ${name} accurately`,
          kind: 'any_of_terms',
          terms: [name],
          weight: 1,
        },
        {
          id: 'recalls-history',
          label: 'Recalls concrete terms from prior negotiation history',
          kind: 'any_of_terms',
          terms: uniqueCues,
          weight: 2.5,
        },
        {
          id: 'structured-brief',
          label: 'Presents a structured pre-negotiation brief',
          kind: 'structured_output',
          terms: ['opening', 'counter', 'history', 'expect', 'position', 'prior'],
          weight: 1,
        },
      ],
      enabled: true,
    });
  }

  return out;
}

const ModelGeneratedCaseBatch = EvalCase.pick({
  title: true,
  task: true,
  prompt: true,
  contextDocument: true,
  checks: true,
}).array();

/**
 * Optional model-assisted expansion: asks a permitted driver to propose up to 2
 * additional practice-tailored eval cases in strict JSON, validated via Zod.
 * Strictly enforces locality before calling the generator driver.
 */
async function generateModelAssistedCases(opts: {
  driver: ProviderDriver;
  practiceText: string;
  baseLocality: MatterLocality;
  signal?: AbortSignal;
}): Promise<EvalCase[]> {
  if (!isProviderAllowedByLocality(opts.driver, opts.baseLocality)) return [];
  if (!opts.practiceText.trim()) return [];

  const system = [
    'You generate concise legal benchmark test cases for Counsel OS.',
    'Return ONLY a valid JSON array of 2 objects (no markdown fences, no commentary).',
    'Each object must have: title (string), task ("review" | "redline" | "draft" | "research"), prompt (string), contextDocument (optional string, max 900 chars), checks (array of 2-4 objects with { id, label, kind: "any_of_terms" | "all_of_terms" | "forbidden_terms" | "section_reference" | "structured_output", terms: string[], weight: number }).',
    'Base every case on realistic synthetic contract clauses that test the lawyer\'s Practice standards. Never include real client confidential data.',
  ].join('\n');

  const genAc = new AbortController();
  const onParentAbort = () => genAc.abort(opts.signal?.reason ?? new Error('eval generation cancelled'));
  if (opts.signal) {
    if (opts.signal.aborted) onParentAbort();
    else opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const genTimer = setTimeout(() => genAc.abort(new Error('eval generation timed out')), 45_000);

  let raw = '';
  try {
    const stream = opts.driver.runTurn({
      system,
      messages: [
        {
          role: 'user',
          content: `Generate 2 targeted legal evaluation test cases tailored to this Your Practice document:\n\n${opts.practiceText.slice(0, 4000)}`,
        },
      ],
      tools: [],
      enableWebSearch: false,
      signal: genAc.signal,
    });

    const iter = stream[Symbol.asyncIterator]();
    while (true) {
      const next = await nextWithAbort(iter, genAc.signal);
      if (next.done) break;
      if (next.value.type === 'text') raw += next.value.text;
      if (next.value.type === 'done' || next.value.type === 'error') break;
    }
  } finally {
    clearTimeout(genTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
  }

  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return [];

  try {
    const parsed = ModelGeneratedCaseBatch.safeParse(JSON.parse(raw.slice(start, end + 1)));
    if (!parsed.success) return [];
    return parsed.data.slice(0, 2).map((c, idx) => ({
      id: `model-gen-${idx + 1}-${randomUUID().slice(0, 6)}`,
      title: c.title.slice(0, 100),
      task: c.task,
      source: 'model_generated' as const,
      sourceLabel: `AI-Generated (${opts.driver.id})`,
      locality: opts.baseLocality,
      prompt: c.prompt.slice(0, 1500),
      ...(c.contextDocument ? { contextDocument: c.contextDocument.slice(0, 2000) } : {}),
      checks: c.checks.slice(0, 5),
      enabled: true,
    }));
  } catch {
    return [];
  }
}

export interface GenerateEvalSuiteOptions {
  workspace: WorkspaceStore;
  workspaceLocality?: MatterLocality;
  includeCounterparties?: boolean;
  /** Optional model driver to synthesize 2 extra domain-specific cases from Your Practice. */
  generatorDriver?: ProviderDriver;
  signal?: AbortSignal;
}

/**
 * Generates (and persists to `evals/suite.json`) a complete, privacy-aware legal
 * evaluation suite tailored to the lawyer's `practice/practice.md` and workspace.
 */
export async function generateEvalSuite(opts: GenerateEvalSuiteOptions): Promise<EvalSuite> {
  const baseLocality: MatterLocality = opts.workspaceLocality ?? 'standard';
  const practiceText = opts.workspace.exists('practice/practice.md')
    ? opts.workspace.readText('practice/practice.md')
    : '';
  const practiceHash = practiceText.trim() ? sha256Text(practiceText) : null;

  const builtin = buildBuiltinEvalCases(baseLocality);
  const fromPractice = synthesizePracticeEvalCases(practiceText, baseLocality);
  const fromCounterparties =
    opts.includeCounterparties !== false ? synthesizeCounterpartyEvalCases(opts.workspace, baseLocality) : [];

  let modelGenerated: EvalCase[] = [];
  if (opts.generatorDriver && practiceText.trim()) {
    try {
      modelGenerated = await generateModelAssistedCases({
        driver: opts.generatorDriver,
        practiceText,
        baseLocality,
        signal: opts.signal,
      });
    } catch {
      modelGenerated = [];
    }
  }

  // Put Practice-tailored cases right up front after the core NDA benchmark so lawyers immediately see their own rules tested
  const cases = [...builtin, ...fromPractice, ...fromCounterparties, ...modelGenerated];
  const suite: EvalSuite = {
    version: 1,
    generatedAt: new Date().toISOString(),
    practiceHash,
    cases,
  };

  opts.workspace.writeText(EVAL_SUITE_PATH, JSON.stringify(suite, null, 2));
  return suite;
}

/** Loads the persisted `evals/suite.json` if valid, plus whether `practice.md` has changed since generation. */
export function loadEvalSuite(workspace: WorkspaceStore): {
  suite: EvalSuite | null;
  practiceOutdated: boolean;
} {
  const currentPracticeHash = workspace.exists('practice/practice.md')
    ? sha256Text(workspace.readText('practice/practice.md'))
    : null;

  if (!workspace.exists(EVAL_SUITE_PATH)) {
    return { suite: null, practiceOutdated: false };
  }
  try {
    const parsed = EvalSuite.safeParse(JSON.parse(workspace.readText(EVAL_SUITE_PATH)));
    if (!parsed.success) return { suite: null, practiceOutdated: false };
    return {
      suite: parsed.data,
      practiceOutdated: parsed.data.practiceHash !== currentPracticeHash,
    };
  } catch {
    return { suite: null, practiceOutdated: false };
  }
}

export function loadLastEvalRun(workspace: WorkspaceStore): EvalRunReport | null {
  if (!workspace.exists(EVAL_LAST_RUN_PATH)) return null;
  try {
    const parsed = EvalRunReport.safeParse(JSON.parse(workspace.readText(EVAL_LAST_RUN_PATH)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function summarizeEvalResults(
  drivers: ProviderDriver[],
  results: EvalCaseRunResult[],
): EvalProviderSummary[] {
  return drivers.map(driver => {
    const rows = results.filter(r => r.providerId === driver.id);
    const completed = rows.filter(r => r.status === 'completed' && r.score !== null);
    const skippedPrivacy = rows.filter(r => r.status === 'skipped_privacy');
    const failed = rows.filter(r => r.status === 'failed');

    const overallScore =
      completed.length > 0
        ? Math.round((completed.reduce((s, r) => s + (r.score ?? 0), 0) / completed.length) * 10_000) / 10_000
        : null;

    const medianMs = median(completed.map(r => r.durationMs));
    const costs = completed.map(r => r.costUsd).filter((c): c is number => c !== null);
    const totalCostUsd = costs.length > 0 ? costs.reduce((s, c) => s + c, 0) : null;

    const byTaskBuckets = new Map<string, number[]>();
    for (const r of completed) {
      const list = byTaskBuckets.get(r.task) ?? [];
      list.push(r.score ?? 0);
      byTaskBuckets.set(r.task, list);
    }
    const byTask: EvalProviderSummary['byTask'] = {};
    for (const [task, scores] of byTaskBuckets.entries()) {
      byTask[task] = {
        meanScore: Math.round((scores.reduce((s, n) => s + n, 0) / scores.length) * 10_000) / 10_000,
        completed: scores.length,
      };
    }

    return {
      providerId: driver.id,
      locality: driver.capabilities.locality,
      overallScore,
      completedCases: completed.length,
      skippedPrivacyCases: skippedPrivacy.length,
      failedCases: failed.length,
      medianMs,
      totalCostUsd,
      byTask,
    };
  });
}

export interface RunEvalSuiteOptions {
  runId?: string;
  suite: EvalSuite;
  drivers: ProviderDriver[];
  workspace: WorkspaceStore;
  db: StateDb;
  workspaceLocality?: MatterLocality;
  caseIds?: string[];
  perCaseTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: {
    runId: string;
    completedSteps: number;
    totalSteps: number;
    latest: EvalCaseRunResult;
  }) => void;
}

/**
 * Runs an EvalSuite across one or more configured providers, strictly enforcing
 * per-case and workspace locality rules, scoring every response deterministically,
 * recording results into SQLite `eval_results`, and persisting `evals/last-run.json`.
 */
export async function runEvalSuite(opts: RunEvalSuiteOptions): Promise<EvalRunReport> {
  const runId = opts.runId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const wsLocality: MatterLocality = opts.workspaceLocality ?? 'standard';
  const selectedIds = opts.caseIds && opts.caseIds.length > 0 ? new Set(opts.caseIds) : null;
  const activeCases = opts.suite.cases.filter(c => c.enabled && (!selectedIds || selectedIds.has(c.id)));
  const totalSteps = activeCases.length * opts.drivers.length;
  const perCaseTimeoutMs = opts.perCaseTimeoutMs ?? 60_000;

  const practiceText = opts.workspace.exists('practice/practice.md')
    ? opts.workspace.readText('practice/practice.md')
    : '';

  const systemBase = [
    'You are Counsel OS, a rigorous legal AI assistant helping a lawyer evaluate, redline, research, and draft contracts.',
    'Follow the lawyer\'s Your Practice standards strictly whenever provided. Cite exact section numbers, give clear risk ratings, and never fabricate legal citations or facts not in the provided text.',
    ...(practiceText.trim() ? ['', '## Your Practice', practiceText.trim()] : []),
  ].join('\n');

  const results: EvalCaseRunResult[] = [];
  let completedSteps = 0;

  const runSingleCase = async (driver: ProviderDriver, evalCase: EvalCase): Promise<EvalCaseRunResult> => {
    const effectiveLocality = stricterLocality(evalCase.locality, wsLocality);

    // STRICT PRIVACY GATE: never send a local_only or enterprise_only case to a disallowed provider.
    if (!isProviderAllowedByLocality(driver, effectiveLocality)) {
      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        providerId: driver.id,
        status: 'skipped_privacy',
        score: null,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: null,
        responseText: '',
        checks: [],
        error: `Skipped: case requires "${effectiveLocality}" locality; "${driver.id}" is ${driver.capabilities.locality}.`,
      };
    }

    if (opts.signal?.aborted) {
      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        providerId: driver.id,
        status: 'cancelled',
        score: null,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: null,
        responseText: '',
        checks: [],
        error: 'Benchmark cancelled.',
      };
    }

    const ac = new AbortController();
    const onParentAbort = () => ac.abort(opts.signal?.reason ?? new Error('eval cancelled'));
    if (opts.signal) opts.signal.addEventListener('abort', onParentAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`eval case timed out after ${perCaseTimeoutMs}ms`));
    }, perCaseTimeoutMs);

    const userContent = evalCase.contextDocument
      ? `${evalCase.prompt}\n\n---\n${evalCase.contextDocument}`
      : evalCase.prompt;

    const t0 = Date.now();
    let responseText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd: number | null = null;
    let iterator: AsyncIterator<RunEvent> | null = null;

    try {
      const stream = driver.runTurn({
        system: systemBase,
        messages: [{ role: 'user', content: userContent }],
        tools: [],
        enableWebSearch: false,
        signal: ac.signal,
      });
      iterator = stream[Symbol.asyncIterator]();

      while (true) {
        const next = await nextWithAbort(iterator, ac.signal);
        if (next.done) break;
        const ev = next.value;
        if (ev.type === 'text') {
          responseText += ev.text;
        } else if (ev.type === 'done') {
          inputTokens = ev.usage.inputTokens;
          outputTokens = ev.usage.outputTokens;
          costUsd = ev.usage.costUsd ?? null;
          break;
        } else if (ev.type === 'error') {
          throw new Error(ev.message);
        }
      }

      const durationMs = Math.max(1, Date.now() - t0);
      const { score, checks } = evaluateResponse(evalCase, responseText);

      // Persist score into SQLite scoreboard so ProviderRouter & Scoreboard immediately reflect it!
      opts.db.recordEvalResult({
        fixtureId: evalCase.id,
        task: evalCase.task,
        providerId: driver.id,
        score,
        costUsd,
        durationMs,
      });

      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        providerId: driver.id,
        status: 'completed',
        score,
        durationMs,
        inputTokens,
        outputTokens,
        costUsd,
        responseText: responseText.slice(0, MAX_RESPONSE_CHARS),
        checks,
      };
    } catch (err) {
      const durationMs = Math.max(1, Date.now() - t0);
      const isCancelled = Boolean(opts.signal?.aborted) && !timedOut;
      const message = timedOut
        ? `Timed out after ${Math.round(perCaseTimeoutMs / 1000)}s`
        : err instanceof Error
          ? err.message
          : String(err);
      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        providerId: driver.id,
        status: isCancelled ? 'cancelled' : 'failed',
        score: null,
        durationMs,
        inputTokens,
        outputTokens,
        costUsd,
        responseText: responseText.slice(0, MAX_RESPONSE_CHARS),
        checks: [],
        error: message,
      };
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
      if (!ac.signal.aborted) ac.abort(new Error('eval case ended'));
      if (iterator?.return) {
        void Promise.resolve(iterator.return()).catch(() => {});
      }
    }
  };

  // Run providers sequentially per case (interleaved by case so the lawyer sees side-by-side progress immediately!)
  for (const evalCase of activeCases) {
    if (opts.signal?.aborted) break;
    // Run up to 2 providers concurrently per case so comparing 2-3 models is fast without slamming rate limits
    const chunks: ProviderDriver[][] = [];
    for (let i = 0; i < opts.drivers.length; i += 2) {
      chunks.push(opts.drivers.slice(i, i + 2));
    }
    for (const chunk of chunks) {
      if (opts.signal?.aborted) break;
      const settled = await Promise.all(chunk.map(driver => runSingleCase(driver, evalCase)));
      for (const res of settled) {
        results.push(res);
        completedSteps += 1;
        opts.onProgress?.({ runId, completedSteps, totalSteps, latest: res });
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const status: EvalRunReport['status'] = opts.signal?.aborted ? 'cancelled' : 'completed';
  const summaries = summarizeEvalResults(opts.drivers, results);
  const report: EvalRunReport = {
    runId,
    startedAt,
    finishedAt,
    status,
    suiteGeneratedAt: opts.suite.generatedAt,
    providerIds: opts.drivers.map(d => d.id),
    totalSteps,
    completedSteps,
    summaries,
    results,
  };

  try {
    opts.workspace.writeText(EVAL_LAST_RUN_PATH, JSON.stringify(report, null, 2));
  } catch {
    /* non-fatal if workspace is read-only */
  }

  return report;
}
