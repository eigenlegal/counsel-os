import { basename, extname } from 'node:path';
import {
  analyzeRedlineRestraint,
  applyRedlines,
  checkDocx,
  checkText,
  openDocx,
  paragraphViews,
  scanDocxBrackets,
  scanTextBrackets,
  type CheckReport,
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
  extractLabeledIsoDates,
  extractNoticeWindowDays,
  factFileLabel,
  normIdsByCitation,
  safeSlug,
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

function buildDeterministicRedlineOps(
  pkg: ReturnType<typeof openDocx>,
  actorName: string,
  inputs?: Record<string, unknown>,
): RedlineItem[] {
  // 1. Honor explicit caller-provided redline ops if supplied.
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
        });
      }
    }
    if (validated.length > 0) return validated;
  }

  // 2. Otherwise synthesize surgical, high-precision OOXML tracked changes for known commercial red flags.
  const views = paragraphViews(pkg);
  const ops: RedlineItem[] = [];
  const seenTargets = new Set<string>();

  const addOp = (current: string, proposed: string, comment: string) => {
    if (!current || current === proposed || seenTargets.has(current)) return;
    seenTargets.add(current);
    ops.push({ current, proposed, comment, author: actorName });
  };

  for (const v of views) {
    const text = v.revised;
    if (!text) continue;

    const uncapMatch = /\b(?:unlimited\s+liability|uncapped\s+liability)\b/i.exec(text);
    if (uncapMatch) {
      addOp(
        uncapMatch[0],
        'liability capped at twelve (12) months of fees paid or payable',
        'DEAL-COM-01: Replace uncapped general liability with standard 12-month fee cap.',
      );
    }

    const longAutoMatch = /\b(?:ninety\s*\(90\)\s*days|90\s+days|sixty\s*\(60\)\s*days|60\s+days)\b/i.exec(text);
    if (longAutoMatch && /\b(?:auto(?:matically)?[\s-]*renew|non-renewal|opt-out)\b/i.test(text)) {
      addOp(
        longAutoMatch[0],
        'thirty (30) days',
        'DEAL-COM-01: Shorten auto-renewal opt-out notice window to standard 30 days.',
      );
    }

    const residualMatch = /\b(?:residual\s+knowledge|unaided\s+memory)\b/i.exec(text);
    if (residualMatch && !/\bno\s+residual|neither\s+party\s+grants\s+residual\b/i.test(text)) {
      addOp(
        residualMatch[0],
        'no residual knowledge or unaided memory license',
        'DEAL-COM-01: Remove unaided memory / residual knowledge IP carve-out.',
      );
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
          const dates = extractLabeledIsoDates(
            f.content,
            /(?:expiration\s*date|expires?\s*on|renewal\s*date|initial\s+term\s+ends?)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
          if (dates.length === 0) continue;
          const noticeDays = extractNoticeWindowDays(f.content, 30);
          for (const exp of dates) {
            const deadline = addDaysIso(exp, -noticeDays);
            if (!deadline) continue;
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
              description: `Compiled from ${f.sourceRef.uri} (expires ${exp}, notice window ${noticeDays} days).`,
              sourceRef: f.sourceRef,
              metadata: { expirationDate: exp, noticeDays, sourceFactId: f.id },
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
          const anchorDates = extractLabeledIsoDates(
            f.content,
            /(?:expiration\s*date|expires?\s*on|effective\s*date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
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
            description: `Confidentiality obligation expires ${survivalYears} year(s) after ${anchor} (${f.sourceRef.uri}).`,
            sourceRef: f.sourceRef,
            metadata: { anchorDate: anchor, survivalYears, sourceFactId: f.id },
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
          const explicitDue = extractLabeledIsoDates(
            f.content,
            /(?:payment\s+due\s+date|invoice\s+due\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
          const invoiceDates = extractLabeledIsoDates(
            f.content,
            /(?:initial\s+invoice\s+date|invoice\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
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
              description: `Compiled payment obligation due ${due} from ${f.sourceRef.uri}.`,
              sourceRef: f.sourceRef,
              metadata: { dueDate: due, ...(netDays ? { netDays } : {}), sourceFactId: f.id },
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
              qaErrorCount: qaErrors,
              qaWarningCount: telemetry.qa?.warning ?? 0,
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
            qaErrorCount: 0,
            qaWarningCount: telemetry.qa?.warning ?? 0,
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
        const hasRenewalOrTermClock = clocks.some(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');

        const missing: string[] = [];
        if (!hasGoverningLaw) missing.push('governing law clause');
        if (!hasLiabilityClause) missing.push('liability cap clause');
        if (!hasRenewalOrTermClock) missing.push('expiration / renewal opt-out Clock');

        if (missing.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Incomplete Commercial Obligation Compilation',
            summary: `Missing compilable deal metadata under DEAL-COM-04: ${missing.join(', ')}.`,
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
        return {
          fileName: `${safeSlug(baseName, 40)}-redline.docx`,
          artifactKind: 'docx-redline',
          title: `OOXML Tracked-Changes Redline (${applied.applied.length} surgical edit${applied.applied.length === 1 ? '' : 's'})`,
          summary: `Applied ${applied.applied.length} tracked-change redline(s) with ${applied.stats.comments} margin comment(s) to ${basename(primaryPath)}.`,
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
        const gaps = verifierResults.filter(v => v.output.status === 'fail' || v.output.status === 'warn');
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
          } catch {
            /* preserve intake failure transparently if docx is corrupt */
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
          openBracketsTotal,
          openBracketSamples,
        };

        const fact: UpsertFactInput = {
          id: `fact:deal:${matterId}:analysis`,
          matterId,
          content:
            `Commercial deal analysis for ${basename(primaryPath)} (${intake.agreementType}): ` +
            `intake=${intake.verdict}, brackets=${openBracketsTotal}, qaErrors=${qa?.error ?? 0}` +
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
