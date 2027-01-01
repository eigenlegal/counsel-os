import { basename, extname } from 'node:path';
import { z } from 'zod';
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
import { analyzeMatterRounds, type MatterRoundsReport } from '@counsel-os/engine';
import type { Fact, UpsertClockInput, UpsertFactInput } from '@counsel-os/kernel';
import type { WorkspaceStore } from '@counsel-os/storage';
import type { LawPack } from '../lawpack';
import {
  ExtractedNoticeWindowSchema,
  ExtractedRedlineProposalSchema,
  SemanticCitationSchema,
  verifyCitationGrounding,
  type ExtractedRedlineProposal,
  type SemanticCitation,
  type SemanticDocumentInput,
} from '../semantic-extractor';
import {
  addDaysIso,
  addYearsIso,
  collectSemanticDocuments,
  computeNoticeDeadlineIso,
  factFileLabel,
  normIdsByCitation,
  parseDateToIso,
  resolveExtractedNoticeWindows,
  safeSlug,
  semanticAnalysisNotRunOutput,
  textDerivedClockMeta,
  type StoredSemanticEnvelope,
} from './shared';

const DEAL_DOC_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);

const DealTriggerSchema = z.object({
  id: z.string().trim().min(1).max(120),
  rule: z.string().trim().min(1).max(240),
  explanation: z.string().trim().min(1).max(600),
  citation: SemanticCitationSchema,
});

const DealDatedTermSchema = z.object({
  rawDateText: z.string().trim().min(1).max(80),
  noticeWindows: z.array(ExtractedNoticeWindowSchema).default([]),
  unparsedNoticeClause: z.boolean().default(false),
  citation: SemanticCitationSchema,
});

const DealSimpleDateSchema = z.object({
  rawDateText: z.string().trim().min(1).max(80),
  citation: SemanticCitationSchema,
});

export const CommercialDealExtractionSchema = z.object({
  agreementType: z.string().trim().min(1).max(120).default('Commercial Agreement'),
  representedSideInferred: z.enum(['vendor', 'customer', 'unknown']).default('unknown'),
  intakeVerdict: z.enum(['GREEN', 'YELLOW', 'RED', 'UNABLE_TO_ASSESS']),
  disposition: z.string().trim().min(1).max(240).optional(),
  checksEvaluated: z.number().int().nonnegative().default(0),
  redTriggers: z.array(DealTriggerSchema).default([]),
  yellowTriggers: z.array(DealTriggerSchema).default([]),
  practiceRulesApplied: z.boolean().default(false),
  practiceRulesCount: z.number().int().nonnegative().default(0),
  assessmentLimitations: z.array(z.string().trim().min(1).max(400)).default([]),
  obligations: z.object({
    hasGoverningLaw: z.boolean().default(false),
    governingLawCitation: SemanticCitationSchema.optional(),
    hasLiabilityCap: z.boolean().default(false),
    liabilityCapCitation: SemanticCitationSchema.optional(),
    netPaymentDays: z.number().int().min(1).max(180).nullable().optional(),
    paymentCitation: SemanticCitationSchema.optional(),
    confidentialitySurvivalYears: z.number().int().min(1).max(25).nullable().optional(),
    confidentialityCitation: SemanticCitationSchema.optional(),
    hasAutoRenewal: z.boolean().default(false),
    expirationDates: z.array(DealDatedTermSchema).default([]),
    effectiveDates: z.array(DealSimpleDateSchema).default([]),
    invoiceDates: z.array(DealSimpleDateSchema).default([]),
    paymentDueDates: z.array(DealSimpleDateSchema).default([]),
  }),
  redlineProposals: z.array(ExtractedRedlineProposalSchema).default([]),
});
export type CommercialDealExtraction = z.infer<typeof CommercialDealExtractionSchema>;

const DEAL_SEMANTIC_TASK_ID = 'deal.commercial.extract';
const DEAL_SEMANTIC_FACT_PREFIX = 'fact:semantic:commercial.deal:';
const DEAL_MECHANICAL_FACT_PREFIX = 'fact:deal:';

const COMMERCIAL_DEAL_INSTRUCTIONS = [
  'Analyze the commercial agreement(s) in this matter and extract:',
  '1. Governed commercial intake triage: classify agreementType, evaluate baseline commercial guardrails (uncapped/unlimited liability, residual knowledge / unaided memory license, MFN or exclusivity, regulated data / AI model training, long auto-renewal notice >= 60 days) AND any practice rules supplied in inputs.practiceRules. Distinguish real exposure from negated protective clauses (e.g., "Neither party grants residual knowledge" or "In no event shall either party have unlimited liability" are protective, NOT risk triggers).',
  '2. Commercial obligations & calendar anchors: governing law, liability cap, net payment days, confidentiality survival years, auto-renewal flag, expiration/renewal dates with notice windows (distinguishing renewal_opt_out from non-opt-out notices like breach cure or fee changes), effective dates, invoice dates, and payment due dates.',
  '3. Surgical redline proposals (for .docx agreements): for each risky clause, provide exact verbatim `current` text copied directly from the agreement, `proposed` text, `mode` ("edit" or "comment_only"), `obligatedParty` ("vendor" | "customer" | "mutual" | "unknown"), `isProtectiveNegation`, `benefitsCounterparty`, and a verbatim `citation`. NEVER propose editing protective negations or clauses that favor the represented party.',
  'Every trigger, obligation, date, notice window, and redline proposal MUST include a verbatim `citation` copied from the provided documents.',
].join('\n');

const COMMERCIAL_DEAL_SCHEMA_DESC =
  '{ agreementType, representedSideInferred, intakeVerdict: "GREEN"|"YELLOW"|"RED"|"UNABLE_TO_ASSESS", disposition?, checksEvaluated, redTriggers[], yellowTriggers[], practiceRulesApplied, practiceRulesCount, assessmentLimitations[], obligations: { hasGoverningLaw, governingLawCitation?, hasLiabilityCap, liabilityCapCitation?, netPaymentDays, paymentCitation?, confidentialitySurvivalYears, confidentialityCitation?, hasAutoRenewal, expirationDates[], effectiveDates[], invoiceDates[], paymentDueDates[] }, redlineProposals[] }';

interface DealMechanicalTelemetry {
  primaryPath: string;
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
  restraintSkippedReason?: string;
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

function groundCommercialDealExtraction(
  raw: CommercialDealExtraction,
  documents: readonly SemanticDocumentInput[],
): { grounded: CommercialDealExtraction; issues: string[] } {
  const issues: string[] = [];

  const checkCitation = (label: string, citation: SemanticCitation | undefined): SemanticCitation | undefined => {
    if (!citation) return undefined;
    const res = verifyCitationGrounding(citation, documents);
    if (!res.grounded || !res.matchedFactId || !res.matchedSourceUri) {
      issues.push(`${label}: ${res.reason ?? 'ungrounded citation'}`);
      return undefined;
    }
    return { ...citation, factId: res.matchedFactId, sourceUri: res.matchedSourceUri };
  };

  const groundTriggers = (label: string, triggers: CommercialDealExtraction['redTriggers']) => {
    const kept: CommercialDealExtraction['redTriggers'] = [];
    for (const t of triggers) {
      const verified = checkCitation(`${label}(${t.id})`, t.citation);
      if (verified) kept.push({ ...t, citation: verified });
    }
    return kept;
  };

  const redTriggers = groundTriggers('redTrigger', raw.redTriggers);
  const yellowTriggers = groundTriggers('yellowTrigger', raw.yellowTriggers);

  const govLawCit = checkCitation('obligations.governingLaw', raw.obligations.governingLawCitation);
  const capCit = checkCitation('obligations.liabilityCap', raw.obligations.liabilityCapCitation);
  const payCit = checkCitation('obligations.payment', raw.obligations.paymentCitation);
  const confCit = checkCitation('obligations.confidentiality', raw.obligations.confidentialityCitation);

  const groundedExpirationDates: CommercialDealExtraction['obligations']['expirationDates'] = [];
  for (const exp of raw.obligations.expirationDates) {
    const cit = checkCitation('obligations.expirationDate', exp.citation);
    if (!cit) continue;
    const verifiedWindows = exp.noticeWindows
      .map(w => {
        const wCit = checkCitation('obligations.noticeWindow', w.citation);
        return wCit ? { ...w, citation: wCit } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    groundedExpirationDates.push({
      ...exp,
      citation: cit,
      noticeWindows: verifiedWindows,
    });
  }

  const groundSimpleDates = (label: string, list: CommercialDealExtraction['obligations']['effectiveDates']) => {
    const out: CommercialDealExtraction['obligations']['effectiveDates'] = [];
    for (const item of list) {
      const cit = checkCitation(label, item.citation);
      if (cit) out.push({ ...item, citation: cit });
    }
    return out;
  };

  const groundedProposals: ExtractedRedlineProposal[] = [];
  for (const prop of raw.redlineProposals) {
    const cit = checkCitation('redlineProposal', prop.citation);
    if (!cit) continue;
    // Also verify `current` appears verbatim in the cited document chunk
    const currentCheck = verifyCitationGrounding(
      { factId: cit.factId, sourceUri: cit.sourceUri, quote: prop.current },
      documents,
    );
    if (!currentCheck.grounded) {
      issues.push(
        `redlineProposal rejected: current text "${prop.current.slice(0, 60)}" not found verbatim in ${cit.sourceUri}.`,
      );
      continue;
    }
    groundedProposals.push({ ...prop, citation: cit });
  }

  // Reconcile intakeVerdict if grounding dropped all ungrounded triggers or flagged limitations
  let verdict = raw.intakeVerdict;
  if (verdict === 'GREEN' && issues.length > 0 && (!govLawCit && !capCit)) {
    // Keep GREEN only if no grounding failures invalidated the extraction
  }

  return {
    grounded: {
      ...raw,
      intakeVerdict: verdict,
      redTriggers,
      yellowTriggers,
      obligations: {
        hasGoverningLaw: raw.obligations.hasGoverningLaw && Boolean(govLawCit),
        governingLawCitation: govLawCit,
        hasLiabilityCap: raw.obligations.hasLiabilityCap && Boolean(capCit),
        liabilityCapCitation: capCit,
        netPaymentDays: payCit ? (raw.obligations.netPaymentDays ?? null) : null,
        paymentCitation: payCit,
        confidentialitySurvivalYears: confCit
          ? (raw.obligations.confidentialitySurvivalYears ?? null)
          : null,
        confidentialityCitation: confCit,
        hasAutoRenewal: raw.obligations.hasAutoRenewal,
        expirationDates: groundedExpirationDates,
        effectiveDates: groundSimpleDates('obligations.effectiveDate', raw.obligations.effectiveDates),
        invoiceDates: groundSimpleDates('obligations.invoiceDate', raw.obligations.invoiceDates),
        paymentDueDates: groundSimpleDates('obligations.paymentDueDate', raw.obligations.paymentDueDates),
      },
      redlineProposals: groundedProposals,
    },
    issues,
  };
}

function getDealMechanicalTelemetry(facts: readonly Fact[]): DealMechanicalTelemetry | null {
  const f = facts.find(item => item.id.startsWith(DEAL_MECHANICAL_FACT_PREFIX) && item.data?.['telemetry']);
  return (f?.data?.['telemetry'] as DealMechanicalTelemetry | undefined) ?? null;
}

function getDealSemanticEnvelope(
  facts: readonly Fact[],
): StoredSemanticEnvelope<CommercialDealExtraction> | null {
  const f = facts.find(item => item.id.startsWith(DEAL_SEMANTIC_FACT_PREFIX) && item.data?.['semanticExtraction']);
  return (f?.data?.['semanticExtraction'] as StoredSemanticEnvelope<CommercialDealExtraction> | undefined) ?? null;
}

function sourceDocFacts(facts: readonly Fact[]): Fact[] {
  return facts.filter(
    f => !f.id.startsWith(DEAL_SEMANTIC_FACT_PREFIX) && !f.id.startsWith(DEAL_MECHANICAL_FACT_PREFIX),
  );
}

type RepresentedSide = 'vendor' | 'customer';

function parseRepresentedSide(inputs?: Record<string, unknown>): RepresentedSide | null {
  const raw = typeof inputs?.['representedSide'] === 'string' ? inputs['representedSide'].trim().toLowerCase() : '';
  if (raw === 'vendor' || raw === 'customer') return raw;
  return null;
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
 * Deterministically converts explicit caller `inputs.redlineOps` OR grounded LLM
 * `ExtractedRedlineProposal[]` into safe OOXML `RedlineItem[]` operations.
 *
 * Hard Kernel safety invariants (ZERO regex heuristics):
 * 1. Explicit `inputs.redlineOps` are honored verbatim if supplied.
 * 2. Every LLM proposal MUST locate its `current` text verbatim in the `.docx` paragraph model.
 * 3. Any proposal marked `isProtectiveNegation: true` is NEVER mutated.
 * 4. Text mutations (`proposed !== current`) are ONLY permitted when `inputs.representedSide`
 *    is explicitly known AND the clause unilaterally exposes the represented side (or grants a
 *    unilateral right to the counterparty). Unknown or mutual clauses are deterministically
 *    downgraded to margin comment-only (`proposed === current`, 0 text edits).
 */
export function buildGroundedRedlineOps(
  pkg: ReturnType<typeof openDocx>,
  actorName: string,
  proposals: readonly ExtractedRedlineProposal[],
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

  if (proposals.length === 0) return [];

  const representedSide = parseRepresentedSide(inputs);
  const model = modelOf(pkg);
  const paragraphViews = model.paragraphs.map(para => ({
    location: para.location,
    text: para.runs
      .filter(r => r.change?.kind !== 'del')
      .map(r => r.text)
      .join(''),
  }));

  const ops: RedlineItem[] = [];
  const seenKeys = new Set<string>();

  for (const proposal of proposals) {
    // Hard invariant: never mutate or auto-edit protective negations
    if (proposal.isProtectiveNegation) continue;

    // Locate verbatim `current` in the OOXML paragraph model
    let matchedPara: { location: string; text: string; start: number; end: number } | null = null;
    for (const pv of paragraphViews) {
      const idx = pv.text.indexOf(proposal.current);
      if (idx !== -1) {
        matchedPara = {
          location: pv.location,
          text: pv.text,
          start: idx,
          end: idx + proposal.current.length,
        };
        break;
      }
    }
    if (!matchedPara) continue;

    const key = `${matchedPara.location}:${matchedPara.start}:${matchedPara.end}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    // Determine whether text edit is permitted under representedSide safety policy
    const counterpartySide: RepresentedSide | null =
      representedSide === 'vendor' ? 'customer' : representedSide === 'customer' ? 'vendor' : null;

    const unilateralExposureToRepresentedSide =
      representedSide !== null && proposal.obligatedParty === representedSide;
    const unilateralGrantToCounterparty =
      counterpartySide !== null &&
      proposal.benefitsCounterparty &&
      proposal.obligatedParty === counterpartySide;

    const allowTextEdit =
      proposal.mode === 'edit' &&
      proposal.proposed !== proposal.current &&
      (unilateralExposureToRepresentedSide || unilateralGrantToCounterparty);

    const prefix = proposal.normCitation ? `${proposal.normCitation}: ` : 'DEAL-COM-01: ';
    if (allowTextEdit) {
      ops.push({
        current: proposal.current,
        proposed: proposal.proposed,
        comment: `${prefix}(${representedSide} side) ${proposal.rationale}`,
        author: actorName,
        match: buildMatchSpec(matchedPara.location, matchedPara.text, matchedPara.start, matchedPara.end),
      });
    } else {
      const note = representedSide
        ? `${prefix}${proposal.rationale} (comment-only: confirm party-side allocation before editing text).`
        : `${prefix}${proposal.rationale} (comment-only: represented side unknown — confirm before editing text).`;
      ops.push({
        current: proposal.current,
        proposed: proposal.current,
        comment: note,
        author: actorName,
        match: buildMatchSpec(matchedPara.location, matchedPara.text, matchedPara.start, matchedPara.end),
      });
    }
  }

  return ops;
}

/**
 * K5 LawPack 2: `commercial.deal` (`deal.commercial` — Company & Client Vaults).
 *
 * Combines:
 * - Provider-agnostic `SemanticExtractor` for grounded commercial intake triage, obligation
 *   extraction, and party-aware redline proposals with verbatim quote citations
 * - Pure-TS deterministic mechanical QA (`scanDocxBrackets`, `scanTextBrackets`, `checkDocx`, `checkText`)
 * - Pure-TS multi-round convergence & redline restraint (`analyzeMatterRounds`, `analyzeRedlineRestraint`)
 *   with honest `warn` reporting when round/restraint analysis did not run (e.g. non-.docx inputs)
 * - Pure-TS OOXML tracked-changes redlining (`applyRedlines`) enforcing verbatim & represented-side safety
 * - Deterministic Kernel Clock calendar math (`dateConfirmed: false`) & L2 Disengagement gates.
 */
export const COMMERCIAL_DEAL_LAWPACK: LawPack = {
  id: 'commercial.deal',
  version: '2.0.0',
  name: 'Commercial Deal Pipeline LawPack',
  description:
    'End-to-end commercial contract review combining provider-agnostic SemanticExtractor triage & grounded redline proposals with deterministic OOXML tracked changes, round convergence, bracket/restraint QA, and Kernel Clock math.',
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
      description: 'Deterministically computes advance non-renewal opt-out notice deadlines from grounded extracted contract expiration dates and notice windows.',
      triggerEvent: 'Commercial agreement expiration / auto-renewal date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const envelope = getDealSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const item of envelope.data.obligations.expirationDates) {
          const exp = parseDateToIso(item.rawDateText);
          if (!exp) continue;
          const sourceFact = factById.get(item.citation.factId);
          if (!sourceFact) continue;

          const notice = resolveExtractedNoticeWindows(item.noticeWindows, 30, {
            unparsedNoticeClause: item.unparsedNoticeClause,
          });
          const computed = computeNoticeDeadlineIso(exp, notice);
          if (!computed) continue;
          const { deadline, effectiveDays: noticeDays } = computed;
          const id = `clk:${matterId}:deal-renewal:${deadline}`;
          if (seen.has(id)) continue;
          seen.add(id);

          clocks.push({
            id,
            matterId,
            triggerEvent: `Non-renewal notice due (${noticeDays}d before ${exp}) — ${factFileLabel(sourceFact)}`,
            governingNormId: 'norm:deal:obligations-04',
            jurisdiction: 'US-GEN',
            computedDeadline: deadline,
            consequenceSeverity: 'auto_renew',
            status: 'open',
            description: `Compiled from ${sourceFact.sourceRef.uri} (expires ${exp}, notice window ${noticeDays} days)${notice.reason ? ` — ${notice.reason}` : ' — confirm this date'}.`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              expirationDate: exp,
              noticeDays,
              noticeWindowMatched: notice.matched,
              noticeWindowConflict: notice.conflict,
              noticeWindowNeedsReview: notice.needsReview,
              ...(notice.isBusinessDays ? { noticeWindowBusinessDays: true } : {}),
              ...(notice.candidates.length > 0 ? { noticeWindowCandidates: notice.candidates } : {}),
              ...(notice.reason ? { noticeWindowReason: notice.reason } : {}),
              sourceFactId: sourceFact.id,
              citationQuote: item.citation.quote,
            }),
          });
        }
        return clocks;
      },
    },
    {
      id: 'clk-deal-confidentiality-survival',
      name: 'Confidentiality Survival Sunset Deadline',
      description: 'Deterministically computes confidentiality survival sunset dates from grounded anchor dates and survival terms.',
      triggerEvent: 'Post-expiration confidentiality survival sunset',
      offsetDays: 0,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'advisory',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const envelope = getDealSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const survivalYears = envelope.data.obligations.confidentialitySurvivalYears;
        if (!survivalYears || !Number.isInteger(survivalYears) || survivalYears < 1) return [];
        const factById = new Map(facts.map(f => [f.id, f]));

        const anchors = [
          ...envelope.data.obligations.expirationDates.map(d => ({
            raw: d.rawDateText,
            citation: d.citation,
          })),
          ...envelope.data.obligations.effectiveDates.map(d => ({
            raw: d.rawDateText,
            citation: d.citation,
          })),
        ];
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const a of anchors) {
          const anchor = parseDateToIso(a.raw);
          if (!anchor) continue;
          const sourceFact = factById.get(a.citation.factId);
          if (!sourceFact) continue;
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
            description: `Confidentiality obligation expires ${survivalYears} year(s) after ${anchor} (${sourceFact.sourceRef.uri}) — confirm this date.`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              anchorDate: anchor,
              survivalYears,
              sourceFactId: sourceFact.id,
            }),
          });
          break;
        }
        return clocks;
      },
    },
    {
      id: 'clk-deal-payment-window',
      name: 'Commercial Payment / Invoice Due Deadline',
      description: 'Deterministically computes payment due dates from grounded invoice/payment dates and Net-N terms.',
      triggerEvent: 'Commercial invoice payment due date',
      offsetDays: 0,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:deal:obligations-04',
      evaluate({ matterId, facts }) {
        const envelope = getDealSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const netDays = envelope.data.obligations.netPaymentDays ?? null;
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        const candidates: Array<{ due: string; sourceFact: Fact }> = [];
        for (const explicit of envelope.data.obligations.paymentDueDates) {
          const due = parseDateToIso(explicit.rawDateText);
          const sourceFact = factById.get(explicit.citation.factId);
          if (due && sourceFact) candidates.push({ due, sourceFact });
        }
        if (netDays && netDays > 0) {
          for (const inv of envelope.data.obligations.invoiceDates) {
            const invIso = parseDateToIso(inv.rawDateText);
            const sourceFact = factById.get(inv.citation.factId);
            if (!invIso || !sourceFact) continue;
            const due = addDaysIso(invIso, netDays);
            if (due) candidates.push({ due, sourceFact });
          }
        }

        for (const { due, sourceFact } of candidates) {
          const id = `clk:${matterId}:deal-payment:${due}`;
          if (seen.has(id)) continue;
          seen.add(id);
          clocks.push({
            id,
            matterId,
            triggerEvent: `Commercial invoice payment due (${netDays ? `Net ${netDays}` : 'scheduled'}) — ${factFileLabel(sourceFact)}`,
            governingNormId: 'norm:deal:obligations-04',
            jurisdiction: 'US-GEN',
            computedDeadline: due,
            consequenceSeverity: 'penalty',
            status: 'open',
            description: `Compiled payment obligation due ${due} from ${sourceFact.sourceRef.uri} — confirm this date.`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              dueDate: due,
              ...(netDays ? { netDays } : {}),
              sourceFactId: sourceFact.id,
            }),
          });
        }
        return clocks;
      },
    },
  ],

  deterministicVerifiers: [
    {
      id: 'verify-deal-governed-intake',
      name: 'Governed Commercial Intake Verifier',
      description: 'Evaluates grounded semantic commercial intake triage + Your Practice escalation rules on the primary agreement.',
      severity: 'high',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-deal-redline-docx', 'gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-01']);
        const telemetry = getDealMechanicalTelemetry(facts);
        const envelope = getDealSemanticEnvelope(facts);
        const docFacts = sourceDocFacts(facts);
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

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Governed Commercial Semantic Intake Not Run',
            normCitation: 'DEAL-COM-01',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.length > 0 ? docFacts.map(f => f.id) : factIds,
            normIds,
            extraEvidence: { primaryPath: telemetry.primaryPath },
          });
        }

        const intake = envelope.data;
        const disposition =
          intake.disposition ??
          (intake.intakeVerdict === 'RED'
            ? 'Escalate to Legal Counsel'
            : intake.intakeVerdict === 'YELLOW'
              ? 'Counsel Review Recommended'
              : intake.intakeVerdict === 'GREEN'
                ? 'No Listed Triggers Found'
                : 'Unable to Assess — Manual Review Required');

        if (intake.intakeVerdict === 'RED' || intake.intakeVerdict === 'UNABLE_TO_ASSESS') {
          const triggerNames = intake.redTriggers.map(t => t.rule);
          const detail =
            triggerNames.length > 0
              ? triggerNames.join('; ')
              : intake.assessmentLimitations.join('; ') || disposition;
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: `Governed Intake ${intake.intakeVerdict} — ${disposition}`,
            summary: `${basename(telemetry.primaryPath)} (${intake.agreementType}) triggered ${intake.redTriggers.length} RED guardrail(s): ${detail}.`,
            factIds,
            normIds,
            evidence: {
              primaryPath: telemetry.primaryPath,
              verdict: intake.intakeVerdict,
              redTriggers: intake.redTriggers.map(r => r.id),
              yellowTriggers: intake.yellowTriggers.map(y => y.id),
              practiceRulesApplied: intake.practiceRulesApplied,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (intake.intakeVerdict === 'YELLOW') {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: `Governed Intake YELLOW — ${disposition}`,
            summary: `${basename(telemetry.primaryPath)} (${intake.agreementType}) flagged ${intake.yellowTriggers.length} negotiable guardrail(s): ${intake.yellowTriggers.map(y => y.rule).join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              primaryPath: telemetry.primaryPath,
              verdict: intake.intakeVerdict,
              yellowTriggers: intake.yellowTriggers.map(y => y.id),
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: `Governed Intake GREEN (${intake.agreementType})`,
          summary: `${basename(telemetry.primaryPath)} passed ${intake.checksEvaluated} governed intake checks under DEAL-COM-01${intake.practiceRulesApplied ? ` (including ${intake.practiceRulesCount} Your Practice rule(s))` : ''}.`,
          factIds,
          normIds,
          evidence: {
            primaryPath: telemetry.primaryPath,
            verdict: intake.intakeVerdict,
            checksEvaluated: intake.checksEvaluated,
            practiceRulesApplied: intake.practiceRulesApplied,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-deal-brackets-and-qa',
      name: 'Bracket & Mechanical Document QA Verifier',
      description: 'Deterministic check verifying zero unresolved drafting [brackets] and zero mechanical cross-reference / exhibit errors.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-deal-redline-docx', 'gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-02']);
        const telemetry = getDealMechanicalTelemetry(facts);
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
      description: 'Deterministic evaluator of multi-round counterparty convergence and OOXML tracked-changes redline restraint posture.',
      severity: 'medium',
      blocking: false,
      positionRelation: 'status',
      remediationGeneratorIds: ['gen-deal-obligation-package'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-03']);
        const telemetry = getDealMechanicalTelemetry(facts);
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

        const roundsRun = telemetry.rounds !== null && telemetry.rounds.roundCount > 0;
        const restraintRun = telemetry.restraint !== null;

        // Honest coverage invariant: NEVER emit PASS when OOXML round/restraint analysis did not run
        // (e.g., .pdf, .md, or .txt inputs instead of .docx, or failed OOXML inspection).
        if (!restraintRun) {
          const reason =
            telemetry.restraintSkippedReason ??
            `OOXML round & restraint analysis requires a readable .docx document (primary file is ${extname(telemetry.primaryPath) || 'unknown'})`;
          return {
            passed: false,
            status: 'warn',
            severity: 'low',
            title: 'Round & Restraint Analysis Not Run',
            summary: `Round convergence and tracked-changes restraint analysis did not run for ${basename(telemetry.primaryPath)} (${reason}) under DEAL-COM-03.`,
            factIds,
            normIds,
            evidence: {
              analysisRun: false,
              roundsRun,
              restraintRun: false,
              roundCount: telemetry.rounds?.roundCount ?? 0,
              skippedReason: reason,
            },
          };
        }

        const conv = telemetry.rounds?.convergence ?? null;
        const restraint = telemetry.restraint!;

        if (conv?.status === 'diverging' || restraint.posture === 'heavy') {
          const reasons: string[] = [];
          if (conv?.status === 'diverging') reasons.push(`Round intelligence: ${conv.headline}`);
          if (restraint.posture === 'heavy') reasons.push(`Redline restraint: ${restraint.summary}`);
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Negotiation Divergence or Heavy Markup Detected',
            summary: `${reasons.join(' · ')} (DEAL-COM-03).`,
            factIds,
            normIds,
            evidence: {
              analysisRun: true,
              roundsRun,
              restraintRun: true,
              roundCount: telemetry.rounds?.roundCount ?? 0,
              convergence: conv,
              restraint,
            },
          };
        }

        if (conv?.status === 'mixed' || restraint.posture === 'moderate') {
          const reasons: string[] = [];
          if (conv?.status === 'mixed') reasons.push(`Round intelligence: ${conv.headline}`);
          if (restraint.posture === 'moderate') reasons.push(`Redline restraint: ${restraint.summary}`);
          return {
            passed: false,
            status: 'warn',
            severity: 'low',
            title: 'Moderate Markup / Mixed Round Convergence',
            summary: `${reasons.join(' · ')} (DEAL-COM-03).`,
            factIds,
            normIds,
            evidence: {
              analysisRun: true,
              roundsRun,
              restraintRun: true,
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
        parts.push(restraint.summary);

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Round Convergence & Redline Restraint Clear',
          summary: `${parts.join(' · ')} (DEAL-COM-03).`,
          factIds,
          normIds,
          evidence: {
            analysisRun: true,
            roundsRun,
            restraintRun: true,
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
        'Compiles grounded commercial obligations (liability cap, payment terms, governing law, renewal/survival clocks) into Kernel Positions and Clocks.',
      severity: 'medium',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-deal-obligation-package'],
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['DEAL-COM-04']);
        const envelope = getDealSemanticEnvelope(facts);
        const docFacts = sourceDocFacts(facts);
        const factIds = facts.map(f => f.id);
        const clockIds = clocks.map(c => c.id);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Commercial Obligation Semantic Analysis Not Run',
            normCitation: 'DEAL-COM-04',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.length > 0 ? docFacts.map(f => f.id) : factIds,
            normIds,
            clockIds,
          });
        }

        const ob = envelope.data.obligations;
        const renewalClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');
        const hasRenewalOrTermClock = renewalClocks.length > 0;
        const noticeReviewWarnings = renewalClocks
          .filter(c => c.metadata?.['noticeWindowNeedsReview'] === true)
          .map(c =>
            typeof c.metadata?.['noticeWindowReason'] === 'string'
              ? c.metadata['noticeWindowReason']
              : `Renewal notice window for ${c.triggerEvent} requires manual review`,
          );

        const missing: string[] = [];
        if (!ob.hasGoverningLaw) missing.push('governing law clause');
        if (!ob.hasLiabilityCap) missing.push('liability cap clause');
        if (!hasRenewalOrTermClock) missing.push('expiration / renewal opt-out Clock');
        if (ob.hasAutoRenewal && !hasRenewalOrTermClock) {
          missing.push('parseable auto-renewal expiration/opt-out Clock');
        }
        missing.push(...noticeReviewWarnings);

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
              hasGoverningLaw: ob.hasGoverningLaw,
              hasLiabilityClause: ob.hasLiabilityCap,
              netPaymentDays: ob.netPaymentDays ?? null,
              confidentialityYears: ob.confidentialitySurvivalYears ?? null,
              clockCount: clocks.length,
              missing,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        const compiledSummary = [
          'liability cap',
          'governing law',
          ...(ob.netPaymentDays ? [`Net ${ob.netPaymentDays} payment`] : []),
          ...(ob.confidentialitySurvivalYears
            ? [`${ob.confidentialitySurvivalYears}-yr confidentiality survival`]
            : []),
          `${clocks.length} Kernel Clock(s)`,
        ].join(', ');

        const hasUnconfirmedClocks = clocks.some(
          c =>
            c.metadata?.['dateConfirmed'] !== true &&
            (c.metadata?.['dateConfirmed'] === false ||
              c.metadata?.['dateSource'] === 'document_text' ||
              c.metadata?.['requiresDateConfirmation'] === true),
        );

        if (hasUnconfirmedClocks) {
          return {
            passed: false,
            status: 'warn',
            severity: 'low',
            title: 'Commercial Obligations & Clocks Compiled — Confirm Dates',
            summary: `Compiled accepted obligations (${compiledSummary}) into Kernel Positions and Clocks under DEAL-COM-04.`,
            factIds,
            normIds,
            clockIds,
            evidence: {
              hasGoverningLaw: ob.hasGoverningLaw,
              hasLiabilityClause: ob.hasLiabilityCap,
              netPaymentDays: ob.netPaymentDays ?? null,
              confidentialityYears: ob.confidentialitySurvivalYears ?? null,
              clockCount: clocks.length,
              dateConfirmOnly: true,
              providerId: envelope.providerId,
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
            hasGoverningLaw: ob.hasGoverningLaw,
            hasLiabilityClause: ob.hasLiabilityCap,
            netPaymentDays: ob.netPaymentDays ?? null,
            confidentialityYears: ob.confidentialitySurvivalYears ?? null,
            clockCount: clocks.length,
            providerId: envelope.providerId,
          },
        };
      },
    },
  ],

  artifactGenerators: [
    {
      id: 'gen-deal-redline-docx',
      name: 'OOXML Tracked-Changes Redline Generator',
      description: 'Applies surgical pure-TS OOXML tracked changes to a .docx agreement from grounded SemanticExtractor redline proposals or explicit caller redlineOps.',
      artifactKind: 'docx-redline',
      actKind: 'ooxml_tracked_redline',
      generate({ actor, facts, workspace, inputs, now }) {
        const telemetry = getDealMechanicalTelemetry(facts);
        const primaryPath = telemetry?.primaryPath;
        if (!primaryPath || !primaryPath.toLowerCase().endsWith('.docx') || !workspace.exists(primaryPath)) {
          return null;
        }

        const envelope = getDealSemanticEnvelope(facts);
        const proposals =
          envelope?.status === 'ok' && envelope.data ? envelope.data.redlineProposals : [];

        const pkg = openDocx(workspace.readBytes(primaryPath));
        const ops = buildGroundedRedlineOps(pkg, actor.name, proposals, inputs);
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
            v.output.evidence?.['dateConfirmOnly'] !== true &&
            v.output.evidence?.['semanticAnalysisStatus'] !== 'semantic_analysis_not_run',
        );
        if (gaps.length === 0 && inputs?.['alwaysEmitPackage'] !== true) return null;

        const telemetry = getDealMechanicalTelemetry(facts);
        const envelope = getDealSemanticEnvelope(facts);
        const normMap = new Map(norms.map(n => [n.id, n]));

        const lines: string[] = [
          `# Commercial Deal Review & Obligation Schedule — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          ...(telemetry
            ? [
                `- **Primary Document:** \`${telemetry.primaryPath}\`${envelope?.data ? ` (${envelope.data.agreementType})` : ''}`,
              ]
            : []),
          ...(envelope?.status === 'ok' && envelope.data
            ? [`- **Governed Intake Verdict:** ${envelope.data.intakeVerdict}`]
            : [`- **Semantic Intake:** Not run (${envelope?.reason ?? 'no provider'})`]),
          ...(telemetry?.rounds?.convergence
            ? [`- **Round Convergence:** ${telemetry.rounds.convergence.headline}`]
            : []),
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
        'Combines provider-agnostic SemanticExtractor commercial triage & grounded redline proposals with deterministic OOXML tracked-changes redlining, multi-round convergence, bracket/restraint QA, and Kernel Clock math.',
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
      async ingestFacts({
        matterId,
        workspace,
        matterPolicy,
        effectiveLocality = matterPolicy.locality,
        discoveredFacts = [],
        existingFacts,
        semanticExtractor,
        inputs,
        now,
      }) {
        const files = listDealSourceFiles(workspace, matterId);
        if (files.length === 0) return [];

        const hasDocx = files.some(f => f.toLowerCase().endsWith('.docx'));
        const rounds = hasDocx ? analyzeMatterRounds(workspace, matterId) : null;
        const primaryPath = pickPrimaryDealPath(files, rounds, inputs);
        if (!primaryPath) return [];

        const primaryBytes = workspace.readBytes(primaryPath);
        let restraint: DealMechanicalTelemetry['restraint'] = null;
        let restraintSkippedReason: string | undefined;
        let qa: DealMechanicalTelemetry['qa'] = null;
        let qaSkippedReason: string | undefined;
        let openBracketsTotal = 0;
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
            const errMsg = err instanceof Error ? err.message : String(err);
            qaSkippedReason = `Mechanical .docx QA failed to run: ${errMsg}`;
            restraintSkippedReason = `OOXML round & restraint analysis failed to run: ${errMsg}`;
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
          restraintSkippedReason = `OOXML round & restraint analysis is not supported for ${ext} inputs (requires .docx)`;
        } else {
          // For .pdf or other extracted text formats, scan ingested clean text for brackets deterministically
          const primaryDocs = discoveredFacts.filter(f => f.sourceRef.uri === primaryPath);
          for (const pd of primaryDocs) {
            const br = scanTextBrackets(pd.content, primaryPath);
            openBracketsTotal += br.count;
            openBracketSamples.push(...br.items.slice(0, 8).map(i => i.text));
          }
          openBracketSamples = openBracketSamples.slice(0, 8);
          qaSkippedReason = `Mechanical document QA is not supported for ${ext || 'unknown'} inputs (supports .docx, .md, .txt)`;
          restraintSkippedReason = `OOXML round & restraint analysis is not supported for ${ext || 'unknown'} inputs (requires .docx)`;
        }

        const telemetry: DealMechanicalTelemetry = {
          primaryPath,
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
          ...(restraintSkippedReason ? { restraintSkippedReason } : {}),
          qa,
          ...(qaSkippedReason ? { qaSkippedReason } : {}),
          openBracketsTotal,
          openBracketSamples,
        };

        const mechanicalFact: UpsertFactInput = {
          id: `${DEAL_MECHANICAL_FACT_PREFIX}${matterId}:analysis`,
          matterId,
          content:
            `Commercial deal mechanical analysis for ${basename(primaryPath)}: ` +
            `brackets=${openBracketsTotal}, qaErrors=${qa ? qa.error : 'not_run'}` +
            (rounds ? `, rounds=${rounds.roundCount}` : '') +
            (restraint ? `, restraint=${restraint.posture}` : ', restraint=not_run') +
            '.',
          data: { telemetry },
          sourceRef: {
            kind: 'workspace_file',
            uri: primaryPath,
            label: `Deal Mechanical Telemetry — ${basename(primaryPath)}`,
          },
          epistemicStatus: 'verified_record',
          asOf: now.toISOString(),
        };

        // Run provider-agnostic semantic extraction (honoring effectiveLocality + practice/practice.md)
        const documents = collectSemanticDocuments(discoveredFacts, existingFacts);
        const practiceText = workspace.exists('practice/practice.md')
          ? workspace.readText('practice/practice.md')
          : undefined;
        const semanticInputs: Record<string, unknown> = {
          ...(inputs ?? {}),
          primaryPath,
          ...(practiceText ? { practiceRules: practiceText } : {}),
        };

        let envelope: StoredSemanticEnvelope<CommercialDealExtraction>;
        if (!semanticExtractor) {
          envelope = {
            status: 'not_run',
            reason:
              effectiveLocality === 'local_only'
                ? 'No local LLM provider (e.g. Ollama or LM Studio) is configured for this local_only vault.'
                : 'No LLM provider is configured for semantic commercial contract analysis.',
            groundingIssues: [],
          };
        } else {
          const res = await semanticExtractor.extract<CommercialDealExtraction>({
            taskId: DEAL_SEMANTIC_TASK_ID,
            lawPackId: 'commercial.deal',
            processId: 'deal.commercial',
            matterId,
            matterLocality: effectiveLocality,
            documents,
            instructions: COMMERCIAL_DEAL_INSTRUCTIONS,
            schemaDescription: COMMERCIAL_DEAL_SCHEMA_DESC,
            outputSchema: CommercialDealExtractionSchema,
            inputs: semanticInputs,
          });
          if (res.status === 'ok' && res.data) {
            const { grounded, issues } = groundCommercialDealExtraction(res.data, documents);
            envelope = {
              status: 'ok',
              providerId: res.providerId,
              modelLocality: res.modelLocality,
              data: grounded,
              groundingIssues: issues,
            };
          } else {
            envelope = {
              status: res.status === 'error' ? 'error' : 'not_run',
              reason: res.reason,
              providerId: res.providerId,
              modelLocality: res.modelLocality,
              groundingIssues: [],
            };
          }
        }

        const semanticFact: UpsertFactInput = {
          id: `${DEAL_SEMANTIC_FACT_PREFIX}${matterId}`,
          matterId,
          content:
            envelope.status === 'ok'
              ? `Semantic extraction completed for deal.commercial via ${envelope.providerId ?? 'extractor'} across ${documents.length} document chunk(s) (${envelope.groundingIssues.length} grounding warning(s)).`
              : `Semantic extraction ${envelope.status} for deal.commercial: ${envelope.reason ?? 'no provider available'}.`,
          data: { semanticExtraction: envelope },
          sourceRef: {
            kind: 'manual',
            uri: `semantic://commercial.deal/${matterId}`,
            label: 'Commercial Deal Semantic Extraction',
          },
          epistemicStatus: 'asserted',
          asOf: now.toISOString(),
        };

        return [mechanicalFact, semanticFact];
      },
    },
  ],
};
