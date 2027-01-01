import { basename, extname } from 'node:path';
import {
  analyzeRedlineRestraint,
  applyRedlines,
  checkDocx,
  checkText,
  modelOf,
  openDocx,
  scanDocxBrackets,
  scanTextBrackets,
  type CheckReport,
  type MatchSpec,
  type RedlineItem,
  type RestraintReport,
} from '@counsel-os/documents';
import {
  analyzeMatterRounds,
  evaluateClientIntake,
  type ClientIntakeReport,
  type MatterRoundsReport,
} from '@counsel-os/engine';
import type { UpsertClockInput, UpsertFactInput } from '@counsel-os/kernel';
import type { WorkspaceStore } from '@counsel-os/storage';
import type { LawPack } from '../lawpack';
import {
  addDaysIso,
  addYearsIso,
  computeNoticeDeadlineIso,
  extractLabeledDates,
  extractNoticeWindow,
  factFileLabel,
  formatUnconfirmedClockNotice,
  normIdsByCitation,
  safeSlug,
  textDerivedClockMeta,
} from './shared';

const DEAL_DOC_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);

interface DealTelemetryPayload {
  primaryPath: string;
  intake: Pick<
    ClientIntakeReport,
    | 'agreementType'
    | 'verdict'
    | 'disposition'
    | 'selfServiceAllowed'
    | 'checksEvaluated'
    | 'redTriggers'
    | 'yellowTriggers'
    | 'openBracketsCount'
    | 'practiceRulesApplied'
    | 'practiceRulesCount'
    | 'assessmentLimitations'
  >;
  rounds: {
    roundCount: number;
    recommendedBasePath: string | null;
    latestOurRedlinePath: string | null;
    totalOpenBrackets: number;
    editedInWordPaths: string[];
    convergence: MatterRoundsReport['convergence'];
  } | null;
  restraint: Pick<
    RestraintReport,
    'path' | 'posture' | 'totalParagraphs' | 'touchedParagraphs' | 'editRatio' | 'heavyRewrites' | 'commentsCount' | 'summary'
  > | null;
  qa: {
    path: string;
    error: number;
    warning: number;
    info: number;
    total: number;
    findings: CheckReport['findings'];
  } | null;
  qaSkippedReason?: string;
  openBracketsTotal: number;
  openBracketSamples: string[];
}

function listDealSourceFiles(workspace: WorkspaceStore, matterId: string): string[] {
  const matterDir = `matters/${matterId}`;
  if (!workspace.exists(matterDir)) return [];
  return workspace
    .walkFiles(matterDir)
    .filter(e => {
      if (e.kind !== 'file') return false;
      const lower = e.path.toLowerCase();
      if (lower.endsWith('/matter.md')) return false;
      if (lower.includes('/processes/') || lower.includes('/kernel/') || lower.includes('/.counsel/')) return false;
      return DEAL_DOC_EXTS.has(extname(lower));
    })
    .map(e => e.path)
    .sort((a, b) => a.localeCompare(b));
}

function pickPrimaryDealPath(
  files: readonly string[],
  rounds: MatterRoundsReport | null,
  inputs?: Record<string, unknown>,
): string | null {
  const requested = typeof inputs?.['targetPath'] === 'string' ? inputs['targetPath'].trim() : '';
  if (requested && files.includes(requested)) return requested;
  if (rounds?.recommendedBasePath && files.includes(rounds.recommendedBasePath)) {
    return rounds.recommendedBasePath;
  }
  const docx = files.find(f => f.toLowerCase().endsWith('.docx'));
  if (docx) return docx;
  return files[0] ?? null;
}

function extractConfidentialityYears(text: string): number | null {
  const m =
    /(?:confidential(?:ity| information)?[^\n.]{0,90}?\bsurvive[^\n.]{0,40}?\b(\d{1,2})\s+years?|survive[^\n.]{0,60}?\b(\d{1,2})\s+years?[^\n.]{0,60}?confidential)/i.exec(
      text,
    );
  const raw = m?.[1] ?? m?.[2];
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 25) return n;
  }
  if (/confidential[^\n.]{0,90}\bthree\s*(?:\(3\)\s*)?years?\b/i.test(text)) return 3;
  if (/confidential[^\n.]{0,90}\bfive\s*(?:\(5\)\s*)?years?\b/i.test(text)) return 5;
  return null;
}

function extractNetPaymentDays(text: string): number | null {
  const m = /\bnet\s*(\d{1,3})\b/i.exec(text) ?? /\bwithin\s+(\d{1,3})\s+days?\s+(?:of|after|from)\s+(?:receipt\s+of\s+)?invoice\b/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 180 ? n : null;
}

interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

function sentenceSpansInParagraph(paraText: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  const boundaryRe = /(?<=[.!?])\s+(?=[A-Z0-9(\["'])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = boundaryRe.exec(paraText)) !== null) {
    const segEnd = m.index;
    const raw = paraText.slice(last, segEnd);
    if (raw.trim().length > 0) {
      spans.push({ text: raw, start: last, end: segEnd });
    }
    last = m.index + m[0].length;
  }
  const tail = paraText.slice(last);
  if (tail.trim().length > 0) {
    spans.push({ text: tail, start: last, end: paraText.length });
  }
  return spans;
}

function buildMatchSpec(location: string, paraText: string, absStart: number, absEnd: number): MatchSpec {
  const before = paraText.slice(Math.max(0, absStart - 28), absStart);
  const after = paraText.slice(absEnd, Math.min(paraText.length, absEnd + 28));
  return {
    location,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

/**
 * Universal clause-level negation guard: if a sentence contains any negation, prohibition,
 * disclaimer, or absence keyword, deterministic auto-redlines MUST NOT mutate its text.
 */
const REDLINE_ANY_NEGATION_RE =
  /\b(?:not|no|none|neither|nor|nothing|never|without|cannot|can't|won't|don't|doesn't|prohibit(?:s|ed|ing)?|forbid(?:s|den|ding)?|bar(?:s|red|ring)?|disclaim(?:s|ed|ing)?|waiv(?:e|es|ed|ing)|excluding)\b/i;

/** Strict known affirmative liability patterns scoped by obligated side. */
const REDLINE_VENDOR_LIABILITY_RE =
  /\b(?:vendor|supplier|provider|contractor|licensor)\s+(?:assumes?|accepts?|shall\s+have|will\s+have|has|bears?|is\s+subject\s+to)\s+(?:unlimited|uncapped)\s+liability\b/i;

const REDLINE_CUSTOMER_LIABILITY_RE =
  /\b(?:customer|client|licensee|buyer|subscriber)\s+(?:assumes?|accepts?|shall\s+have|will\s+have|has|bears?|is\s+subject\s+to)\s+(?:unlimited|uncapped)\s+liability\b/i;

const REDLINE_LIABILITY_CARVEOUT_RE =
  /\b(?:caps?\s+do\s+not\s+apply|does\s+not\s+apply|excluded\s+from\s+(?:the\s+)?(?:liability\s+)?cap|except|carve-?out|indemnif|gross\s+negligence|willful\s+misconduct|fraud|breach\s+of\s+confidentiality|data\s+breach|ip\s+infringement|supercap)\b/i;

/** Strictly binds long-notice auto-redlines to auto-renewal / non-renewal opt-out sentences only. */
const REDLINE_OPT_OUT_RENEWAL_RE =
  /\b(?:auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically|non-?renewal|opt-?out|not\s+to\s+renew)\b/i;

/** Excludes fee/price/rent increases, payment terms, breach cure, premises access, and term changes. */
const REDLINE_NON_OPT_OUT_NOTICE_RE =
  /\b(?:invoice|payment|pay\s+(?:all\s+)?(?:undisputed\s+)?(?:invoices?|fees?)\s+within|cure\s+(?:a\s+|any\s+)?breach|increase\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|change\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|adjust\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|(?:fee|price|rate|rent)\s+(?:increase|change|adjustment)|show\s+the\s+premises|enter\s+the\s+premises|sub-?processor)\b/i;

/** Prohibitive negations on a notice sentence (outside "not to renew" / "not less than") block text mutation. */
const REDLINE_PROHIBITIVE_NOTICE_NEGATION_RE =
  /\b(?:may\s+not|shall\s+not|will\s+not|cannot|can't|without|never|neither|nothing)\b/i;

const REDLINE_VENDOR_GIVES_NOTICE_RE =
  /\b(?:vendor|supplier|provider|contractor|licensor)\s+(?:shall|must|will|may)\s+(?:give|provide|deliver|send)\b/i;

const REDLINE_CUSTOMER_GIVES_NOTICE_RE =
  /\b(?:customer|client|licensee|buyer|subscriber)\s+(?:shall|must|will|may)\s+(?:give|provide|deliver|send)\b/i;

const REDLINE_MUTUAL_NOTICE_RE =
  /\b(?:either\s+party|each\s+party|a\s+party)\s+(?:shall|must|will|may)?\s*(?:give|gives|provide|provides|deliver|delivers|send|sends|notify|notifies)\b/i;

const REDLINE_LONG_NOTICE_FORWARD_RE =
  /\b((?:sixty|ninety|one\s+hundred\s+(?:and\s+)?(?:twenty|fifty|eighty))\s*(?:\(\s*\d{2,3}\s*\)\s*)?[\s-]+(?:calendar[\s-]+|business[\s-]+)?days?|(?:6\d|7\d|8\d|9\d|1\d\d)\s*(?:\(\s*\d{2,3}\s*\)\s*)?[\s-]+(?:calendar[\s-]+|business[\s-]+)?days?|(?:two|three|four|five|six|nine|twelve|[2-9]|1[0-2])\s*(?:\(\s*\d{1,2}\s*\)\s*)?[\s-]+(?:calendar[\s-]+)?months?)(?=(?:'|’|\s)?\s+(?:prior\s+|advance\s+)?(?:written\s+)?(?:notice|opt-?out|non-?renewal|in\s+advance|before\s+(?:the\s+)?(?:expiration|expiry|renewal)|prior\s+to\s+(?:the\s+)?(?:expiration|expiry|renewal)))/gi;

const REDLINE_LONG_NOTICE_REVERSE_RE =
  /(?:non-?renewal\s+notice|opt-?out\s+notice|notice\s+of\s+non-?renewal)\s+(?:of\s+|at\s+least\s+)?((?:sixty|ninety|one\s+hundred\s+(?:and\s+)?(?:twenty|fifty|eighty))\s*(?:\(\s*\d{2,3}\s*\)\s*)?[\s-]+(?:calendar[\s-]+|business[\s-]+)?days?|(?:6\d|7\d|8\d|9\d|1\d\d)\s*(?:\(\s*\d{2,3}\s*\)\s*)?[\s-]+(?:calendar[\s-]+|business[\s-]+)?days?|(?:two|three|four|five|six|nine|twelve|[2-9]|1[0-2])\s*(?:\(\s*\d{1,2}\s*\)\s*)?[\s-]+(?:calendar[\s-]+)?months?)/gi;

/** Strict known affirmative residual-knowledge grants scoped by retaining party. */
const REDLINE_VENDOR_RETAINS_RESIDUAL_RE =
  /\b(?:counterparty|vendor|supplier|provider|recipient|receiving\s+party)\s+(?:retains?|shall\s+retain|may\s+retain)\s+(?:residual\s+knowledge|unaided\s+memory)\b/i;

const REDLINE_CUSTOMER_RETAINS_RESIDUAL_RE =
  /\b(?:customer|client|licensee|buyer|subscriber)\s+(?:retains?|shall\s+retain|may\s+retain)\s+(?:residual\s+knowledge|unaided\s+memory)\b/i;

type RepresentedSide = 'vendor' | 'customer';

function parseRepresentedSide(inputs?: Record<string, unknown>): RepresentedSide | null {
  const raw = typeof inputs?.['representedSide'] === 'string' ? inputs['representedSide'].trim().toLowerCase() : '';
  if (raw === 'vendor' || raw === 'customer') return raw;
  return null;
}

export function buildDeterministicRedlineOps(
  pkg: ReturnType<typeof openDocx>,
  actorName: string,
  inputs?: Record<string, unknown>,
): RedlineItem[] {
  // 1. Honor explicit caller-provided redline ops verbatim if supplied.
  const rawOps = inputs?.['redlineOps'];
  if (Array.isArray(rawOps) && rawOps.length > 0) {
    const validated: RedlineItem[] = [];
    for (const item of rawOps) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>)['current'] === 'string' &&
        typeof (item as Record<string, unknown>)['proposed'] === 'string'
      ) {
        const rec = item as Record<string, unknown>;
        validated.push({
          current: String(rec['current']),
          proposed: String(rec['proposed']),
          comment: typeof rec['comment'] === 'string' ? rec['comment'] : undefined,
          author: typeof rec['author'] === 'string' ? rec['author'] : actorName,
          ...(rec['match'] && typeof rec['match'] === 'object' ? { match: rec['match'] as MatchSpec } : {}),
        });
      }
    }
    if (validated.length > 0) return validated;
  }

  // 2. Auto-generated redlines: STRICTLY comment-only (`current === proposed`, 0 text edits)
  // unless `inputs.representedSide` ('vendor' | 'customer') is explicitly known AND the clause
  // unambiguously exposes the represented side. This prevents removing protections that favor
  // the user's side (e.g. capping Vendor liability or shortening Vendor non-renewal notice when
  // representing Customer).
  const representedSide = parseRepresentedSide(inputs);
  const model = modelOf(pkg);
  const ops: RedlineItem[] = [];
  const seenKeys = new Set<string>();

  const addOp = (
    location: string,
    paraText: string,
    absStart: number,
    absEnd: number,
    current: string,
    proposed: string,
    comment: string,
  ) => {
    if (!current) return;
    if (current === proposed && !comment) return;
    const key = `${location}:${absStart}:${absEnd}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    ops.push({
      current,
      proposed,
      comment,
      author: actorName,
      match: buildMatchSpec(location, paraText, absStart, absEnd),
    });
  };

  for (const para of model.paragraphs) {
    const paraText = para.runs
      .filter(r => r.change?.kind !== 'del')
      .map(r => r.text)
      .join('');
    if (!paraText.trim()) continue;

    for (const span of sentenceSpansInParagraph(paraText)) {
      const sentence = span.text;

      // 2a. Unlimited / uncapped liability — NEVER edit negated protective clauses;
      // comment-only unless representedSide is known and matches the exposed party.
      const uncapRe = /\b(?:unlimited\s+liability|uncapped\s+liability)\b/gi;
      let uncapMatch: RegExpExecArray | null;
      while ((uncapMatch = uncapRe.exec(sentence)) !== null) {
        const absStart = span.start + uncapMatch.index;
        const absEnd = absStart + uncapMatch[0].length;
        if (REDLINE_LIABILITY_CARVEOUT_RE.test(sentence)) {
          addOp(
            para.location,
            paraText,
            absStart,
            absEnd,
            uncapMatch[0],
            uncapMatch[0],
            'DEAL-COM-01: Review uncapped/unlimited liability carve-out — manual counsel redline required.',
          );
          continue;
        }
        // Any negation in the clause (not/no/neither/nothing/never/without/etc.) = protective clause; NEVER edit
        if (REDLINE_ANY_NEGATION_RE.test(sentence)) continue;

        const safeToCap =
          (representedSide === 'vendor' &&
            REDLINE_VENDOR_LIABILITY_RE.test(sentence) &&
            !REDLINE_CUSTOMER_LIABILITY_RE.test(sentence)) ||
          (representedSide === 'customer' &&
            REDLINE_CUSTOMER_LIABILITY_RE.test(sentence) &&
            !REDLINE_VENDOR_LIABILITY_RE.test(sentence));

        if (safeToCap) {
          addOp(
            para.location,
            paraText,
            absStart,
            absEnd,
            uncapMatch[0],
            'liability capped at twelve (12) months of fees paid or payable',
            `DEAL-COM-01 (${representedSide} side): Replace uncapped general liability with standard 12-month fee cap.`,
          );
        } else {
          addOp(
            para.location,
            paraText,
            absStart,
            absEnd,
            uncapMatch[0],
            uncapMatch[0],
            representedSide
              ? `DEAL-COM-01: Uncapped liability clause does not clearly bind ${representedSide} alone — review before editing.`
              : 'DEAL-COM-01: Uncapped/unlimited liability flagged (represented side unknown) — review and redline manually.',
          );
        }
      }

      // 2b. Auto-renewal long opt-out window — strictly bound to non-renewal/opt-out sentences with no
      // fee/payment/cure/prohibitive negation; comment-only unless representedSide is known and gives notice.
      if (
        REDLINE_OPT_OUT_RENEWAL_RE.test(sentence) &&
        !REDLINE_NON_OPT_OUT_NOTICE_RE.test(sentence) &&
        !REDLINE_PROHIBITIVE_NOTICE_NEGATION_RE.test(sentence)
      ) {
        const vendorGives = REDLINE_VENDOR_GIVES_NOTICE_RE.test(sentence);
        const customerGives = REDLINE_CUSTOMER_GIVES_NOTICE_RE.test(sentence);
        const mutualGives = REDLINE_MUTUAL_NOTICE_RE.test(sentence);
        // Only auto-shorten unilateral notice obligations of the represented side; mutual clauses
        // ("Either party shall give...") stay comment-only so we never shorten notice received from counterparty.
        const safeToShorten =
          !mutualGives &&
          ((representedSide === 'vendor' && vendorGives && !customerGives) ||
            (representedSide === 'customer' && customerGives && !vendorGives));

        const collectMatches = (re: RegExp) => {
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(sentence)) !== null) {
            const target = m[1];
            if (!target) continue;
            const relIdx = m.index + m[0].indexOf(target);
            const absStart = span.start + relIdx;
            const absEnd = absStart + target.length;
            if (safeToShorten) {
              addOp(
                para.location,
                paraText,
                absStart,
                absEnd,
                target,
                'thirty (30) days',
                `DEAL-COM-01 (${representedSide} side): Shorten auto-renewal opt-out notice window to standard 30 days.`,
              );
            } else {
              addOp(
                para.location,
                paraText,
                absStart,
                absEnd,
                target,
                target,
                representedSide
                  ? `DEAL-COM-01: Long auto-renewal notice window (${target}) protects or involves counterparty notice duty — review before editing.`
                  : `DEAL-COM-01: Long auto-renewal notice window (${target}) flagged (represented side unknown) — confirm represented side before shortening.`,
              );
            }
          }
        };
        collectMatches(REDLINE_LONG_NOTICE_FORWARD_RE);
        collectMatches(REDLINE_LONG_NOTICE_REVERSE_RE);
      }

      // 2c. Residual knowledge / unaided memory — NEVER edit negated protective clauses;
      // comment-only unless representedSide is known and the counterparty retains residual knowledge.
      const residualMatch = /\b(?:residual\s+knowledge|unaided\s+memory)\b/i.exec(sentence);
      if (residualMatch && !REDLINE_ANY_NEGATION_RE.test(sentence)) {
        const absStart = span.start + residualMatch.index;
        const absEnd = absStart + residualMatch[0].length;
        const safeToStrikeResidual =
          (representedSide === 'customer' &&
            REDLINE_VENDOR_RETAINS_RESIDUAL_RE.test(sentence) &&
            !REDLINE_CUSTOMER_RETAINS_RESIDUAL_RE.test(sentence)) ||
          (representedSide === 'vendor' &&
            REDLINE_CUSTOMER_RETAINS_RESIDUAL_RE.test(sentence) &&
            !REDLINE_VENDOR_RETAINS_RESIDUAL_RE.test(sentence));

        if (safeToStrikeResidual) {
          addOp(
            para.location,
            paraText,
            absStart,
            absEnd,
            residualMatch[0],
            'no residual knowledge or unaided memory license',
            `DEAL-COM-01 (${representedSide} side): Remove counterparty unaided memory / residual knowledge IP carve-out.`,
          );
        } else {
          addOp(
            para.location,
            paraText,
            absStart,
            absEnd,
            residualMatch[0],
            residualMatch[0],
            representedSide
              ? 'DEAL-COM-01: Review residual knowledge / unaided memory reference — confirm whether to strike manually.'
              : 'DEAL-COM-01: Residual knowledge / unaided memory flagged (represented side unknown) — confirm represented side before striking.',
          );
        }
      }
    }
  }

  return ops;
}

/**
 * K4 LawPack 2: `commercial.deal` (`deal.commercial` — Company & Client Vaults).
 *
 * Wraps Counsel OS v2's existing commercial contract capabilities into a single headless
 * compiled process:
 * - Governed Client Intake (`evaluateClientIntake`) applying `practice/practice.md` rules
 * - Multi-Round Intelligence (`analyzeMatterRounds` + `diffRounds` convergence)
 * - Deterministic Bracket & Mechanical QA (`scanDocxBrackets`, `scanTextBrackets`, `checkDocx`, `checkText`)
 * - Redline Restraint QA (`analyzeRedlineRestraint`)
 * - Pure-TS OOXML Tracked-Changes Redlining (`applyRedlines`)
 * - Obligation & Deadline Compilation directly into Kernel Positions & Clocks with L2 Disengagement tracking.
 */
export const COMMERCIAL_DEAL_LAWPACK: LawPack = {
  id: 'commercial.deal',
  version: '1.0.0',
  name: 'Commercial Deal Pipeline LawPack',
  description:
    'End-to-end commercial contract review wrapping governed intake, OOXML tracked-changes redlining, round convergence intelligence, bracket/restraint QA, and Kernel Position & Clock compilation.',
  domain: 'commercial_deals',

  normSources: [
    {
      id: 'ns-commercial-deal-playbook',
      name: 'Commercial Deal Playbook & Execution Standards',
      jurisdiction: 'US-GEN',
      hierarchy: 'playbook',
      staticNorms: [
        {
          id: 'norm:deal:intake-01',
          title: 'Governed Commercial Intake Guardrails',
          jurisdiction: 'US-GEN',
          hierarchy: 'playbook',
          citation: 'DEAL-COM-01',
          summary:
            'Inbound and outbound commercial contracts must pass governed intake triage against baseline guardrails (liability cap, residual knowledge, exclusivity/MFN, regulated data/AI training) and Your Practice escalation rules.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://commercial.deal/DEAL-COM-01',
            label: 'DEAL-COM-01 Governed Intake Standard',
          },
        },
        {
          id: 'norm:deal:brackets-02',
          title: 'Execution-Ready Bracket & Cross-Reference Integrity',
          jurisdiction: 'US-GEN',
          hierarchy: 'policy',
          citation: 'DEAL-COM-02',
          summary:
            'Execution candidates must contain zero unresolved [bracketed] placeholders and zero mechanical cross-reference or missing-exhibit errors.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://commercial.deal/DEAL-COM-02',
            label: 'DEAL-COM-02 Bracket & Mechanical QA Standard',
          },
        },
        {
          id: 'norm:deal:restraint-03',
          title: 'Redline Restraint & Multi-Round Convergence',
          jurisdiction: 'US-GEN',
          hierarchy: 'playbook',
          citation: 'DEAL-COM-03',
          summary:
            'Tracked-changes redlines must stay surgical and commercial (avoiding heavy rewrites and formatting churn), and counterparty returns must converge across negotiation rounds.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://commercial.deal/DEAL-COM-03',
            label: 'DEAL-COM-03 Redline Restraint & Rounds Standard',
          },
        },
        {
          id: 'norm:deal:obligations-04',
          title: 'Accepted Commercial Obligations & Renewal Clock Compilation',
          jurisdiction: 'US-GEN',
          hierarchy: 'contract',
          citation: 'DEAL-COM-04',
          summary:
            'Accepted commercial commitments (liability cap, payment terms, confidentiality survival, renewal opt-out notice, and governing law) must compile into Kernel Positions and Clocks.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://commercial.deal/DEAL-COM-04',
            label: 'DEAL-COM-04 Commercial Obligation Compilation Standard',
          },
        },
      ],
    },
  ],

  clockRules: [
    {
      id: 'clk-deal-renewal-opt-out',
      name: 'Commercial Deal Renewal Opt-Out Deadline',
      description: 'Computes advance non-renewal opt-out notice deadline prior to contract expiration/renewal date.',
      triggerEvent: 'Commercial agreement expiration / auto-renewal date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (f.id.startsWith('fact:deal:')) continue;
          const dates = extractLabeledDates(
            f.content,
            'expiration\\s*date|expires?\\s*on|renewal\\s*date|initial\\s+term\\s+ends?|term\\s+ends?\\s+on|auto(?:matically)?[\\s-]*renews?\\s+on|renews?\\s+automatically\\s+on',
          );
          if (dates.length === 0) continue;
          const notice = extractNoticeWindow(f.content, 30);
          for (const exp of dates) {
            const computed = computeNoticeDeadlineIso(exp, notice);
            if (!computed) continue;
            const { deadline, effectiveDays: noticeDays } = computed;
            const id = `clk:${matterId}:deal-renewal:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Non-renewal notice due (${noticeDays}d before ${exp}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:deal:obligations-04',
              jurisdiction: 'US-GEN',
              computedDeadline: deadline,
              consequenceSeverity: 'auto_renew',
              status: 'open',
              description: `Compiled from ${f.sourceRef.uri} (expires ${exp}, notice window ${noticeDays} days)${notice.reason ? ` — ${notice.reason}` : ' — confirm this date'}.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({
                expirationDate: exp,
                noticeDays,
                noticeWindowMatched: notice.matched,
                noticeWindowConflict: notice.conflict,
                noticeWindowNeedsReview: notice.needsReview,
                ...(notice.isBusinessDays ? { noticeWindowBusinessDays: true } : {}),
                ...(notice.candidates.length > 0 ? { noticeWindowCandidates: notice.candidates } : {}),
                ...(notice.reason ? { noticeWindowReason: notice.reason } : {}),
                sourceFactId: f.id,
              }),
            });
          }
        }
        return clocks;
      },
    },
    {
      id: 'clk-deal-confidentiality-survival',
      name: 'Confidentiality Survival Sunset Deadline',
      description: 'Computes confidentiality survival sunset date from expiration/effective date and survival term.',
      triggerEvent: 'Post-expiration confidentiality survival sunset',
      offsetDays: 0,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'advisory',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (f.id.startsWith('fact:deal:')) continue;
          const survivalYears = extractConfidentialityYears(f.content);
          if (!survivalYears) continue;
          const anchorDates = extractLabeledDates(
            f.content,
            'expiration\\s*date|expires?\\s*on|effective\\s*date',
          );
          const anchor = anchorDates[0];
          if (!anchor) continue;
          const sunset = addYearsIso(anchor, survivalYears);
          if (!sunset) continue;
          const id = `clk:${matterId}:deal-conf-survival:${sunset}`;
          if (seen.has(id)) continue;
          seen.add(id);
          clocks.push({
            id,
            matterId,
            triggerEvent: `Confidentiality survival sunset (${survivalYears} yr after ${anchor})`,
            governingNormId: 'norm:deal:obligations-04',
            jurisdiction: 'US-GEN',
            computedDeadline: sunset,
            consequenceSeverity: 'advisory',
            status: 'open',
            description: `Confidentiality obligation expires ${survivalYears} year(s) after ${anchor} (${f.sourceRef.uri}) — confirm this date.`,
            sourceRef: f.sourceRef,
            metadata: textDerivedClockMeta({ anchorDate: anchor, survivalYears, sourceFactId: f.id }),
          });
        }
        return clocks;
      },
    },
    {
      id: 'clk-deal-payment-window',
      name: 'Commercial Payment / Invoice Due Deadline',
      description: 'Computes initial payment due date from invoice/effective date and Net-N terms or explicit payment due date.',
      triggerEvent: 'Commercial invoice payment due date',
      offsetDays: 0,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (f.id.startsWith('fact:deal:')) continue;
          const explicitDue = extractLabeledDates(
            f.content,
            'payment\\s+due\\s+date|invoice\\s+due\\s+date',
          );
          const invoiceDates = extractLabeledDates(
            f.content,
            'initial\\s+invoice\\s+date|invoice\\s+date',
          );
          const netDays = extractNetPaymentDays(f.content);
          const computedDates = [...explicitDue];
          if (netDays) {
            for (const inv of invoiceDates) {
              const due = addDaysIso(inv, netDays);
              if (due) computedDates.push(due);
            }
          }
          for (const due of computedDates) {
            const id = `clk:${matterId}:deal-payment:${due}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Commercial invoice payment due (${netDays ? `Net ${netDays}` : 'scheduled'}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:deal:obligations-04',
              jurisdiction: 'US-GEN',
              computedDeadline: due,
              consequenceSeverity: 'penalty',
              status: 'open',
              description: `Compiled payment obligation due ${due} from ${f.sourceRef.uri} — confirm this date.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({ dueDate: due, ...(netDays ? { netDays } : {}), sourceFactId: f.id }),
            });
          }
        }
        return clocks;
      },
    },
  ],

  deterministicVerifiers: [
    {
      id: 'verify-deal-governed-intake',
      name: 'Governed Commercial Intake Verifier',
      description: 'Runs v2 governed intake guardrails + Your Practice escalation rules on the primary commercial agreement.',
      severity: 'high',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-deal-redline-docx', 'gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-01']);
        const telemetryFact = facts.find(f => f.id.startsWith('fact:deal:') && f.data?.['telemetry']);
        const telemetry = telemetryFact?.data?.['telemetry'] as DealTelemetryPayload | undefined;
        const factIds = facts.map(f => f.id);

        if (!telemetry) {
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: 'No Commercial Agreement Available for Governed Intake',
            summary: 'Matter contains no readable commercial agreement (.docx, .pdf, .md, .txt) to evaluate under DEAL-COM-01.',
            factIds,
            normIds,
          };
        }

        const { intake } = telemetry;
        if (intake.verdict === 'RED' || intake.verdict === 'UNABLE_TO_ASSESS') {
          const triggerNames = intake.redTriggers.map(t => t.rule);
          const detail =
            triggerNames.length > 0
              ? triggerNames.join('; ')
              : intake.assessmentLimitations.join('; ') || intake.disposition;
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: `Governed Intake ${intake.verdict} — ${intake.disposition}`,
            summary: `${basename(telemetry.primaryPath)} (${intake.agreementType}) triggered ${intake.redTriggers.length} RED guardrail(s): ${detail}.`,
            factIds,
            normIds,
            evidence: {
              primaryPath: telemetry.primaryPath,
              verdict: intake.verdict,
              redTriggers: intake.redTriggers.map(r => r.id),
              yellowTriggers: intake.yellowTriggers.map(y => y.id),
              practiceRulesApplied: intake.practiceRulesApplied,
            },
          };
        }

        if (intake.verdict === 'YELLOW') {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: `Governed Intake YELLOW — ${intake.disposition}`,
            summary: `${basename(telemetry.primaryPath)} (${intake.agreementType}) flagged ${intake.yellowTriggers.length} negotiable guardrail(s): ${intake.yellowTriggers.map(y => y.rule).join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              primaryPath: telemetry.primaryPath,
              verdict: intake.verdict,
              yellowTriggers: intake.yellowTriggers.map(y => y.id),
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: `Governed Intake GREEN (${intake.agreementType})`,
          summary: `${basename(telemetry.primaryPath)} passed all ${intake.checksEvaluated} governed intake checks under DEAL-COM-01${intake.practiceRulesApplied ? ` (including ${intake.practiceRulesCount} Your Practice rule(s))` : ''}.`,
          factIds,
          normIds,
          evidence: {
            primaryPath: telemetry.primaryPath,
            verdict: intake.verdict,
            checksEvaluated: intake.checksEvaluated,
            practiceRulesApplied: intake.practiceRulesApplied,
          },
        };
      },
    },

    {
      id: 'verify-deal-brackets-and-qa',
      name: 'Bracket & Mechanical Document QA Verifier',
      description: 'Verifies zero unresolved drafting [brackets] and zero mechanical cross-reference / exhibit errors.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-deal-redline-docx', 'gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-02']);
        const telemetryFact = facts.find(f => f.id.startsWith('fact:deal:') && f.data?.['telemetry']);
        const telemetry = telemetryFact?.data?.['telemetry'] as DealTelemetryPayload | undefined;
        const factIds = facts.map(f => f.id);

        if (!telemetry) {
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: 'Bracket & QA Check Unavailable',
            summary: 'No commercial agreement was ingested for bracket and mechanical QA (DEAL-COM-02).',
            factIds,
            normIds,
          };
        }

        const qaRun = telemetry.qa !== null;
        const qaErrors = telemetry.qa?.error ?? 0;
        const brackets = telemetry.openBracketsTotal;
        if (brackets > 0 || qaErrors > 0) {
          const issues: string[] = [];
          if (brackets > 0) {
            issues.push(
              `${brackets} unresolved [bracket(s)] (${telemetry.openBracketSamples.slice(0, 4).join(', ')})`,
            );
          }
          if (qaErrors > 0) {
            const errMsgs = (telemetry.qa?.findings ?? [])
              .filter(f => f.severity === 'error')
              .slice(0, 3)
              .map(f => f.message);
            issues.push(`${qaErrors} mechanical QA error(s): ${errMsgs.join('; ')}`);
          }
          if (!qaRun) {
            issues.push(`mechanical QA did not run (${telemetry.qaSkippedReason ?? 'QA unavailable'})`);
          }
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: 'Drafting Brackets or Mechanical QA Errors Detected',
            summary: `${basename(telemetry.primaryPath)} failed DEAL-COM-02: ${issues.join(' | ')}.`,
            factIds,
            normIds,
            evidence: {
              openBracketsTotal: brackets,
              openBracketSamples: telemetry.openBracketSamples,
              qaRun,
              qaErrorCount: qaRun ? qaErrors : null,
              qaWarningCount: qaRun ? telemetry.qa!.warning : null,
              ...(telemetry.qaSkippedReason ? { qaSkippedReason: telemetry.qaSkippedReason } : {}),
            },
          };
        }

        if (!qaRun) {
          const reason = telemetry.qaSkippedReason ?? 'mechanical QA was not executed for this file';
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Mechanical Document QA Not Run',
            summary: `${basename(telemetry.primaryPath)} has 0 unresolved brackets, but mechanical document QA did not run (${reason}) under DEAL-COM-02.`,
            factIds,
            normIds,
            evidence: {
              openBracketsTotal: 0,
              qaRun: false,
              qaErrorCount: null,
              qaWarningCount: null,
              qaSkippedReason: reason,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Zero Open Brackets & Clean Mechanical QA',
          summary: `${basename(telemetry.primaryPath)} has 0 unresolved brackets and 0 mechanical QA errors under DEAL-COM-02.`,
          factIds,
          normIds,
          evidence: {
            openBracketsTotal: 0,
            qaRun: true,
            qaErrorCount: 0,
            qaWarningCount: telemetry.qa!.warning,
          },
        };
      },
    },

    {
      id: 'verify-deal-rounds-and-restraint',
      name: 'Round Convergence & Redline Restraint Verifier',
      description: 'Evaluates multi-round counterparty convergence and tracked-changes redline restraint posture.',
      severity: 'medium',
      blocking: false,
      positionRelation: 'status',
      remediationGeneratorIds: ['gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-03']);
        const telemetryFact = facts.find(f => f.id.startsWith('fact:deal:') && f.data?.['telemetry']);
        const telemetry = telemetryFact?.data?.['telemetry'] as DealTelemetryPayload | undefined;
        const factIds = facts.map(f => f.id);

        if (!telemetry) {
          return {
            passed: true,
            status: 'not_applicable',
            severity: 'info',
            title: 'Round & Restraint Telemetry Not Applicable',
            summary: 'No commercial deal files ingested to evaluate round convergence or redline restraint.',
            factIds,
            normIds,
          };
        }

        const conv = telemetry.rounds?.convergence ?? null;
        const restraint = telemetry.restraint ?? null;

        if (conv?.status === 'diverging' || restraint?.posture === 'heavy') {
          const reasons: string[] = [];
          if (conv?.status === 'diverging') reasons.push(`Round intelligence: ${conv.headline}`);
          if (restraint?.posture === 'heavy') reasons.push(`Redline restraint: ${restraint.summary}`);
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Negotiation Divergence or Heavy Markup Detected',
            summary: `${reasons.join(' · ')} (DEAL-COM-03).`,
            factIds,
            normIds,
            evidence: {
              roundCount: telemetry.rounds?.roundCount ?? 0,
              convergence: conv,
              restraint,
            },
          };
        }

        if (conv?.status === 'mixed' || restraint?.posture === 'moderate') {
          const reasons: string[] = [];
          if (conv?.status === 'mixed') reasons.push(`Round intelligence: ${conv.headline}`);
          if (restraint?.posture === 'moderate') reasons.push(`Redline restraint: ${restraint.summary}`);
          return {
            passed: false,
            status: 'warn',
            severity: 'low',
            title: 'Moderate Markup / Mixed Round Convergence',
            summary: `${reasons.join(' · ')} (DEAL-COM-03).`,
            factIds,
            normIds,
            evidence: {
              roundCount: telemetry.rounds?.roundCount ?? 0,
              convergence: conv,
              restraint,
            },
          };
        }

        const parts: string[] = [];
        if (conv) parts.push(conv.headline);
        else if (telemetry.rounds && telemetry.rounds.roundCount > 0) {
          parts.push(`${telemetry.rounds.roundCount} Word round doc(s) tracked`);
        }
        if (restraint) parts.push(restraint.summary);
        if (parts.length === 0) parts.push('Single clean contract draft with surgical/clean posture');

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Round Convergence & Redline Restraint Clear',
          summary: `${parts.join(' · ')} (DEAL-COM-03).`,
          factIds,
          normIds,
          evidence: {
            roundCount: telemetry.rounds?.roundCount ?? 0,
            convergence: conv,
            restraint,
          },
        };
      },
    },

    {
      id: 'verify-deal-obligations-compiled',
      name: 'Commercial Obligations & Clocks Compilation Verifier',
      description:
        'Compiles accepted commercial obligations (liability cap, payment terms, governing law, renewal/survival clocks) into Kernel Positions and Clocks.',
      severity: 'medium',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-deal-obligation-package'],
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-04']);
        const docFacts = facts.filter(f => !f.id.startsWith('fact:deal:'));
        const corpus = (docFacts.length > 0 ? docFacts : facts).map(f => f.content).join('\n');
        const factIds = facts.map(f => f.id);
        const clockIds = clocks.map(c => c.id);

        const hasGoverningLaw = /\bgoverning\s+law\b/i.test(corpus);
        const hasLiabilityClause = /\b(?:limitation\s+of\s+liability|aggregate\s+liability|liability\s+(?:cap|shall\s+not\s+exceed))\b/i.test(
          corpus,
        );
        const netPaymentDays = extractNetPaymentDays(corpus);
        const confidentialityYears = extractConfidentialityYears(corpus);
        const renewalClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');
        const hasRenewalOrTermClock = renewalClocks.length > 0;
        const missingAutoRenewDocs: string[] = [];
        for (const f of docFacts) {
          const hasAutoRenew = /\b(?:auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically)\b/i.test(f.content);
          if (hasAutoRenew && !renewalClocks.some(c => c.metadata?.['sourceFactId'] === f.id)) {
            missingAutoRenewDocs.push(factFileLabel(f));
          }
        }
        const noticeReviewWarnings = renewalClocks
          .filter(c => c.metadata?.['noticeWindowNeedsReview'] === true)
          .map(c =>
            typeof c.metadata?.['noticeWindowReason'] === 'string'
              ? c.metadata['noticeWindowReason']
              : `Renewal notice window for ${c.triggerEvent} requires manual review`,
          );

        const missing: string[] = [];
        if (!hasGoverningLaw) missing.push('governing law clause');
        if (!hasLiabilityClause) missing.push('liability cap clause');
        if (!hasRenewalOrTermClock) missing.push('expiration / renewal opt-out Clock');
        if (missingAutoRenewDocs.length > 0) {
          missing.push(`parseable auto-renewal Clock for ${missingAutoRenewDocs.join(', ')}`);
        }
        missing.push(...noticeReviewWarnings);

        const clockConfirm = formatUnconfirmedClockNotice(clocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        if (missing.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Incomplete Commercial Obligation Compilation',
            summary: `Missing compilable deal metadata under DEAL-COM-04: ${missing.join(', ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds,
            evidence: {
              hasGoverningLaw,
              hasLiabilityClause,
              netPaymentDays,
              confidentialityYears,
              clockCount: clocks.length,
              missing,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        const compiledSummary = [
          'liability cap',
          'governing law',
          ...(netPaymentDays ? [`Net ${netPaymentDays} payment`] : []),
          ...(confidentialityYears ? [`${confidentialityYears}-yr confidentiality survival`] : []),
          `${clocks.length} Kernel Clock(s)`,
        ].join(', ');

        if (clockConfirm.unconfirmedClocks.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'low',
            title: 'Commercial Obligations & Clocks Compiled — Confirm Dates',
            summary: `Compiled accepted obligations (${compiledSummary}) into Kernel Positions and Clocks under DEAL-COM-04.${clockSuffix}`,
            factIds,
            normIds,
            clockIds,
            evidence: {
              hasGoverningLaw,
              hasLiabilityClause,
              netPaymentDays,
              confidentialityYears,
              clockCount: clocks.length,
              dateConfirmOnly: true,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Commercial Obligations & Clocks Compiled',
          summary: `Compiled accepted obligations (${compiledSummary}) into Kernel Positions and Clocks under DEAL-COM-04.`,
          factIds,
          normIds,
          clockIds,
          evidence: {
            hasGoverningLaw,
            hasLiabilityClause,
            netPaymentDays,
            confidentialityYears,
            clockCount: clocks.length,
          },
        };
      },
    },
  ],

  artifactGenerators: [
    {
      id: 'gen-deal-redline-docx',
      name: 'OOXML Tracked-Changes Redline Generator',
      description: 'Applies surgical pure-TS OOXML tracked changes to a .docx agreement for flagged commercial clauses.',
      artifactKind: 'docx-redline',
      actKind: 'ooxml_tracked_redline',
      generate({ actor, facts, workspace, inputs, now }) {
        const telemetryFact = facts.find(f => f.id.startsWith('fact:deal:') && f.data?.['telemetry']);
        const telemetry = telemetryFact?.data?.['telemetry'] as DealTelemetryPayload | undefined;
        const primaryPath = telemetry?.primaryPath;
        if (!primaryPath || !primaryPath.toLowerCase().endsWith('.docx') || !workspace.exists(primaryPath)) {
          return null;
        }

        const pkg = openDocx(workspace.readBytes(primaryPath));
        const ops = buildDeterministicRedlineOps(pkg, actor.name, inputs);
        if (ops.length === 0) return null;

        const applied = applyRedlines(pkg, ops, {
          track: true,
          defaultAuthor: actor.name,
          now,
        });
        if (applied.applied.length === 0) return null;

        const savedBytes = pkg.save();
        // Verify resulting OOXML package opens cleanly before emitting Act
        openDocx(savedBytes);

        const baseName = basename(primaryPath, extname(primaryPath));
        const commentOnly = applied.stats.regions === 0 && applied.stats.comments > 0;
        return {
          fileName: `${safeSlug(baseName, 40)}-redline.docx`,
          artifactKind: 'docx-redline',
          title: commentOnly
            ? `OOXML Review Comments (${applied.stats.comments} margin comment${applied.stats.comments === 1 ? '' : 's'})`
            : `OOXML Tracked-Changes Redline (${applied.applied.length} surgical edit${applied.applied.length === 1 ? '' : 's'})`,
          summary: commentOnly
            ? `Attached ${applied.stats.comments} margin review comment(s) (0 text edits) to ${basename(primaryPath)}.`
            : `Applied ${applied.applied.length} tracked-change redline(s) with ${applied.stats.comments} margin comment(s) to ${basename(primaryPath)}.`,
          content: savedBytes,
          findingVerifierIds: ['verify-deal-governed-intake', 'verify-deal-brackets-and-qa'],
          preconditions: [
            {
              id: 'pre:deal:counsel_redline_review',
              description: 'Named counsel approval required at L2 gate before sending tracked-changes .docx to counterparty.',
              satisfied: false,
            },
          ],
        };
      },
    },
    {
      id: 'gen-deal-obligation-package',
      name: 'Commercial Deal Summary & Obligation Schedule Generator',
      description: 'Generates a structured deal brief compiling intake findings, round convergence, QA, and Kernel Positions/Clocks.',
      artifactKind: 'memo',
      actKind: 'commercial_deal_obligation_package',
      generate({ runId, matterId, actor, facts, norms, clocks, verifierResults, inputs }) {
        const gaps = verifierResults.filter(
          v =>
            (v.output.status === 'fail' || v.output.status === 'warn') &&
            v.output.evidence?.['dateConfirmOnly'] !== true,
        );
        if (gaps.length === 0 && inputs?.['alwaysEmitPackage'] !== true) return null;

        const telemetryFact = facts.find(f => f.id.startsWith('fact:deal:') && f.data?.['telemetry']);
        const telemetry = telemetryFact?.data?.['telemetry'] as DealTelemetryPayload | undefined;
        const normMap = new Map(norms.map(n => [n.id, n]));

        const lines: string[] = [
          `# Commercial Deal Review & Obligation Schedule — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          ...(telemetry ? [`- **Primary Document:** \`${telemetry.primaryPath}\` (${telemetry.intake.agreementType})`] : []),
          ...(telemetry ? [`- **Governed Intake Verdict:** ${telemetry.intake.verdict} — ${telemetry.intake.disposition}`] : []),
          ...(telemetry?.rounds?.convergence ? [`- **Round Convergence:** ${telemetry.rounds.convergence.headline}`] : []),
          ...(telemetry?.restraint ? [`- **Redline Restraint:** ${telemetry.restraint.summary}`] : []),
          `- **Compiled Clocks:** ${clocks.length}`,
          '',
          '## Verifier Findings & Negotiation Actions',
          '',
        ];

        for (const r of verifierResults) {
          const citations = r.output.normIds.map(id => normMap.get(id)?.citation ?? id).join(', ');
          lines.push(`### ${r.output.title} [${r.output.status.toUpperCase()}]`);
          lines.push(`- **Verifier:** \`${r.verifier.id}\` · **Norm(s):** ${citations || 'none'}`);
          lines.push(`- **Summary:** ${r.output.summary}`);
          lines.push('');
        }

        if (clocks.length > 0) {
          lines.push('## Compiled Commercial Clocks', '');
          for (const c of clocks) {
            lines.push(`- **${c.computedDeadline}** (${c.consequenceSeverity}): ${c.triggerEvent}`);
          }
          lines.push('');
        }

        return {
          fileName: 'commercial-deal-package.md',
          artifactKind: 'memo',
          title: `Commercial Deal & Obligation Package (${gaps.length} open item${gaps.length === 1 ? '' : 's'})`,
          summary: `Deal triage, round intelligence, QA, and obligation compilation memo for ${matterId}.`,
          content: `${lines.join('\n')}\n`,
          findingVerifierIds: (gaps.length > 0 ? gaps : verifierResults).map(v => v.verifier.id),
          preconditions: [
            {
              id: 'pre:deal:actor_approval',
              description: 'Named Actor approval required at L2 gate to finalize commercial posture and log Disengagement metrics.',
              satisfied: false,
            },
          ],
        };
      },
    },
  ],

  processes: [
    {
      id: 'deal.commercial',
      name: 'Commercial Deal Pipeline',
      description:
        'Wraps governed intake, pure-TS OOXML tracked-changes redlining, multi-round convergence intelligence, bracket/restraint QA, and compiles accepted commercial obligations into Kernel Positions & Clocks with Disengagement tracking.',
      taskClass: 'process.deal.commercial',
      supportedVaultKinds: ['company', 'client'],
      normSourceIds: ['ns-commercial-deal-playbook'],
      clockRuleIds: [
        'clk-deal-renewal-opt-out',
        'clk-deal-confidentiality-survival',
        'clk-deal-payment-window',
      ],
      verifierIds: [
        'verify-deal-governed-intake',
        'verify-deal-brackets-and-qa',
        'verify-deal-rounds-and-restraint',
        'verify-deal-obligations-compiled',
      ],
      artifactGeneratorIds: ['gen-deal-redline-docx', 'gen-deal-obligation-package'],
      policy: {
        minimumAutonomyForAutoExecute: 'L3',
        allowAutoExecute: false,
        requireAllVerifiersPassForAutoExecute: true,
        requireNoCriticalOrHighFindingsForAutoExecute: true,
      },
      async ingestFacts({ matterId, workspace, inputs, now }) {
        const files = listDealSourceFiles(workspace, matterId);
        if (files.length === 0) return [];

        const hasDocx = files.some(f => f.toLowerCase().endsWith('.docx'));
        const rounds = hasDocx ? analyzeMatterRounds(workspace, matterId) : null;
        const primaryPath = pickPrimaryDealPath(files, rounds, inputs);
        if (!primaryPath) return [];

        const practiceText = workspace.exists('practice/practice.md')
          ? workspace.readText('practice/practice.md')
          : null;
        const primaryBytes = workspace.readBytes(primaryPath);
        const intake = await evaluateClientIntake({
          path: primaryPath,
          bytes: primaryBytes,
          practiceText,
        });

        let restraint: DealTelemetryPayload['restraint'] = null;
        let qa: DealTelemetryPayload['qa'] = null;
        let qaSkippedReason: string | undefined;
        let openBracketsTotal = intake.openBracketsCount;
        let openBracketSamples: string[] = [];

        const ext = extname(primaryPath).toLowerCase();
        if (ext === '.docx') {
          try {
            const primaryPkg = openDocx(primaryBytes);
            const bracketReport = scanDocxBrackets(primaryPkg, primaryPath);
            openBracketsTotal = bracketReport.count;
            openBracketSamples = bracketReport.items.slice(0, 8).map(i => i.text);
            const qaReport = checkDocx(primaryPkg, primaryPath);
            qa = {
              path: primaryPath,
              error: qaReport.summary.error,
              warning: qaReport.summary.warning,
              info: qaReport.summary.info,
              total: qaReport.summary.total,
              findings: qaReport.findings.slice(0, 12),
            };
            const restraintPath = rounds?.latestOurRedlinePath ?? primaryPath;
            const restraintPkg =
              restraintPath === primaryPath ? primaryPkg : openDocx(workspace.readBytes(restraintPath));
            const rr = analyzeRedlineRestraint(restraintPkg, restraintPath);
            restraint = {
              path: rr.path,
              posture: rr.posture,
              totalParagraphs: rr.totalParagraphs,
              touchedParagraphs: rr.touchedParagraphs,
              editRatio: rr.editRatio,
              heavyRewrites: rr.heavyRewrites,
              commentsCount: rr.commentsCount,
              summary: rr.summary,
            };
          } catch (err) {
            qaSkippedReason = `Mechanical .docx QA failed to run: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else if (ext === '.md' || ext === '.txt') {
          const text = new TextDecoder('utf-8').decode(primaryBytes);
          const bracketReport = scanTextBrackets(text, primaryPath, ext === '.md');
          openBracketsTotal = bracketReport.count;
          openBracketSamples = bracketReport.items.slice(0, 8).map(i => i.text);
          const qaReport = checkText(text, ext === '.md' ? 'markdown' : 'text', primaryPath);
          qa = {
            path: primaryPath,
            error: qaReport.summary.error,
            warning: qaReport.summary.warning,
            info: qaReport.summary.info,
            total: qaReport.summary.total,
            findings: qaReport.findings.slice(0, 12),
          };
        } else {
          qaSkippedReason = `Mechanical document QA is not supported for ${ext || 'unknown'} inputs (supports .docx, .md, .txt)`;
        }

        const telemetry: DealTelemetryPayload = {
          primaryPath,
          intake: {
            agreementType: intake.agreementType,
            verdict: intake.verdict,
            disposition: intake.disposition,
            selfServiceAllowed: intake.selfServiceAllowed,
            checksEvaluated: intake.checksEvaluated,
            redTriggers: intake.redTriggers,
            yellowTriggers: intake.yellowTriggers,
            openBracketsCount: intake.openBracketsCount,
            practiceRulesApplied: intake.practiceRulesApplied,
            practiceRulesCount: intake.practiceRulesCount,
            assessmentLimitations: intake.assessmentLimitations,
          },
          rounds: rounds
            ? {
                roundCount: rounds.roundCount,
                recommendedBasePath: rounds.recommendedBasePath,
                latestOurRedlinePath: rounds.latestOurRedlinePath,
                totalOpenBrackets: rounds.totalOpenBrackets,
                editedInWordPaths: rounds.editedInWordPaths,
                convergence: rounds.convergence,
              }
            : null,
          restraint,
          qa,
          ...(qaSkippedReason ? { qaSkippedReason } : {}),
          openBracketsTotal,
          openBracketSamples,
        };

        const fact: UpsertFactInput = {
          id: `fact:deal:${matterId}:analysis`,
          matterId,
          content:
            `Commercial deal analysis for ${basename(primaryPath)} (${intake.agreementType}): ` +
            `intake=${intake.verdict}, brackets=${openBracketsTotal}, qaErrors=${qa ? qa.error : 'not_run'}` +
            (rounds ? `, rounds=${rounds.roundCount}` : '') +
            (restraint ? `, restraint=${restraint.posture}` : '') +
            '.',
          data: { telemetry },
          sourceRef: {
            kind: 'workspace_file',
            uri: primaryPath,
            label: `Deal Analysis — ${basename(primaryPath)}`,
          },
          epistemicStatus: 'verified_record',
          asOf: now.toISOString(),
        };

        return [fact];
      },
    },
  ],
};
