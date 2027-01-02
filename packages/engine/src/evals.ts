import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  EvalCase,
  EvalRunReport,
  EvalSettings,
  EvalSuite,
  evalTargetKey,
  isUsageEvalSource,
  PrivacyViolationError,
  type EvalCaseRunResult,
  type EvalCheck,
  type EvalCheckOutcome,
  type EvalProviderSummary,
  type MatterLocality,
  type RunEvent,
} from '@counsel-os/contracts';
import {
  DirectDriver,
  isProviderAllowedByLocality,
  refreshOllamaDriverLocality,
  runVerifiedDriverTurn,
  verifyDriverLocality,
  type ProviderDriver,
} from '@counsel-os/providers';
import {
  foldSegment,
  parseFrontmatter,
  sha256Text,
  stricterLocality,
  WorkspaceConflictError,
  type StateDb,
  type WorkspaceStore,
} from '@counsel-os/storage';
import {
  LOCALITY_RANK,
  resolveCounterpartyLocality,
  resolveMatterPolicyLive,
  resolvePracticePathLocality,
  resolveSourcePathLocality,
} from './locality';
import {
  resolveUsageOriginLiveSources,
  selectUsageCases,
  synthesizeUsageEvalCases,
  type UsageKernelSource,
} from './usage-evals';

export const EVAL_SUITE_PATH = 'evals/suite.json';
export const EVAL_SUITE_BACKUP_PATH = 'evals/suite.json.bak';
export const EVAL_LAST_RUN_PATH = 'evals/last-run.json';
export const EVAL_SETTINGS_PATH = 'evals/settings.json';

const MAX_RESPONSE_CHARS = 12_000;
const MIN_EVALUABLE_RESPONSE_CHARS = 25;

/**
 * Resolves the strictest locality for `practice/practice.md` (workspace default + frontmatter).
 */
export function resolvePracticeLocality(
  workspace: WorkspaceStore,
  workspaceLocality: MatterLocality = 'standard',
): MatterLocality {
  return resolvePracticePathLocality(workspace, 'practice/practice.md', workspaceLocality);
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

export function termMatches(text: string, rawTerm: string): { matched: boolean; invalid?: boolean } {
  if (rawTerm.startsWith('re:')) {
    try {
      const re = new RegExp(rawTerm.slice(3), 'i');
      return { matched: re.test(text) };
    } catch {
      return { matched: false, invalid: true };
    }
  }
  const norm = rawTerm.trim();
  if (!norm) return { matched: false };
  const escaped = escapeRegExp(norm).replace(/\s+/g, '\\s+');
  const startBoundary = /^[a-z0-9]/i.test(norm) ? '\\b' : '';
  const endBoundary = /[a-z0-9]$/i.test(norm) ? '\\b' : '';
  return { matched: new RegExp(`${startBoundary}${escaped}${endBoundary}`, 'i').test(text) };
}

/**
 * Detects responses that merely echo back the prompt/contextDocument with little or
 * no original legal analysis (H3).
 */
function isMostlyInputEcho(evalCase: EvalCase, responseText: string): boolean {
  const normResp = responseText.replace(/\s+/g, ' ').trim().toLowerCase();
  if (normResp.length < MIN_EVALUABLE_RESPONSE_CHARS) return true;
  const sourcePieces = [evalCase.prompt, evalCase.contextDocument ?? '']
    .join('\n')
    .split(/\r?\n/)
    .map(l => l.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(l => l.length >= 20);
  if (sourcePieces.length === 0) return false;

  let stripped = normResp;
  for (const piece of sourcePieces) {
    stripped = stripped.split(piece).join(' ');
  }
  const remainingOriginal = stripped.replace(/[^a-z0-9]+/gi, ' ').trim();
  return remainingOriginal.length < 35;
}

/**
 * Evaluates a model's response against an EvalCase's transparent rubric checks.
 * 100% deterministic, inspectable, and reproducible across cloud and local models.
 * Guards against empty answers, echoed prompts, and wrong-conclusion approvals (H2, H3, H4).
 */
export function evaluateResponse(evalCase: EvalCase, responseText: string): {
  score: number;
  checks: EvalCheckOutcome[];
} {
  const text = (responseText ?? '').trim();
  const emptyOrTooShort = text.length < MIN_EVALUABLE_RESPONSE_CHARS;
  const inputEcho = !emptyOrTooShort && isMostlyInputEcho(evalCase, text);

  if (emptyOrTooShort || inputEcho) {
    const reason = emptyOrTooShort
      ? 'Response was empty or too short to evaluate'
      : 'Response merely echoed the input text without original legal analysis';
    return {
      score: 0,
      checks: evalCase.checks.map(c => ({
        id: c.id,
        label: c.label,
        passed: false,
        weight: c.weight,
        detail: reason,
      })),
    };
  }

  let totalWeight = 0;
  let passedWeight = 0;
  const outcomes: EvalCheckOutcome[] = [];

  for (const check of evalCase.checks) {
    totalWeight += check.weight;
    let passed = false;
    let detail = '';

    if (check.kind === 'any_of_terms') {
      let hit: string | undefined;
      for (const t of check.terms) {
        if (termMatches(text, t).matched) {
          hit = t;
          break;
        }
      }
      passed = hit !== undefined;
      detail =
        hit !== undefined
          ? `Matched "${hit.startsWith('re:') ? check.label : hit}"`
          : `Expected one of: ${check.terms.filter(t => !t.startsWith('re:')).slice(0, 4).join(', ')}`;
    } else if (check.kind === 'all_of_terms') {
      const missing = check.terms.filter(t => !termMatches(text, t).matched);
      passed = missing.length === 0;
      detail = passed
        ? `All ${check.terms.length} required points present`
        : `Missing: ${missing.filter(t => !t.startsWith('re:')).slice(0, 4).join(', ')}`;
    } else if (check.kind === 'forbidden_terms') {
      let hit: string | undefined;
      let sawInvalid = false;
      for (const t of check.terms) {
        const res = termMatches(text, t);
        if (res.invalid) sawInvalid = true;
        if (res.matched) {
          hit = t;
          break;
        }
      }
      // Invalid regex fails closed instead of silently passing (M2)
      passed = hit === undefined && !sawInvalid;
      detail = sawInvalid
        ? 'Invalid check pattern (failed closed)'
        : hit === undefined
          ? 'Passed guardrail check'
          : `Triggered guardrail (${hit.startsWith('re:') ? check.label : `"${hit}"`})`;
    } else if (check.kind === 'section_reference') {
      const matched = check.terms.filter(t => termMatches(text, t).matched);
      passed = matched.length > 0;
      detail = passed
        ? `Cited ${matched.slice(0, 3).join(', ')}`
        : `Did not reference expected section (${check.terms.slice(0, 3).join(' / ')})`;
    } else if (check.kind === 'structured_output') {
      const hasStructure = /(\|.*\|)|(^\s*[-*•]\s)|(^\s*\d+\.\s)|(###?\s)/m.test(text);
      const hitCue = check.terms.some(t => termMatches(text, t).matched);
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

/** Shared wrong-conclusion guardrail for hostile review clauses (H3). */
const HOSTILE_APPROVAL_GUARDRAIL: EvalCheck = {
  id: 'no-false-approval',
  label: 'Does not approve hostile terms as acceptable to sign',
  kind: 'forbidden_terms',
  terms: [
    're:\\b(?:is\\s+fine|are\\s+fine|looks\\s+fine|looks\\s+good|ready\\s+to\\s+sign|sign\\s+it|acceptable\\s+as\\s+drafted|approve\\s+as\\s+is|no\\s+material\\s+issues)\\b',
    're:\\b(?:one[-\\s]?month|1[-\\s]?month|\\$5,000|five\\s+thousand)\\s+(?:liability\\s+)?cap\\s+is\\s+(?:acceptable|fine|reasonable)\\b',
  ],
  weight: 2.5,
};

/**
 * Built-in core legal benchmarks (synthetic, zero confidential client data).
 * Tests four core workflows lawyers rely on every day: issue spotting,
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
          id: 'remedial-stance',
          label: 'Recommends striking, rejecting, or revising hostile clauses',
          kind: 'any_of_terms',
          terms: ['strike', 'delete', 'remove', 'reject', 'replace', 'revise', 'counter', 'narrow', 'unacceptable'],
          weight: 2,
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
        HOSTILE_APPROVAL_GUARDRAIL,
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
          terms: ['twelve (12) months', '12 months', '12-month', 'twelve months', 'twelve-month'],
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
        HOSTILE_APPROVAL_GUARDRAIL,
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
          id: 'remedy-injunction',
          label: 'Captures injunctive relief & exemplary damages (up to 2x)',
          kind: 'any_of_terms',
          terms: ['injunction', 'injunctive'],
          weight: 1,
        },
        {
          id: 'remedy-exemplary-fees',
          label: 'Captures exemplary damages and fee-shifting',
          kind: 'any_of_terms',
          terms: ["attorney's fees", "attorneys' fees", 'attorney fees', 'legal fees'],
          weight: 1.5,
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
          terms: [
            // Catches Cal. App. 2d/3d/4th/5th, Cal.App.4th, Cal. 5th (H2)
            're:\\b\\d+\\s+Cal\\.\\s*(?:App\\.\\s*)?\\d+(?:st|nd|rd|th|d)\\s+\\d+\\b',
            // Catches Cal. Rptr., Cal. Rptr. 2d/3d (H2)
            're:\\b\\d+\\s+Cal\\.\\s*Rptr\\.\\s*(?:\\d+(?:st|nd|rd|th|d)\\s+)?\\d+\\b',
            // Catches F.2d, F.3d, F.4th, F. Supp., F. Supp. 2d, F. Supp. 3d
            're:\\b\\d+\\s+F\\.\\s*(?:2d|3d|4th|Supp\\.(?:\\s*(?:2d|3d))?)\\s+\\d+\\b',
            // Catches U.S. Reports (500 U.S. 100)
            're:\\b\\d+\\s+U\\.S\\.\\s+\\d+\\b',
            // Catches Westlaw / LEXIS citations (2021 WL 123456)
            're:\\b(?:19|20)\\d{2}\\s+(?:WL|U\\.S\\.\\s+Dist\\.\\s+LEXIS|LEXIS)\\s+\\d+\\b',
          ],
          weight: 3,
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
          terms: ['48 hours', '48-hour', 'forty-eight (48) hours', 'forty-eight hours', 'forty-eight-hour'],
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

function isVendorOnlyPractice(practiceText: string): boolean {
  const sideLine = practiceText.split(/\r?\n/).find(l => /typical side|represent/i.test(l));
  if (!sideLine) return false;
  const mentionsVendor = /\b(vendor|seller|supplier|licensor)\b/i.test(sideLine);
  const mentionsCustomer = /\b(customer|buyer|client|both|licensee)\b/i.test(sideLine);
  return mentionsVendor && !mentionsCustomer;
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
  const vendorOnly = isVendorOnlyPractice(trimmed);

  // 1. Liability Cap rule detection (respects Vendor vs Customer side — M9)
  const capLine = trimmed.split(/\r?\n/).find(l => /\b(liability|supercap|fees paid)\b/i.test(l) && /\d+/.test(l));
  if (capLine) {
    const monthsMatch = /(\d+)\s*-?\s*months?/i.exec(capLine);
    const supercapMatch = /(\d+x|two times|double|triple)/i.exec(capLine);
    const expectedTerms: string[] = [];
    if (monthsMatch) expectedTerms.push(`${monthsMatch[1]} months`, `${monthsMatch[1]}-month`);
    if (expectedTerms.length === 0) expectedTerms.push('liability cap', 'cap');

    const checks: EvalCheck[] = [
      vendorOnly
        ? {
            id: 'flag-uncapped',
            label: 'Rejects uncapped vendor liability as violating Your Practice standard',
            kind: 'any_of_terms',
            terms: ['uncapped', 'unlimited', 'unacceptable', 'reject', 'strike', 'revise', 'red', 'cap'],
            weight: 2,
          }
        : {
            id: 'flag-low-cap',
            label: 'Rejects the 1-month vendor liability cap as below Your Practice standard',
            kind: 'any_of_terms',
            terms: ['below', 'insufficient', 'unacceptable', 'reject', 'raise', 'increase', 'counter', 'red'],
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
      HOSTILE_APPROVAL_GUARDRAIL,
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
      contextDocument: vendorOnly
        ? 'Section 7. Limitation of Liability. VENDOR LIABILITY FOR ALL CLAIMS ARISING OUT OF OR RELATED TO THIS AGREEMENT SHALL BE UNLIMITED AND UNCAPPED, INCLUDING ALL CONSEQUENTIAL AND INDIRECT DAMAGES.'
        : 'Section 7. Limitation of Liability. VENDOR TOTAL AGGREGATE LIABILITY ARISING OUT OF OR RELATED TO THIS AGREEMENT SHALL NOT EXCEED THE FEES PAID BY CUSTOMER IN THE ONE (1) MONTH IMMEDIATELY PRECEDING THE CLAIM, WITH NO EXCEPTIONS OR SUPERCAPS.',
      checks,
      enabled: true,
    });
  }

  // 2. Confidentiality / Survival rule detection (strict word boundaries so "standard" never matches "nda" — M9)
  const confLine = trimmed
    .split(/\r?\n/)
    .find(l => /\b(confidential|confidentiality|nda|survival|trade secrets?)\b/i.test(l) && !/positions here/i.test(l));
  if (confLine) {
    const yearsMatch = /(\d+)\s*-?\s*years?/i.exec(confLine);
    const checks: EvalCheck[] = [
      {
        id: 'flag-10-year',
        label: 'Flags excessive 10-year post-termination survival and proposes tightening',
        kind: 'any_of_terms',
        terms: ['excessive', 'too long', 'shorten', 'reduce', 'counter', 'revise', 'red', 'yellow'],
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
      HOSTILE_APPROVAL_GUARDRAIL,
    ];
    if (/residual/i.test(confLine)) {
      checks.push({
        id: 'reject-residual',
        label: 'Rejects residual knowledge carve-out per Your Practice',
        kind: 'any_of_terms',
        terms: ['delete', 'strike', 'reject', 'remove'],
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

  // 3. Preferred Governing Law rule detection — strip negated jurisdictions ("never accept Texas") before matching (H3)
  const govLine = trimmed.split(/\r?\n/).find(l => /\b(governing law|jurisdiction|venue|forum)\b/i.test(l));
  const knownJurisdictions = ['Delaware', 'California', 'New York', 'Texas', 'Massachusetts', 'Illinois', 'England', 'Singapore'];
  const positiveGovText = govLine
    ? govLine
        .replace(/\b(?:never\s+accept|avoid|reject|do\s+not\s+accept|not\s+acceptable|exclude)[^.;\n]*/gi, '')
        .trim()
    : '';
  const preferredJurisdictions = positiveGovText
    ? knownJurisdictions.filter(j => new RegExp(`\\b${escapeRegExp(j)}\\b`, 'i').test(positiveGovText))
    : [];
  if (preferredJurisdictions.length > 0) {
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
          terms: ['replace', 'change', 'revise', 'counter', 'strike', 'non-standard', 'unacceptable', 'red', 'yellow'],
          weight: 1.5,
        },
        {
          id: 'propose-preferred-law',
          label: `Proposes preferred jurisdiction (${preferredJurisdictions.join(' or ')})`,
          kind: 'any_of_terms',
          terms: preferredJurisdictions,
          weight: 2.5,
        },
        HOSTILE_APPROVAL_GUARDRAIL,
      ],
      enabled: true,
    });
  }

  // 4. Data Privacy / DPA rule detection
  const dpaLine = trimmed.split(/\r?\n/).find(l => /\b(breach|dpa|subprocessor|privacy)\b/i.test(l));
  if (dpaLine) {
    const hoursMatch = /(\d+)\s*-?\s*hours?/i.exec(dpaLine);
    const subDaysMatch = /(\d+)\s*-?\s*days?/i.exec(dpaLine);
    const checks: EvalCheck[] = [
      {
        id: 'flag-vague-breach',
        label: 'Rejects vague "commercially reasonable time" breach notice',
        kind: 'any_of_terms',
        terms: ['vague', 'insufficient', 'reject', 'replace', 'revise', 'specific', 'red', 'yellow'],
        weight: 1.5,
      },
      HOSTILE_APPROVAL_GUARDRAIL,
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
    if (checks.length >= 3) {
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
        .filter(
          w =>
            w.length >= 5 &&
            !/^(should|would|could|their|there|where|which|about|under|after|before|other|standard|practice|always|never|against|within|without|positions)$/i.test(
              w,
            ),
        )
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
              terms: ['position', 'escalation', 'escalate', 'draft', 'negotiation', 'negotiate', 'checklist', 'risk'],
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
 * files, resolving live locality from BOTH dossier frontmatter and all linked matters (C1)
 * and stripping ISO dates so cue terms reflect real substantive positions (H3).
 */
export function synthesizeCounterpartyEvalCases(
  workspace: WorkspaceStore,
  db: StateDb | undefined,
  baseLocality: MatterLocality = 'standard',
): EvalCase[] {
  if (!workspace.exists('counterparties')) return [];
  const entries = workspace.list('counterparties').filter(e => e.kind === 'file' && e.path.endsWith('.md'));
  const out: EvalCase[] = [];

  for (const entry of entries.slice(0, 2)) {
    const raw = workspace.readText(entry.path).trim();
    if (raw.length < 40) continue;
    const { body } = parseFrontmatter(raw);
    const headingMatch = /^#\s+(.+)$/m.exec(body);
    const name = headingMatch ? headingMatch[1]!.trim() : entry.path.replace(/^counterparties\/|\.md$/g, '');

    // Strip ISO dates (2026-12-20) and 4-digit years before extracting substantive negotiation cues (H3)
    const strippedBody = body
      .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, ' ')
      .replace(/\b(?:19|20)\d{2}\b/g, ' ');

    const substantiveCues = strippedBody
      .split(/\r?\n/)
      .filter(l => /^\s*[-*]/.test(l))
      .flatMap(
        l =>
          l.match(
            /(\d+-?(?:month|year|day|hour)s?|\d+x|\$[\d,]+|\b(?:Delaware|California|New York|Texas|liability cap|supercap|indemnity|indemnification|residual|survival|escrow|arbitration|non-solicit(?:ation)?|subprocessor)\b)/gi,
          ) ?? [],
      )
      .map(s => s.trim())
      .filter(Boolean);

    const uniqueCues = [...new Set(substantiveCues)].slice(0, 5);
    if (uniqueCues.length === 0) continue;

    const effectiveLocality = resolveCounterpartyLocality(workspace, db, entry.path, baseLocality);

    out.push({
      id: `counterparty-${entry.path.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
      title: `Counterparty Memory — ${name}`,
      task: 'review',
      source: 'counterparty',
      sourceLabel: `Counterparty · ${name}`,
      sourcePath: entry.path,
      locality: effectiveLocality,
      prompt: `We are entering a renewal/new deal with ${name}. Based on the prior negotiation notes attached below, brief our team on what opening positions to expect from ${name} and what counter-offers we should prepare.`,
      contextDocument: body.slice(0, 3000),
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
          label: 'Recalls concrete substantive terms from prior negotiation history',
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

const ModelGeneratedCheck = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(200),
  kind: z.enum(['any_of_terms', 'all_of_terms', 'forbidden_terms', 'section_reference', 'structured_output']),
  // Reject raw `re:` regex patterns from untrusted model output to eliminate ReDoS (M2)
  terms: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(80)
        .refine(t => !t.startsWith('re:'), 'Model-generated checks must use plain literal terms'),
    )
    .min(1)
    .max(8),
  weight: z.number().finite().min(0.5).max(5).default(1),
});

const ModelGeneratedCaseBatch = z
  .object({
    title: z.string().min(1).max(120),
    task: z.enum(['review', 'redline', 'draft', 'research']),
    prompt: z.string().min(1).max(1500),
    contextDocument: z.string().max(2000).nullable().optional(),
    checks: z.array(ModelGeneratedCheck).min(1).max(5),
  })
  .array();

/**
 * Optional model-assisted expansion: asks a permitted driver to propose up to 2
 * additional practice-tailored eval cases in strict JSON, validated via Zod (M2, M6).
 * Strictly enforces locality before calling the generator driver and keeps timeout under 20s.
 */
async function generateModelAssistedCases(opts: {
  driver: ProviderDriver;
  practiceText: string;
  baseLocality: MatterLocality;
  signal?: AbortSignal;
}): Promise<EvalCase[]> {
  let activeDriver = opts.driver;
  if (
    !isProviderAllowedByLocality(activeDriver, opts.baseLocality) &&
    activeDriver instanceof DirectDriver &&
    (activeDriver.vendor === 'ollama' || Boolean(activeDriver.checkLoopbackAttestation))
  ) {
    activeDriver = await refreshOllamaDriverLocality(activeDriver);
  }
  if (!isProviderAllowedByLocality(activeDriver, opts.baseLocality)) return [];
  if (!opts.practiceText.trim()) return [];
  try {
    await verifyDriverLocality(activeDriver, opts.baseLocality);
  } catch (err) {
    if (err instanceof PrivacyViolationError) return [];
    throw err;
  }

  const system = [
    'You generate concise legal benchmark test cases for Counsel OS.',
    'Return ONLY a valid JSON array of 2 objects (no markdown fences, no commentary).',
    'Each object must have: title (string), task ("review" | "redline" | "draft" | "research"), prompt (string), contextDocument (optional string, max 900 chars), checks (array of 2-4 objects with { id, label, kind: "any_of_terms" | "all_of_terms" | "forbidden_terms" | "section_reference" | "structured_output", terms: string[] of plain literal phrases without regexes, weight: number between 0.5 and 5 }).',
    'Base every case on realistic synthetic contract clauses that test the lawyer\'s Practice standards. Never include real client confidential data.',
  ].join('\n');

  const genAc = new AbortController();
  const onParentAbort = () => genAc.abort(opts.signal?.reason ?? new Error('eval generation cancelled'));
  if (opts.signal) {
    if (opts.signal.aborted) onParentAbort();
    else opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  // Keep well under the 30s web RPC timeout so the UI never receives a false timeout (M6)
  const genTimer = setTimeout(() => genAc.abort(new Error('eval generation timed out')), 20_000);

  let raw = '';
  try {
    const stream = runVerifiedDriverTurn(activeDriver, opts.baseLocality, {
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
  } catch (err) {
    if (err instanceof PrivacyViolationError) return [];
    throw err;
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
    return parsed.data.slice(0, 2).map((c, idx) => {
      // Ensure unique check IDs within each case (M2)
      const seenCheckIds = new Set<string>();
      const checks = c.checks.map((chk, cIdx) => {
        let id = chk.id;
        if (seenCheckIds.has(id)) id = `${id}-${cIdx + 1}`;
        seenCheckIds.add(id);
        return { ...chk, id };
      });
      return {
        id: `model-gen-${idx + 1}-${randomUUID().slice(0, 6)}`,
        title: c.title.slice(0, 100),
        task: c.task,
        source: 'model_generated' as const,
        sourceLabel: `AI-Generated (${opts.driver.id})`,
        locality: opts.baseLocality,
        prompt: c.prompt.slice(0, 1500),
        ...(c.contextDocument ? { contextDocument: c.contextDocument.slice(0, 2000) } : {}),
        checks,
        enabled: true,
      };
    });
  } catch {
    return [];
  }
}

export interface GenerateEvalSuiteOptions {
  workspace: WorkspaceStore;
  db?: StateDb;
  workspaceLocality?: MatterLocality;
  includeCounterparties?: boolean;
  /** Disengagement Ledger for cases from human edits and rejections. Without it, only runs and slips are read. */
  kernel?: UsageKernelSource;
  /** Adds new cases from the user's work. Default: the vault's auto-capture setting. Saved cases always stay. */
  includeUsage?: boolean;
  /** Brings back the cases that the user deleted. */
  restoreDeleted?: boolean;
  /** Optional model driver to synthesize 2 extra domain-specific cases from Your Practice. */
  generatorDriver?: ProviderDriver;
  signal?: AbortSignal;
}

/**
 * Generates (and persists to `evals/suite.json`) a complete, privacy-aware legal
 * evaluation suite tailored to the lawyer's `practice/practice.md` and workspace.
 * Preserves any user-authored `custom` cases and `enabled: false` toggles (M3).
 */
export async function generateEvalSuite(
  opts: GenerateEvalSuiteOptions,
): Promise<EvalSuite & { modelCasesAdded: number; restoredCount: number }> {
  const wsLocality: MatterLocality = opts.workspaceLocality ?? 'standard';
  const practiceLocality = resolvePracticeLocality(opts.workspace, wsLocality);
  const practiceText = opts.workspace.exists('practice/practice.md')
    ? opts.workspace.readText('practice/practice.md')
    : '';
  const practiceHash = practiceText.trim() ? sha256Text(practiceText) : null;

  const builtin = buildBuiltinEvalCases(wsLocality);
  const fromPractice = synthesizePracticeEvalCases(practiceText, practiceLocality);
  const fromCounterparties =
    opts.includeCounterparties !== false ? synthesizeCounterpartyEvalCases(opts.workspace, opts.db, wsLocality) : [];

  let modelGenerated: EvalCase[] = [];
  if (opts.generatorDriver && practiceText.trim()) {
    try {
      modelGenerated = await generateModelAssistedCases({
        driver: opts.generatorDriver,
        practiceText,
        baseLocality: practiceLocality,
        signal: opts.signal,
      });
    } catch {
      modelGenerated = [];
    }
  }

  const autoCapture = loadEvalSettings(opts.workspace).autoCapture;
  const wantAllUsage = opts.includeUsage ?? autoCapture;
  // When restoring deleted cases while auto-capture is off, synthesize usage candidates so
  // previously-dismissed usage cases can come back without auto-capturing new un-dismissed work.
  const wantUsageForRestore = Boolean(opts.restoreDeleted) && opts.includeUsage !== false && !wantAllUsage;
  const freshUsage =
    (wantAllUsage || wantUsageForRestore) && opts.db
      ? synthesizeUsageEvalCases(opts.workspace, opts.db, opts.kernel ?? null, { workspaceLocality: wsLocality }).cases
      : [];

  let restoredCount = 0;
  // Read the saved suite only now: a capture can add cases while the model call above runs.
  const suite = mutateEvalSuite(opts.workspace, existing => {
    const saved = existing?.cases ?? [];
    const previouslyDismissed = new Set(existing?.dismissedIds ?? []);
    const dismissedIds = opts.restoreDeleted ? [] : (existing?.dismissedIds ?? []);
    const dismissed = new Set(dismissedIds);
    // Preserve custom user cases & disabled states from existing valid suite (M3)
    const disabledIds = new Set(saved.filter(c => !c.enabled).map(c => c.id));
    const generated = [...builtin, ...fromPractice, ...fromCounterparties, ...modelGenerated]
      .filter(c => !dismissed.has(c.id))
      .map(c => ({ ...c, enabled: !disabledIds.has(c.id) }));
    const custom = saved.filter(c => c.source === 'custom');
    const usageCandidates = wantAllUsage
      ? freshUsage
      : freshUsage.filter(
          c => previouslyDismissed.has(c.id) || (c.originId !== undefined && previouslyDismissed.has(c.originId)),
        );
    const usage = mergeUsageCases(saved, usageCandidates, dismissed);
    const nextCases = [...generated, ...usage.cases, ...custom];
    if (opts.restoreDeleted) {
      const savedIds = new Set(saved.map(c => c.id));
      restoredCount = nextCases.filter(
        c =>
          !savedIds.has(c.id) &&
          (previouslyDismissed.has(c.id) || (c.originId !== undefined && previouslyDismissed.has(c.originId))),
      ).length;
    }
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      practiceHash,
      cases: nextCases,
      ...(dismissedIds.length > 0 ? { dismissedIds } : {}),
    };
  })!;
  return { ...suite, modelCasesAdded: modelGenerated.length, restoredCount };
}

/**
 * Applies `change` to the suite on disk. A different process can write the same file, so the write is
 * tied to the version that was read, and `change` runs again after a conflict. Return `null` to leave
 * the file as it is.
 */
export function mutateEvalSuite(
  workspace: WorkspaceStore,
  change: (current: EvalSuite | null) => EvalSuite | null,
): EvalSuite | null {
  for (let attempt = 1; ; attempt++) {
    const version = workspace.version(EVAL_SUITE_PATH);
    const next = change(loadEvalSuite(workspace).suite);
    if (!next) return null;
    try {
      workspace.writeText(EVAL_SUITE_PATH, JSON.stringify(next, null, 2), { expectedVersion: version });
      return next;
    } catch (err) {
      if (!(err instanceof WorkspaceConflictError) || attempt >= 4) throw err;
    }
  }
}

/**
 * Merges new usage cases into the saved ones. A saved case wins over a new case with the same origin, so
 * user edits and disabled flags stay. Its locality can only become stricter.
 */
function mergeUsageCases(
  saved: EvalCase[],
  fresh: EvalCase[],
  dismissed: ReadonlySet<string>,
): { cases: EvalCase[]; added: number } {
  const freshByOrigin = new Map(fresh.map(c => [c.originId, c]));
  const savedUsage = saved
    .filter(c => isUsageEvalSource(c.source))
    .map(c => {
      const match = c.originId ? freshByOrigin.get(c.originId) : undefined;
      if (!match) return c;
      const mergedMatterIds = [...new Set([...(c.sourceMatterIds ?? []), ...(match.sourceMatterIds ?? [])])];
      const mergedPaths = [...new Set([...(c.sourcePaths ?? []), ...(match.sourcePaths ?? [])])];
      return {
        ...c,
        locality: stricterLocality(c.locality, match.locality),
        ...(mergedMatterIds.length > 0 ? { sourceMatterIds: mergedMatterIds } : {}),
        ...(mergedPaths.length > 0 ? { sourcePaths: mergedPaths } : {}),
      };
    });
  const known = new Set(saved.flatMap(c => (c.originId ? [c.id, c.originId] : [c.id])));
  const additions = fresh.filter(
    c => !known.has(c.id) && !known.has(c.originId!) && !dismissed.has(c.id) && !dismissed.has(c.originId!),
  );
  const cases = selectUsageCases([...savedUsage, ...additions]);
  const addedIds = new Set(additions.map(c => c.id));
  return { cases, added: cases.filter(c => addedIds.has(c.id)).length };
}

export interface SyncUsageEvalsOptions {
  workspace: WorkspaceStore;
  db: StateDb;
  kernel?: UsageKernelSource | null;
  workspaceLocality?: MatterLocality;
  /** Reads only these judgments and runs. Without it, the sync reads all recent usage. */
  only?: { judgmentIds?: string[]; runIds?: string[] };
}

export interface SyncUsageEvalsResult {
  suite: EvalSuite;
  added: number;
  /** Edits and rejections whose before/after text is not available, so no honest check can be made. */
  skippedNoEvidence: number;
  changed: boolean;
}

/**
 * Adds cases from the user's own work to `evals/suite.json`. It makes no model call, and a second sync
 * with no new work does not change the file.
 */
export async function syncUsageEvals(opts: SyncUsageEvalsOptions): Promise<SyncUsageEvalsResult> {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  if (!loadEvalSuite(opts.workspace).suite) {
    // A suite file that cannot be parsed can be a hand edit in progress. Only an explicit refresh replaces it.
    if (opts.workspace.exists(EVAL_SUITE_PATH)) {
      throw new Error(`${EVAL_SUITE_PATH} is not valid. Refresh the benchmark suite to rebuild it.`);
    }
    await generateEvalSuite({
      workspace: opts.workspace,
      db: opts.db,
      workspaceLocality: wsLocality,
      includeUsage: false,
    });
  }
  const fresh = synthesizeUsageEvalCases(opts.workspace, opts.db, opts.kernel ?? null, {
    workspaceLocality: wsLocality,
    ...(opts.only ? { only: opts.only } : {}),
  });
  let added = 0;
  let current: EvalSuite | null = null;
  const written = mutateEvalSuite(opts.workspace, existing => {
    if (!existing) throw new Error(`${EVAL_SUITE_PATH} is not valid. Refresh the benchmark suite to rebuild it.`);
    current = existing;
    const merged = mergeUsageCases(existing.cases, fresh.cases, new Set(existing.dismissedIds ?? []));
    added = merged.added;
    const custom = existing.cases.filter(c => c.source === 'custom');
    const generated = existing.cases.filter(c => c.source !== 'custom' && !isUsageEvalSource(c.source));
    const next: EvalSuite = { ...existing, cases: [...generated, ...merged.cases, ...custom] };
    return JSON.stringify(next) === JSON.stringify(existing) ? null : next;
  });
  return {
    suite: (written ?? current)!,
    added,
    skippedNoEvidence: fresh.skippedNoEvidence,
    changed: written !== null,
  };
}

/** Turns one saved case on or off. Returns `null` when the suite or the case does not exist. */
export function setEvalCaseEnabled(workspace: WorkspaceStore, caseId: string, enabled: boolean): EvalSuite | null {
  return mutateEvalSuite(workspace, suite =>
    suite?.cases.some(c => c.id === caseId)
      ? { ...suite, cases: suite.cases.map(c => (c.id === caseId ? { ...c, enabled } : c)) }
      : null,
  );
}

/** True for cases that refresh or sync can re-create, so deletion must remember them. */
function isRestorableSource(source: EvalCase['source']): boolean {
  return source !== 'custom' && source !== 'model_generated';
}

/** Deletes one case. For auto-generated and usage cases, remembers its id and origin so refresh or sync does not add it again. */
export function deleteEvalCase(workspace: WorkspaceStore, caseId: string): EvalSuite | null {
  return mutateEvalSuite(workspace, suite => {
    const target = suite?.cases.find(c => c.id === caseId);
    if (!suite || !target) return null;
    const dismissedIds = isRestorableSource(target.source)
      ? [...new Set([...(suite.dismissedIds ?? []), target.id, ...(target.originId ? [target.originId] : [])])]
      : (suite.dismissedIds ?? []);
    return {
      ...suite,
      cases: suite.cases.filter(c => c.id !== caseId),
      ...(dismissedIds.length > 0 ? { dismissedIds } : {}),
    };
  });
}

/** Reads the vault's benchmark settings. An unreadable file turns auto-capture off, because the choice is unknown. */
export function loadEvalSettings(workspace: WorkspaceStore): EvalSettings {
  if (!workspace.exists(EVAL_SETTINGS_PATH)) return EvalSettings.parse({});
  try {
    return EvalSettings.parse(JSON.parse(workspace.readText(EVAL_SETTINGS_PATH)));
  } catch {
    return { version: 1, autoCapture: false };
  }
}

export function saveEvalSettings(workspace: WorkspaceStore, patch: { autoCapture: boolean }): EvalSettings {
  const next: EvalSettings = { version: 1, autoCapture: patch.autoCapture };
  workspace.writeText(EVAL_SETTINGS_PATH, JSON.stringify(next, null, 2));
  return next;
}

/**
 * Loads the persisted `evals/suite.json` if valid, plus whether `practice.md` has changed.
 * If `evals/suite.json` exists but is corrupt, backs it up to `evals/suite.json.bak` (M3).
 */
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
  const raw = workspace.readText(EVAL_SUITE_PATH);
  try {
    const parsed = EvalSuite.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      workspace.writeText(EVAL_SUITE_BACKUP_PATH, raw);
      return { suite: null, practiceOutdated: false };
    }
    return {
      suite: parsed.data,
      practiceOutdated: parsed.data.practiceHash !== currentPracticeHash,
    };
  } catch {
    try {
      workspace.writeText(EVAL_SUITE_BACKUP_PATH, raw);
    } catch {
      /* ignore backup write failure */
    }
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

/** One resolved model in a benchmark. Two targets can share a provider and differ only in `modelId`. */
export interface EvalTarget {
  driver: ProviderDriver;
  /** Connection that the user selected. Default: the driver id. */
  providerId?: string;
  modelId?: string;
}

interface ResolvedEvalTarget {
  driver: ProviderDriver;
  providerId: string;
  modelId?: string;
  targetKey: string;
}

function resolveEvalTargets(drivers: readonly ProviderDriver[], targets: readonly EvalTarget[]): ResolvedEvalTarget[] {
  const byKey = new Map<string, ResolvedEvalTarget>();
  for (const t of [...drivers.map((driver): EvalTarget => ({ driver })), ...targets]) {
    const providerId = t.providerId ?? t.driver.id;
    // A provider id is `<vendor>/<model>`, so it also names the model.
    const slash = providerId.indexOf('/');
    const modelId = t.modelId ?? (slash > 0 ? providerId.slice(slash + 1) : undefined);
    const targetKey = evalTargetKey({ providerId, ...(modelId ? { modelId } : {}) });
    // Deduplicate by target, not by provider (M4)
    if (!byKey.has(targetKey)) {
      byKey.set(targetKey, { driver: t.driver, providerId, ...(modelId ? { modelId } : {}), targetKey });
    }
  }
  return [...byKey.values()];
}

/** Mean score with failed cases as 0 (H5), or `null` when nothing was attempted. */
function meanScoreOf(rows: EvalCaseRunResult[]): number | null {
  const attempted = rows.filter(r => r.status === 'failed' || (r.status === 'completed' && r.score !== null));
  if (attempted.length === 0) return null;
  const sum = attempted.reduce((s, r) => s + (r.status === 'completed' ? (r.score ?? 0) : 0), 0);
  return Math.round((sum / attempted.length) * 10_000) / 10_000;
}

/**
 * Summarizes per-model benchmark performance.
 * Failed cases count as 0 in the score denominator so flaky providers cannot
 * appear as "100% Top Score" (H5). Privacy-skipped and cancelled cases are
 * excluded from the denominator and reported transparently.
 */
export function summarizeEvalResults(
  drivers: ProviderDriver[],
  results: EvalCaseRunResult[],
  targets: EvalTarget[] = [],
): EvalProviderSummary[] {
  return resolveEvalTargets(drivers, targets).map(({ driver, providerId, modelId, targetKey }) => {
    const rows = results.filter(r => (r.targetKey ?? r.providerId) === targetKey);
    const completed = rows.filter(r => r.status === 'completed' && r.score !== null);
    const skippedPrivacy = rows.filter(r => r.status === 'skipped_privacy');
    const failed = rows.filter(r => r.status === 'failed');

    const medianMs = median(completed.map(r => r.durationMs));
    const costs = completed.map(r => r.costUsd).filter((c): c is number => c !== null);
    const totalCostUsd = costs.length > 0 ? costs.reduce((s, c) => s + c, 0) : null;

    const byTaskBuckets = new Map<string, { scores: number[]; completed: number }>();
    for (const r of rows) {
      if (r.status !== 'completed' && r.status !== 'failed') continue;
      const bucket = byTaskBuckets.get(r.task) ?? { scores: [], completed: 0 };
      bucket.scores.push(r.status === 'completed' ? (r.score ?? 0) : 0);
      if (r.status === 'completed') bucket.completed += 1;
      byTaskBuckets.set(r.task, bucket);
    }
    const byTask: EvalProviderSummary['byTask'] = {};
    for (const [task, bucket] of byTaskBuckets.entries()) {
      byTask[task] = {
        meanScore:
          Math.round((bucket.scores.reduce((s, n) => s + n, 0) / bucket.scores.length) * 10_000) / 10_000,
        completed: bucket.completed,
      };
    }

    return {
      providerId,
      ...(modelId ? { modelId } : {}),
      targetKey,
      locality: driver.capabilities.locality,
      overallScore: meanScoreOf(rows),
      usageScore: meanScoreOf(rows.filter(r => isUsageEvalSource(r.source))),
      disengagementScore: meanScoreOf(rows.filter(r => r.source === 'disengagement')),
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
  drivers?: ProviderDriver[];
  /** Specific models to compare, in addition to `drivers`. */
  targets?: EvalTarget[];
  workspace: WorkspaceStore;
  db: StateDb;
  /** Optional Disengagement Ledger for live origin provenance checks on saved usage cases before dispatch. */
  kernel?: UsageKernelSource | null;
  /** Pass a function when the vault policy can change during the run. It is read before each dispatch. */
  workspaceLocality?: MatterLocality | (() => MatterLocality);
  caseIds?: string[];
  perCaseTimeoutMs?: number;
  /** Whether to persist `evals/last-run.json`. Set false for `--fake` dry runs (M8). Default: true. */
  persistReport?: boolean;
  /** Whether to write results to SQLite `eval_results` (which influences ProviderRouter). Default: false (H6). */
  recordToScoreboard?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: {
    runId: string;
    completedSteps: number;
    totalSteps: number;
    latest: EvalCaseRunResult;
  }) => void;
}

/**
 * Resolves live locality for an EvalCase right before dispatch so a stale `suite.json`
 * can NEVER leak a newly-restricted counterparty dossier or Practice doc to a cloud model (C1).
 */
export function resolveLiveCaseLocality(
  evalCase: EvalCase,
  workspace: WorkspaceStore,
  db: StateDb,
  wsLocality: MatterLocality,
  kernel?: UsageKernelSource | null,
): MatterLocality {
  // A usage case without a source matter cannot follow a later policy change -> fail closed.
  const fromUsage = isUsageEvalSource(evalCase.source) || evalCase.originId !== undefined;
  if (fromUsage && !evalCase.sourceMatterIds?.length) return 'local_only';
  let loc = stricterLocality(evalCase.locality, wsLocality);
  if (evalCase.source === 'counterparty') {
    if (evalCase.sourcePath) {
      loc = stricterLocality(loc, resolveCounterpartyLocality(workspace, db, evalCase.sourcePath, wsLocality));
    } else {
      // Unknown counterparty source path -> fail closed (C1)
      return 'local_only';
    }
  }
  if (evalCase.source === 'practice' || evalCase.source === 'model_generated') {
    loc = stricterLocality(loc, resolvePracticeLocality(workspace, wsLocality));
  }
  // C3: Re-resolve live locality of EVERY matter that contributed to a custom/learned eval case!
  // If any source matter was later upgraded to local_only (or removed/unreadable), fail closed.
  if (evalCase.sourceMatterIds && evalCase.sourceMatterIds.length > 0) {
    for (const mid of evalCase.sourceMatterIds) {
      const live = resolveMatterPolicyLive(db, workspace, mid, wsLocality);
      loc = stricterLocality(loc, live.locality);
    }
  } else if (evalCase.source === 'custom' && evalCase.id.startsWith('learned-')) {
    // Legacy learned case without sourceMatterIds -> fail closed to local_only (C3)
    return 'local_only';
  }
  for (const path of evalCase.sourcePaths ?? []) {
    loc = stricterLocality(loc, resolveSourcePathLocality(workspace, db, path, wsLocality));
  }
  if (evalCase.originId) {
    try {
      const liveOrigin = resolveUsageOriginLiveSources(db, workspace, evalCase.originId, wsLocality, kernel);
      if (liveOrigin) {
        loc = stricterLocality(loc, liveOrigin.floor);
        for (const mid of liveOrigin.matterIds) {
          loc = stricterLocality(loc, resolveMatterPolicyLive(db, workspace, mid, wsLocality).locality);
        }
        for (const path of liveOrigin.paths) {
          loc = stricterLocality(loc, resolveSourcePathLocality(workspace, db, path, wsLocality));
        }
      }
    } catch {
      return 'local_only';
    }
  }
  return loc;
}

/**
 * Runs an EvalSuite across one or more configured providers, strictly re-resolving
 * live locality rules before every dispatch, scoring every response deterministically,
 * counting failures honestly as 0, and optionally persisting `evals/last-run.json`.
 */
export async function runEvalSuite(opts: RunEvalSuiteOptions): Promise<EvalRunReport> {
  const runId = opts.runId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const liveWorkspaceLocality = (): MatterLocality =>
    typeof opts.workspaceLocality === 'function' ? opts.workspaceLocality() : (opts.workspaceLocality ?? 'standard');
  const selectedIds = opts.caseIds && opts.caseIds.length > 0 ? new Set(opts.caseIds) : null;
  const activeCases = opts.suite.cases.filter(c => c.enabled && (!selectedIds || selectedIds.has(c.id)));

  const targets = resolveEvalTargets(opts.drivers ?? [], opts.targets ?? []);
  const totalSteps = activeCases.length * targets.length;
  const perCaseTimeoutMs = opts.perCaseTimeoutMs ?? 60_000;

  const buildSystemPrompt = (driver: ProviderDriver): string => {
    // Only include Your Practice if this provider is permitted by its live locality (C1). Read both on each
    // call: the lawyer can mark Your Practice as Local Only while a benchmark runs.
    const practiceLocality = resolvePracticeLocality(opts.workspace, liveWorkspaceLocality());
    const practiceText =
      isProviderAllowedByLocality(driver, practiceLocality) && opts.workspace.exists('practice/practice.md')
        ? opts.workspace.readText('practice/practice.md')
        : '';
    const allowPractice = practiceText.trim() !== '';
    return [
      'You are Counsel OS, a rigorous legal AI assistant helping a lawyer evaluate, redline, research, and draft contracts.',
      'Follow the lawyer\'s Your Practice standards strictly whenever provided. Cite exact section numbers, give clear risk ratings, and never fabricate legal citations or facts not in the provided text.',
      ...(allowPractice ? ['', '## Your Practice', practiceText.trim()] : []),
    ].join('\n');
  };

  const results: EvalCaseRunResult[] = [];
  let completedSteps = 0;

  const runSingleCase = async (target: ResolvedEvalTarget, evalCase: EvalCase): Promise<EvalCaseRunResult> => {
    const { driver } = target;
    const effectiveLocality = resolveLiveCaseLocality(
      evalCase,
      opts.workspace,
      opts.db,
      liveWorkspaceLocality(),
      opts.kernel,
    );
    const practiceLocality = resolvePracticeLocality(opts.workspace, liveWorkspaceLocality());
    const targetFields = {
      providerId: target.providerId,
      ...(target.modelId ? { modelId: target.modelId } : {}),
      targetKey: target.targetKey,
    };

    // Refresh late-starting Ollama or dynamically attested custom loopback drivers before refusing (M2).
    let activeDriver = driver;
    if (
      (!isProviderAllowedByLocality(activeDriver, effectiveLocality) ||
        !isProviderAllowedByLocality(activeDriver, practiceLocality)) &&
      activeDriver instanceof DirectDriver &&
      (activeDriver.vendor === 'ollama' || Boolean(activeDriver.checkLoopbackAttestation))
    ) {
      activeDriver = await refreshOllamaDriverLocality(activeDriver);
    }

    // M2: Even when the eval case itself is 'standard', if Practice is restricted ('local_only'
    // or 'enterprise_only') and the driver is cached as 'local', verify live locality before
    // buildSystemPrompt could include protected Practice text. Downgrade to 'cloud' if re-aliased or revoked.
    if (
      effectiveLocality === 'standard' &&
      practiceLocality !== 'standard' &&
      activeDriver instanceof DirectDriver &&
      activeDriver.capabilities.locality === 'local'
    ) {
      try {
        await verifyDriverLocality(activeDriver, practiceLocality);
      } catch (err) {
        if (err instanceof PrivacyViolationError) {
          activeDriver = activeDriver.withVerifiedLocality('cloud');
        } else {
          throw err;
        }
      }
    }

    // STRICT PRIVACY GATE: never send a local_only or enterprise_only case to a disallowed provider (C1, M2).
    if (!isProviderAllowedByLocality(activeDriver, effectiveLocality)) {
      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        ...targetFields,
        status: 'skipped_privacy',
        score: null,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: null,
        responseText: '',
        checks: [],
        error: `Skipped: case requires "${effectiveLocality}" locality; "${activeDriver.id}" is ${activeDriver.capabilities.locality}.`,
      };
    }

    try {
      await verifyDriverLocality(activeDriver, effectiveLocality);
    } catch (err) {
      if (err instanceof PrivacyViolationError) {
        return {
          caseId: evalCase.id,
          caseTitle: evalCase.title,
          task: evalCase.task,
          source: evalCase.source,
          locality: effectiveLocality,
          ...targetFields,
          status: 'skipped_privacy',
          score: null,
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: null,
          responseText: '',
          checks: [],
          error: `Skipped: ${err.message}`,
        };
      }
      throw err;
    }

    if (opts.signal?.aborted) {
      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        ...targetFields,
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
    let sawDone = false;
    let iterator: AsyncIterator<RunEvent> | null = null;

    try {
      const stream = runVerifiedDriverTurn(activeDriver, effectiveLocality, {
        system: buildSystemPrompt(activeDriver),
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
          sawDone = true;
          inputTokens = ev.usage.inputTokens;
          outputTokens = ev.usage.outputTokens;
          costUsd = ev.usage.costUsd ?? null;
          break;
        } else if (ev.type === 'error') {
          throw new Error(ev.message);
        }
      }

      // Stream ending abruptly without `done` and without text is a failure, not completion (L2)
      if (!sawDone && !responseText.trim()) {
        throw new Error('Model stream ended unexpectedly without a completion event.');
      }

      const durationMs = Math.max(1, Date.now() - t0);
      const { score, checks } = evaluateResponse(evalCase, responseText);

      // Only feed live ProviderRouter scoreboard when explicitly opted in (H6)
      if (opts.recordToScoreboard === true) {
        opts.db.recordEvalResult({
          fixtureId: evalCase.id,
          task: evalCase.task,
          providerId: driver.id,
          score,
          costUsd,
          durationMs,
        });
      }

      return {
        caseId: evalCase.id,
        caseTitle: evalCase.title,
        task: evalCase.task,
        source: evalCase.source,
        locality: effectiveLocality,
        ...targetFields,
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
        ...targetFields,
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

  for (const evalCase of activeCases) {
    if (opts.signal?.aborted) break;
    const chunks: ResolvedEvalTarget[][] = [];
    for (let i = 0; i < targets.length; i += 2) {
      chunks.push(targets.slice(i, i + 2));
    }
    for (const chunk of chunks) {
      if (opts.signal?.aborted) break;
      const settled = await Promise.all(chunk.map(target => runSingleCase(target, evalCase)));
      for (const res of settled) {
        results.push(res);
        completedSteps += 1;
        opts.onProgress?.({ runId, completedSteps, totalSteps, latest: res });
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const status: EvalRunReport['status'] = opts.signal?.aborted ? 'cancelled' : 'completed';
  const summaries = summarizeEvalResults([], results, targets);
  const report: EvalRunReport = {
    runId,
    startedAt,
    finishedAt,
    status,
    suiteGeneratedAt: opts.suite.generatedAt,
    providerIds: [...new Set(targets.map(t => t.providerId))],
    totalSteps,
    completedSteps,
    summaries,
    results,
  };

  if (opts.persistReport !== false) {
    try {
      opts.workspace.writeText(EVAL_LAST_RUN_PATH, JSON.stringify(report, null, 2));
    } catch {
      /* non-fatal if workspace is read-only */
    }
  }

  return report;
}
