import { z } from 'zod';
import type { Fact, UpsertClockInput, UpsertFactInput } from '@counsel-os/kernel';
import type { LawPack } from '../lawpack';
import {
  ExtractedNoticeWindowSchema,
  SemanticCitationSchema,
  type SemanticCitation,
  type SemanticDocumentInput,
} from '../semantic-extractor';
import {
  GroundingLedger,
  groundingReviewNote,
  issuesForDomain,
  quoteStatesHours,
} from './grounding';
import {
  addDaysIso,
  collectSemanticDocuments,
  computeNoticeDeadlineIso,
  dateAmbiguityClockMeta,
  daysBetweenIso,
  factFileLabel,
  normIdsByCitation,
  orderFactIds,
  resolveExtractedNoticeWindows,
  resolveGroundedDate,
  safeSlug,
  scanBracketsByFile,
  semanticAnalysisMissing,
  semanticAnalysisNotRunOutput,
  textDerivedClockMeta,
  toSemanticEnvelope,
  type ParsedDateResult,
  type StoredSemanticEnvelope,
} from './shared';

const RecordStatusSchema = z.enum([
  'executed',
  'mentioned_unconfirmed',
  'missing_or_negated',
  'not_found',
]);

const GroundedRecordAssessmentSchema = z.object({
  status: RecordStatusSchema.default('not_found'),
  summary: z.string().max(400).optional(),
  citation: SemanticCitationSchema.optional(),
});

const GroundedIssueItemSchema = z.object({
  description: z.string().trim().min(1).max(400),
  citation: SemanticCitationSchema,
});

export const CompanyAuditExtractionSchema = z.object({
  governance: z.object({
    charter: GroundedRecordAssessmentSchema,
    bylaws: GroundedRecordAssessmentSchema,
    boardConsents: GroundedRecordAssessmentSchema.extend({
      hasUnsignedConsent: z.boolean().default(false),
    }),
    capTable: GroundedRecordAssessmentSchema.extend({
      lastUpdatedRawDate: z.string().trim().max(80).optional(),
      isExplicitlyStale: z.boolean().default(false),
    }),
    filingStatus: z.object({
      isDelinquent: z.boolean().default(false),
      summary: z.string().max(400).optional(),
      citation: SemanticCitationSchema.optional(),
    }),
    missingSignedCopies: z.array(GroundedIssueItemSchema).default([]),
    filingDeadlines: z
      .array(
        z.object({
          rawDateText: z.string().trim().min(1).max(80),
          description: z.string().trim().min(1).max(300),
          citation: SemanticCitationSchema,
        }),
      )
      .default([]),
  }),
  ipChain: z.object({
    piiaStatus: z
      .enum([
        'executed_complete',
        'partial_coverage',
        'unexecuted_or_blank',
        'mentioned_unconfirmed',
        'missing_or_negated',
        'not_found',
      ])
      .default('not_found'),
    presentTenseGrant: z
      .enum(['present_tense', 'future_tense_only', 'not_stated'])
      .default('not_stated'),
    partialCoverageDetails: z.array(GroundedIssueItemSchema).default([]),
    missingSignatories: z.array(GroundedIssueItemSchema).default([]),
    priorInventionConflicts: z.array(GroundedIssueItemSchema).default([]),
    citations: z.array(SemanticCitationSchema).default([]),
  }),
  commercialContracts: z.object({
    contracts: z
      .array(
        z.object({
          factId: z.string().trim().min(1).max(160),
          sourceUri: z.string().trim().min(1).max(600),
          title: z.string().max(240).optional(),
          hasLiabilityCap: z.boolean().default(false),
          hasUncappedLiability: z.boolean().default(false),
          hasMfnOrExclusivity: z.boolean().default(false),
          hasChangeOfControlTrap: z.boolean().default(false),
          hasAutoRenewal: z.boolean().default(false),
          hasFixedTermOrNoAutoRenew: z.boolean().default(false),
          /** Each date has its own citation, and the quote must state the date. */
          expirationDates: z
            .array(
              z.object({
                rawDateText: z.string().trim().min(1).max(80),
                citation: SemanticCitationSchema,
              }),
            )
            .default([]),
          noticeWindows: z.array(ExtractedNoticeWindowSchema).default([]),
          unparsedRenewalNoticeClause: z.boolean().default(false),
          riskCitations: z.array(SemanticCitationSchema).default([]),
          termCitation: SemanticCitationSchema.optional(),
          liabilityCitation: SemanticCitationSchema.optional(),
        }),
      )
      .default([]),
  }),
  privacyDpa: z.object({
    dpa: GroundedRecordAssessmentSchema,
    subprocessorDisclosure: GroundedRecordAssessmentSchema,
    breachNotice: z.object({
      status: z
        .enum(['contractual_commitment', 'aspirational_or_policy_only', 'not_stated'])
        .default('not_stated'),
      hours: z.number().nonnegative().max(8760).nullable().optional(),
      citation: SemanticCitationSchema.optional(),
    }),
    aiTrainingExposure: z.object({
      permissiveTrainingOnCustomerData: z.boolean().default(false),
      citation: SemanticCitationSchema.optional(),
    }),
  }),
});
export type CompanyAuditExtraction = z.infer<typeof CompanyAuditExtractionSchema>;

const COMPANY_AUDIT_TASK_ID = 'audit.company.extract';
const COMPANY_SEMANTIC_FACT_PREFIX = 'fact:semantic:company.audit:';

const COMPANY_AUDIT_INSTRUCTIONS = [
  'Extract structured corporate legal audit findings across 4 pillars from the company data-room documents:',
  '1. Governance: Determine whether Charter/Certificate of Incorporation, Bylaws, Board Consents, and Capitalization Table are actually executed/adopted (NOT merely prescriptive/modal policy statements like "must be signed", NOT negated/missing/unlocated). Extract lastUpdatedRawDate for cap table, delinquent state/franchise filings, missing signed copies, and corporate filing due dates.',
  '2. PIIA & IP Chain-of-Title: Determine whether founders, employees, and contractors have complete executed PIIAs / IP assignments. Distinguish executed_complete vs partial_coverage (e.g. "3 of 7 signed"), unexecuted_or_blank forms, and present-tense ("hereby assigns") vs future-tense ("agrees to assign") assignment language. Identify missing signatories and prior-invention carve-out conflicts.',
  '3. Commercial Contracts: Classify ONLY true commercial agreements (MSA, SOW, NDA, vendor/customer/SaaS/license agreements — exclude PIIAs, charters, bylaws, board minutes, cap tables, standalone DPAs). Distinguish real uncapped/unlimited liability from negated protective clauses ("in no event shall either party have unlimited liability"). Extract MFN/exclusivity, change-of-control consent/termination traps, liability caps, auto-renewal status, expiration dates, and notice windows (distinguishing renewal_opt_out from other notices like breach cure or fee increases).',
  '4. Privacy & DPA: Determine executed DPA status, subprocessor disclosure/notice schedule, contractual vs aspirational security incident notification window in hours, and whether permissive AI model training on customer/personal data is allowed (distinguishing explicit prohibitions).',
  'Every positive claim, date, notice window, and risk MUST carry a verbatim `citation` copied from the provided documents.',
  'The quote of each date or number MUST contain that date or number. Give each contract expiration date its own citation from that contract.',
].join('\n');

const COMPANY_AUDIT_SCHEMA_DESC =
  '{ governance: { charter, bylaws, boardConsents: { status, hasUnsignedConsent, citation }, capTable: { status, lastUpdatedRawDate?, isExplicitlyStale, citation }, filingStatus: { isDelinquent, citation }, missingSignedCopies[], filingDeadlines[] }, ipChain: { piiaStatus, presentTenseGrant, partialCoverageDetails[], missingSignatories[], priorInventionConflicts[], citations[] }, commercialContracts: { contracts: [{ factId, sourceUri, hasLiabilityCap, hasUncappedLiability, hasMfnOrExclusivity, hasChangeOfControlTrap, hasAutoRenewal, hasFixedTermOrNoAutoRenew, expirationDates: [{ rawDateText, citation }], noticeWindows[], unparsedRenewalNoticeClause, riskCitations[], termCitation?, liabilityCitation? }] }, privacyDpa: { dpa, subprocessorDisclosure, breachNotice: { status, hours, citation }, aiTrainingExposure: { permissiveTrainingOnCustomerData, citation } } }';

/**
 * Deterministically validates verbatim quote grounding for every claim in `CompanyAuditExtraction`.
 * Ungrounded affirmative clearances are downgraded to `mentioned_unconfirmed` / `needsReview`,
 * and ungrounded dates/notice windows are rejected so Kernel Clocks never calendar hallucinated dates.
 */
function groundCompanyAuditExtraction(
  raw: CompanyAuditExtraction,
  documents: readonly SemanticDocumentInput[],
): { grounded: CompanyAuditExtraction; issues: string[] } {
  const ledger = new GroundingLedger(documents);

  const groundRecord = <T extends z.infer<typeof GroundedRecordAssessmentSchema>>(
    label: string,
    rec: T,
  ): T => {
    const verified = ledger.cite(label, rec.citation);
    if (rec.status === 'executed' && !verified) {
      ledger.reject(
        label,
        'affirmative "executed" status downgraded to "mentioned_unconfirmed" (missing verbatim grounded citation).',
      );
      return { ...rec, status: 'mentioned_unconfirmed', citation: undefined };
    }
    return { ...rec, citation: verified };
  };

  const groundedIpCitations = ledger.citeAll('ipChain.citation', raw.ipChain.citations);
  let piiaStatus = raw.ipChain.piiaStatus;
  let presentTenseGrant = raw.ipChain.presentTenseGrant;
  if (piiaStatus === 'executed_complete' && groundedIpCitations.length === 0) {
    ledger.reject('ipChain.piiaStatus', '"executed_complete" downgraded to "mentioned_unconfirmed" (no grounded verbatim citation).');
    piiaStatus = 'mentioned_unconfirmed';
  }
  if (presentTenseGrant === 'present_tense' && groundedIpCitations.length === 0) {
    ledger.reject('ipChain.presentTenseGrant', '"present_tense" downgraded to "not_stated" (no grounded verbatim citation).');
    presentTenseGrant = 'not_stated';
  }

  const docById = new Map(documents.map(d => [d.factId, d]));
  const groundedContracts: CompanyAuditExtraction['commercialContracts']['contracts'] = [];
  for (const c of raw.commercialContracts.contracts) {
    const doc =
      docById.get(c.factId) ??
      documents.find(d => d.sourceUri.toLowerCase() === c.sourceUri.toLowerCase());
    if (!doc) {
      ledger.reject('commercialContract', `skipped contract referencing unknown factId="${c.factId}" / sourceUri="${c.sourceUri}".`);
      continue;
    }
    // A claim about this contract needs a quote from this contract.
    const label = (field: string) => `commercialContract(${doc.label}).${field}`;
    const own = { sourceUri: doc.sourceUri };
    const verifiedTerm = ledger.cite(label('term'), c.termCitation, own);
    const verifiedLiability = ledger.cite(label('liability'), c.liabilityCitation, own);
    const notice = ledger.noticeWindows(label('noticeWindow'), c.noticeWindows, own);

    groundedContracts.push({
      ...c,
      factId: doc.factId,
      sourceUri: doc.sourceUri,
      hasLiabilityCap: c.hasLiabilityCap && Boolean(verifiedLiability),
      hasFixedTermOrNoAutoRenew: c.hasFixedTermOrNoAutoRenew && Boolean(verifiedTerm),
      expirationDates: ledger.datedItems(label('expirationDate'), c.expirationDates, own),
      noticeWindows: notice.windows,
      unparsedRenewalNoticeClause: c.unparsedRenewalNoticeClause || notice.unresolved,
      riskCitations: ledger.citeAll(label('risk'), c.riskCitations, own),
      termCitation: verifiedTerm,
      liabilityCitation: verifiedLiability,
    });
  }

  const verifiedBreachCitation = ledger.cite('privacyDpa.breachNotice', raw.privacyDpa.breachNotice.citation);
  let breachStatus = raw.privacyDpa.breachNotice.status;
  if (breachStatus === 'contractual_commitment' && !verifiedBreachCitation) {
    ledger.reject(
      'privacyDpa.breachNotice',
      '"contractual_commitment" downgraded to "aspirational_or_policy_only" (ungrounded citation).',
    );
    breachStatus = 'aspirational_or_policy_only';
  }

  const aiExposure = raw.privacyDpa.aiTrainingExposure;
  const verifiedAiCitation = ledger.cite('privacyDpa.aiTrainingExposure', aiExposure.citation);
  const capTable = groundRecord('governance.capTable', raw.governance.capTable);

  return {
    grounded: {
      governance: {
        charter: groundRecord('governance.charter', raw.governance.charter),
        bylaws: groundRecord('governance.bylaws', raw.governance.bylaws),
        boardConsents: groundRecord('governance.boardConsents', raw.governance.boardConsents),
        capTable: {
          ...capTable,
          lastUpdatedRawDate: ledger.date(
            'governance.capTable.lastUpdated',
            capTable.lastUpdatedRawDate,
            capTable.citation,
          ),
        },
        filingStatus: {
          ...raw.governance.filingStatus,
          citation: ledger.cite('governance.filingStatus', raw.governance.filingStatus.citation),
        },
        missingSignedCopies: ledger.citedItems(
          'governance.missingSignedCopies',
          raw.governance.missingSignedCopies,
        ),
        filingDeadlines: ledger.datedItems('governance.filingDeadline', raw.governance.filingDeadlines),
      },
      ipChain: {
        piiaStatus,
        presentTenseGrant,
        partialCoverageDetails: ledger.citedItems(
          'ipChain.partialCoverageDetails',
          raw.ipChain.partialCoverageDetails,
        ),
        missingSignatories: ledger.citedItems(
          'ipChain.missingSignatories',
          raw.ipChain.missingSignatories,
        ),
        priorInventionConflicts: ledger.citedItems(
          'ipChain.priorInventionConflicts',
          raw.ipChain.priorInventionConflicts,
        ),
        citations: groundedIpCitations,
      },
      commercialContracts: {
        contracts: groundedContracts,
      },
      privacyDpa: {
        dpa: groundRecord('privacyDpa.dpa', raw.privacyDpa.dpa),
        subprocessorDisclosure: groundRecord(
          'privacyDpa.subprocessorDisclosure',
          raw.privacyDpa.subprocessorDisclosure,
        ),
        breachNotice: {
          ...raw.privacyDpa.breachNotice,
          status: breachStatus,
          hours: ledger.number(
            'privacyDpa.breachNotice.hours',
            raw.privacyDpa.breachNotice.hours,
            verifiedBreachCitation,
            quoteStatesHours,
          ),
          citation: verifiedBreachCitation,
        },
        aiTrainingExposure: {
          permissiveTrainingOnCustomerData: ledger.risk(
            'privacyDpa.aiTrainingExposure',
            aiExposure.permissiveTrainingOnCustomerData,
            verifiedAiCitation,
          ),
          citation: verifiedAiCitation,
        },
      },
    },
    issues: ledger.issues,
  };
}

function getCompanySemanticEnvelope(
  facts: readonly Fact[],
): StoredSemanticEnvelope<CompanyAuditExtraction> | null {
  const sf = facts.find(f => f.id.startsWith(COMPANY_SEMANTIC_FACT_PREFIX));
  if (!sf?.data?.['semanticExtraction']) return null;
  return sf.data['semanticExtraction'] as StoredSemanticEnvelope<CompanyAuditExtraction>;
}

function sourceDocFacts(facts: readonly Fact[]): Fact[] {
  return facts.filter(f => !f.id.startsWith('fact:semantic:'));
}

function citedFactIdsOrAll(
  citations: ReadonlyArray<SemanticCitation | undefined>,
  allDocs: readonly Fact[],
  fallbackFacts: readonly Fact[],
): string[] {
  const known = new Set(allDocs.map(f => f.id));
  const ids = new Set<string>();
  for (const c of citations) {
    if (c?.factId && known.has(c.factId)) ids.add(c.factId);
  }
  if (ids.size > 0) return [...ids];
  const fallback = fallbackFacts.length > 0 ? fallbackFacts : allDocs;
  return fallback.map(f => f.id);
}

/**
 * K5 LawPack 1: `company.audit` (`audit.company` — Company Vault).
 *
 * Delegates legal reading, negation/carve-out interpretation, document classification,
 * and structured extraction with verbatim quotes to `SemanticExtractor`, while keeping
 * deterministic Kernel TypeScript strictly for calendar math (always `dateConfirmed: false`),
 * bracket scanning, grounding verification, honest `not_run` coverage, provenance, and L2 gates.
 */
export const COMPANY_AUDIT_LAWPACK: LawPack = {
  id: 'company.audit',
  version: '2.0.0',
  name: 'Company Legal & Diligence Audit LawPack',
  description:
    'Automated corporate legal audit using SemanticExtractor for grounded legal reading across governance, PIIA/IP chain-of-title, commercial contracts, and privacy/DPA, paired with deterministic Kernel calendar math, bracket checks, and L2 gates.',
  domain: 'corporate_audit',

  normSources: [
    {
      id: 'ns-company-audit-baseline',
      name: 'Company Governance, IP, Commercial & Privacy Audit Baseline',
      jurisdiction: 'US-GEN',
      hierarchy: 'policy',
      staticNorms: [
        {
          id: 'norm:co-audit:gov-01',
          title: 'Corporate Governance & Recordkeeping Hygiene',
          jurisdiction: 'US-DE',
          hierarchy: 'bylaw',
          citation: 'CORP-GOV-01',
          summary:
            'Company data room must contain executed charter/certificate of incorporation, bylaws, board/stockholder consents, current capitalization records, and timely annual state/franchise filings.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://company.audit/CORP-GOV-01',
            label: 'CORP-GOV-01 Governance Hygiene Standard',
          },
        },
        {
          id: 'norm:co-audit:ip-02',
          title: 'PIIA & IP Chain-of-Title Integrity',
          jurisdiction: 'US-GEN',
          hierarchy: 'policy',
          citation: 'CORP-IP-02',
          summary:
            'Every founder, employee, and technical contractor contributing IP must execute a PIIA or IP Assignment using present-tense assignment ("hereby assigns") with no unresolved prior-invention conflicts.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://company.audit/CORP-IP-02',
            label: 'CORP-IP-02 IP Chain-of-Title Standard',
          },
        },
        {
          id: 'norm:co-audit:com-03',
          title: 'Commercial Contract Red Flags & Renewal Tracking',
          jurisdiction: 'US-GEN',
          hierarchy: 'playbook',
          citation: 'CORP-COM-03',
          summary:
            'Material commercial contracts must bound general liability, avoid unapproved MFN/exclusivity or change-of-control termination traps, eliminate unresolved drafting brackets, and calendar renewal opt-out clocks.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://company.audit/CORP-COM-03',
            label: 'CORP-COM-03 Commercial Contract Risk Standard',
          },
        },
        {
          id: 'norm:co-audit:priv-04',
          title: 'Baseline Privacy, DPA & AI Data Governance',
          jurisdiction: 'US-EU',
          hierarchy: 'regulation',
          citation: 'CORP-PRIV-04',
          summary:
            'Processing personal or customer data requires an executed Data Processing Addendum (DPA), subprocessor disclosure, security incident notification within 72 hours, and restrictions on unauthorized AI model training or data sales.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://company.audit/CORP-PRIV-04',
            label: 'CORP-PRIV-04 Privacy & DPA Standard',
          },
        },
      ],
    },
  ],

  clockRules: [
    {
      id: 'clk-co-contract-renewal',
      name: 'Commercial Contract Renewal Opt-Out Deadline',
      description: 'Deterministically computes advance non-renewal opt-out deadlines from grounded extracted contract expiration dates and notice windows.',
      triggerEvent: 'Commercial contract expiration / auto-renewal date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:co-audit:com-03',
      evaluate({ matterId, facts }) {
        const envelope = getCompanySemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const contract of envelope.data.commercialContracts.contracts) {
          const sourceFact = factById.get(contract.factId);
          if (!sourceFact) continue;
          const byIso = new Map<string, ParsedDateResult>();
          for (const d of contract.expirationDates) {
            const parsed = resolveGroundedDate(d.rawDateText, d.citation.quote);
            if (!parsed) continue;
            const prev = byIso.get(parsed.iso);
            if (!prev || (!prev.ambiguous && parsed.ambiguous)) {
              byIso.set(parsed.iso, parsed);
            }
          }
          const parsedDates = [...byIso.values()].sort((a, b) => a.iso.localeCompare(b.iso));
          if (parsedDates.length === 0) continue;

          const notice = resolveExtractedNoticeWindows(contract.noticeWindows, 30, {
            unparsedNoticeClause: contract.unparsedRenewalNoticeClause,
          });
          const slug = safeSlug(factFileLabel(sourceFact), 20);

          for (const parsedExp of parsedDates) {
            const exp = parsedExp.iso;
            const computed = computeNoticeDeadlineIso(exp, notice);
            if (!computed) continue;
            const { deadline, effectiveDays: noticeDays } = computed;
            const id = `clk:${matterId}:co-renewal:${slug}:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const extraNotes = [notice.reason, parsedExp.warning].filter((s): s is string => Boolean(s));
            clocks.push({
              id,
              matterId,
              triggerEvent: `Contract renewal opt-out (${noticeDays}d before ${exp}) — ${factFileLabel(sourceFact)}`,
              governingNormId: 'norm:co-audit:com-03',
              jurisdiction: 'US-GEN',
              computedDeadline: deadline,
              consequenceSeverity: 'auto_renew',
              status: 'open',
              description: `Advance non-renewal notice due ${noticeDays} days prior to ${exp} (from ${sourceFact.sourceRef.uri})${extraNotes.length > 0 ? ` — ${extraNotes.join(' ')}` : ' — confirm this date'}.`,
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
                ...dateAmbiguityClockMeta(parsedExp),
                sourceFactId: sourceFact.id,
              }),
            });
          }
        }
        return clocks;
      },
    },
    {
      id: 'clk-co-corporate-filing',
      name: 'Corporate Annual Report & Franchise Tax Filing Deadline',
      description: 'Deterministically computes 15-day advance compliance reminders before grounded corporate filing due dates.',
      triggerEvent: 'Annual report / franchise tax / corporate qualification filing due date',
      offsetDays: -15,
      jurisdiction: 'US-DE',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:co-audit:gov-01',
      evaluate({ matterId, facts }) {
        const envelope = getCompanySemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const item of envelope.data.governance.filingDeadlines) {
          const parsedDue = resolveGroundedDate(item.rawDateText, item.citation.quote);
          if (!parsedDue) continue;
          const due = parsedDue.iso;
          const sourceFact = factById.get(item.citation.factId);
          if (!sourceFact) continue;
          const reminder = addDaysIso(due, -15) ?? due;
          const slug = safeSlug(factFileLabel(sourceFact), 20);
          const id = `clk:${matterId}:co-filing:${slug}:${reminder}`;
          if (seen.has(id)) continue;
          seen.add(id);
          clocks.push({
            id,
            matterId,
            triggerEvent: `Corporate filing preparation (15d before ${due}) — ${factFileLabel(sourceFact)}`,
            governingNormId: 'norm:co-audit:gov-01',
            jurisdiction: 'US-DE',
            computedDeadline: reminder,
            consequenceSeverity: 'penalty',
            status: 'open',
            description: `${item.description} (due ${due}; 15-day prep clock derived from ${sourceFact.sourceRef.uri})${parsedDue.warning ? ` — ${parsedDue.warning}` : ' — confirm this date.'}`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              dueDate: due,
              ...dateAmbiguityClockMeta(parsedDue),
              sourceFactId: sourceFact.id,
              citationQuote: item.citation.quote,
            }),
          });
        }
        return clocks;
      },
    },
  ],

  deterministicVerifiers: [
    {
      id: 'verify-co-governance-hygiene',
      name: 'Corporate Governance Hygiene Verifier',
      description:
        'Evaluates grounded corporate governance records (charter, bylaws, board consents, cap table currency, state filings) and linked filing Clocks.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan', 'gen-co-remediation-consents'],
      citedEvidence: facts => getCompanySemanticEnvelope(facts)?.data?.governance,
      run({ facts, norms, clocks, now }) {
        const normIds = normIdsByCitation(norms, ['CORP-GOV-01']);
        const docFacts = sourceDocFacts(facts);
        const filingClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-co-corporate-filing');
        const filingClockIds = filingClocks.map(c => c.id);
        const envelope = getCompanySemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Corporate Governance Semantic Analysis Not Run',
            normCitation: 'CORP-GOV-01',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
            clockIds: filingClockIds,
          });
        }

        const gov = envelope.data.governance;
        const factIds = citedFactIdsOrAll(
          [
            gov.charter.citation,
            gov.bylaws.citation,
            gov.boardConsents.citation,
            gov.capTable.citation,
            gov.filingStatus.citation,
            ...gov.missingSignedCopies.map(i => i.citation),
            ...gov.filingDeadlines.map(i => i.citation),
          ],
          facts,
          docFacts,
        );

        // Deterministic cap-table staleness math (> 365 days or explicit stale flag)
        const nowIso = now.toISOString().slice(0, 10);
        let staleCapTableReason: string | null = null;
        let ambiguousCapTableUnconfirmed: string | null = null;
        const ambiguousDates: Array<{
          field: string;
          raw: string;
          candidates: string[];
          warning: string;
        }> = [];
        if (gov.capTable.isExplicitlyStale) {
          staleCapTableReason = 'Capitalization table is marked outdated or unreconciled';
        } else if (gov.capTable.lastUpdatedRawDate) {
          const parsed = resolveGroundedDate(
            gov.capTable.lastUpdatedRawDate,
            gov.capTable.citation?.quote,
          );
          if (parsed) {
            if (parsed.ambiguous) {
              ambiguousDates.push({
                field: 'capTable.lastUpdatedRawDate',
                raw: parsed.raw,
                candidates: parsed.candidates,
                warning:
                  parsed.warning ??
                  `Ambiguous numeric slash date "${parsed.raw}" could be ${parsed.candidates.join(' or ')} — confirm this date manually.`,
              });
              const staleFlags = parsed.candidates.map(iso => {
                const ageDays = daysBetweenIso(iso, nowIso);
                return ageDays !== null && ageDays > 365;
              });
              if (staleFlags.every(Boolean)) {
                staleCapTableReason = `Capitalization table appears stale (last updated "${parsed.raw}": ${parsed.candidates.join(' or ')}) — current reconciliation required`;
              } else {
                ambiguousCapTableUnconfirmed = `capitalization table last-updated date "${parsed.raw}" is ambiguous (${parsed.candidates.join(' or ')}) — confirm exact date to verify whether reconciliation is stale (> 365 days)`;
              }
            } else {
              const ageDays = daysBetweenIso(parsed.iso, nowIso);
              if (ageDays !== null && ageDays > 365) {
                staleCapTableReason = `Capitalization table appears stale (last updated ${parsed.iso}) — current reconciliation required`;
              }
            }
          } else if (/^\d{4}$/.test(gov.capTable.lastUpdatedRawDate.trim())) {
            const year = Number(gov.capTable.lastUpdatedRawDate.trim());
            if (now.getUTCFullYear() - year >= 2) {
              staleCapTableReason = `Capitalization table appears stale (last updated ${year}) — current reconciliation required`;
            }
          }
        }

        const gaps: string[] = [];
        const unconfirmed: string[] = [];
        if (ambiguousCapTableUnconfirmed) {
          unconfirmed.push(ambiguousCapTableUnconfirmed);
        }

        if (gov.charter.status === 'not_found' || gov.charter.status === 'missing_or_negated') {
          gaps.push('Missing or unlocated charter / certificate of incorporation');
        } else if (gov.charter.status === 'mentioned_unconfirmed') {
          unconfirmed.push('charter / certificate of incorporation execution/filing status');
        }

        if (gov.bylaws.status === 'not_found' || gov.bylaws.status === 'missing_or_negated') {
          gaps.push('Missing, unadopted, or unlocated corporate bylaws');
        } else if (gov.bylaws.status === 'mentioned_unconfirmed') {
          unconfirmed.push('bylaws adoption status');
        }

        if (gov.boardConsents.status === 'not_found' || gov.boardConsents.status === 'missing_or_negated') {
          gaps.push('Missing board organizational/ratification consents or minutes');
        } else if (gov.boardConsents.status === 'mentioned_unconfirmed') {
          unconfirmed.push('board consent/minutes execution status');
        }

        if (gov.capTable.status === 'not_found' || gov.capTable.status === 'missing_or_negated') {
          gaps.push('Missing capitalization table / stock ledger');
        } else if (staleCapTableReason) {
          gaps.push(staleCapTableReason);
        } else if (gov.capTable.status === 'mentioned_unconfirmed') {
          unconfirmed.push('capitalization table reconciliation status');
        }

        if (gov.missingSignedCopies.length > 0) {
          gaps.push(`Unlocated signed governance copy: ${gov.missingSignedCopies.map(i => i.description).join('; ')}`);
        }
        if (gov.boardConsents.hasUnsignedConsent) {
          gaps.push('Unsigned or unratified board/stockholder consent detected');
        }
        if (gov.filingStatus.isDelinquent) {
          gaps.push(gov.filingStatus.summary || 'Delinquent franchise tax or annual report status detected');
        }

        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'governance.'));
        if (reviewNote) unconfirmed.push(reviewNote);

        const hasCharter = gov.charter.status === 'executed';
        const hasBylaws = gov.bylaws.status === 'executed';
        const hasBoardConsent = gov.boardConsents.status === 'executed';
        const hasCapTable = gov.capTable.status === 'executed' && staleCapTableReason === null;

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity:
              gov.filingStatus.isDelinquent ||
              gov.boardConsents.hasUnsignedConsent ||
              gov.charter.status === 'not_found' ||
              gov.charter.status === 'missing_or_negated'
                ? 'high'
                : 'medium',
            title: 'Corporate Governance Hygiene Gaps Detected',
            summary: `${gaps.length} governance issue(s) identified under CORP-GOV-01: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            clockIds: filingClockIds,
            evidence: {
              hasCharter,
              hasBylaws,
              hasBoardConsent,
              hasCapTable,
              staleCapTableReason,
              hasUnsignedConsent: gov.boardConsents.hasUnsignedConsent,
              hasDelinquentFiling: gov.filingStatus.isDelinquent,
              gaps,
              unconfirmed,
              ...(ambiguousDates.length > 0 ? { ambiguousDates } : {}),
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (unconfirmed.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Corporate Governance Execution Unconfirmed',
            summary: `Governance records or values do not have complete grounded evidence under CORP-GOV-01: confirm ${unconfirmed.join('; ')}.`,
            factIds,
            normIds,
            clockIds: filingClockIds,
            evidence: {
              hasCharter,
              hasBylaws,
              hasBoardConsent,
              hasCapTable,
              unconfirmed,
              ...(ambiguousDates.length > 0 ? { ambiguousDates } : {}),
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Corporate Governance Records Found — Confirm Originals',
          summary:
            `Charter, bylaws, board consents, and capitalization records have verbatim citations under CORP-GOV-01 — confirm executed originals${gov.filingStatus.citation ? '' : ' and state filing standing'} at L2 review.`,
          factIds,
          normIds,
          clockIds: filingClockIds,
          evidence: {
            hasCharter,
            hasBylaws,
            hasBoardConsent,
            hasCapTable,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-co-piia-ip-chain',
      name: 'PIIA & IP Chain-of-Title Verifier',
      description:
        'Evaluates grounded founder, employee, and contractor PIIA / IP Assignment execution, present-tense grant language, and prior-invention carve-outs.',
      severity: 'critical',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan', 'gen-co-ip-assignment-pack'],
      citedEvidence: facts => getCompanySemanticEnvelope(facts)?.data?.ipChain,
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['CORP-IP-02']);
        const docFacts = sourceDocFacts(facts);
        const envelope = getCompanySemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'PIIA & IP Chain Semantic Analysis Not Run',
            normCitation: 'CORP-IP-02',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
          });
        }

        const ip = envelope.data.ipChain;
        const factIds = citedFactIdsOrAll(
          [
            ...ip.citations,
            ...ip.partialCoverageDetails.map(i => i.citation),
            ...ip.missingSignatories.map(i => i.citation),
            ...ip.priorInventionConflicts.map(i => i.citation),
          ],
          facts,
          docFacts,
        );

        const gaps: string[] = [];
        if (ip.piiaStatus === 'partial_coverage' || ip.partialCoverageDetails.length > 0) {
          const detail =
            ip.partialCoverageDetails.length > 0
              ? ` (${ip.partialCoverageDetails.map(i => i.description).join('; ')})`
              : '';
          gaps.push(`Incomplete PIIA / IP assignment signatory coverage${detail}`);
        }
        if (ip.piiaStatus === 'unexecuted_or_blank') {
          gaps.push('Blank template or unexecuted PIIA / IP assignment form found — no executed signature evidence');
        }
        if (ip.piiaStatus === 'not_found' || ip.piiaStatus === 'missing_or_negated') {
          gaps.push('No executed PIIA or IP assignment records located in data room');
        }
        if (ip.missingSignatories.length > 0) {
          gaps.push(`Missing or unsigned founder/employee/contractor PIIA: ${ip.missingSignatories.map(i => i.description).join('; ')}`);
        }
        if (ip.presentTenseGrant === 'future_tense_only') {
          gaps.push('Assignment clause uses future-tense ("agrees to assign") instead of present-tense ("hereby assigns")');
        }
        if (ip.priorInventionConflicts.length > 0) {
          gaps.push(`Unresolved prior-inventions carve-out conflict: ${ip.priorInventionConflicts.map(i => i.description).join('; ')}`);
        }

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: 'critical',
            title: 'IP Chain-of-Title / PIIA Break Detected',
            summary: `${gaps.length} IP chain-of-title gap(s) under CORP-IP-02: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              piiaStatus: ip.piiaStatus,
              presentTenseGrant: ip.presentTenseGrant,
              missingSignatoryCount: ip.missingSignatories.length,
              priorInventionConflictCount: ip.priorInventionConflicts.length,
              gaps,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (ip.piiaStatus === 'mentioned_unconfirmed') {
          return {
            passed: false,
            status: 'warn',
            severity: 'high',
            title: 'PIIA / IP Assignment Execution Unconfirmed',
            summary:
              'PIIA / IP assignment language was mentioned without grounded affirmative execution evidence under CORP-IP-02.',
            factIds,
            normIds,
            evidence: {
              piiaStatus: ip.piiaStatus,
              presentTenseGrant: ip.presentTenseGrant,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'ipChain.'));
        if (reviewNote) {
          return {
            passed: false,
            status: 'warn',
            severity: 'high',
            title: 'PIIA / IP Assignment Evidence Needs Review',
            summary: `PIIA records were found under CORP-IP-02, but ${reviewNote}.`,
            factIds,
            normIds,
            evidence: {
              piiaStatus: ip.piiaStatus,
              presentTenseGrant: ip.presentTenseGrant,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (ip.presentTenseGrant !== 'present_tense') {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Confirm Present-Tense IP Assignment Language',
            summary:
              'PIIA records found, but explicit present-tense "hereby assigns" phrasing was not confirmed in grounded text (CORP-IP-02).',
            factIds,
            normIds,
            evidence: {
              piiaStatus: ip.piiaStatus,
              presentTenseGrant: ip.presentTenseGrant,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'PIIA & IP Assignment Prose Found — Confirm Complete Roster',
          summary:
            'PIIA/IP assignment records with present-tense language verified with verbatim citations under CORP-IP-02 — confirm executed originals cover 100% of founders, employees, and contractors at L2 review.',
          factIds,
          normIds,
          evidence: {
            piiaStatus: ip.piiaStatus,
            presentTenseGrant: ip.presentTenseGrant,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-co-commercial-contracts',
      name: 'Commercial Contract Red Flags & Renewal Verifier',
      description:
        'Combines deterministic bracket scanning and renewal Clock verification with grounded semantic commercial risk extraction.',
      severity: 'high',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan'],
      citedEvidence: facts => getCompanySemanticEnvelope(facts)?.data?.commercialContracts,
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['CORP-COM-03']);
        const docFacts = sourceDocFacts(facts);
        const renewalClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-co-contract-renewal');
        const renewalClockIds = renewalClocks.map(c => c.id);
        const envelope = getCompanySemanticEnvelope(facts);

        // Deterministic mechanical check: bracket scanning ALWAYS runs even when no LLM is configured.
        const bracketedFiles = scanBracketsByFile(docFacts);
        const allDocsBracketCount = bracketedFiles.reduce((sum, b) => sum + b.count, 0);
        const bracketedFactIds = bracketedFiles.flatMap(b => b.factIds);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          if (allDocsBracketCount > 0) {
            return {
              passed: false,
              status: 'fail',
              severity: 'medium',
              title: 'Unresolved Drafting Brackets Detected (Semantic Contract Review Not Run)',
              summary: `Deterministic bracket scanner found ${allDocsBracketCount} unresolved drafting [bracket(s)] under CORP-COM-03; semantic commercial risk analysis did not run (${envelope?.reason ?? 'no allowed LLM provider configured'}).`,
              factIds: bracketedFactIds.length > 0 ? bracketedFactIds : docFacts.map(f => f.id),
              normIds,
              clockIds: renewalClockIds,
              evidence: {
                bracketCount: allDocsBracketCount,
                semanticAnalysisStatus: envelope?.status === 'error' ? 'semantic_analysis_error' : 'semantic_analysis_not_run',
                semanticNotRunReason: envelope?.reason,
              },
            };
          }
          return semanticAnalysisNotRunOutput({
            title: 'Commercial Contract Semantic Analysis Not Run',
            normCitation: 'CORP-COM-03',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
            clockIds: renewalClockIds,
            extraEvidence: { bracketCount: 0 },
          });
        }

        const contracts = envelope.data.commercialContracts.contracts;
        const factById = new Map(facts.map(f => [f.id, f]));
        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'commercialContract'));

        // The model selects the contracts, but it cannot remove a mechanical result. A bracket in any
        // part of a contract file is a red flag, and a bracket in any other file needs review.
        const contractUris = new Set(
          contracts.map(c => factById.get(c.factId)?.sourceRef.uri).filter(uri => uri !== undefined),
        );
        const bracketCount = bracketedFiles
          .filter(b => contractUris.has(b.sourceUri))
          .reduce((sum, b) => sum + b.count, 0);
        const otherBracketedFiles = bracketedFiles.filter(b => !contractUris.has(b.sourceUri));
        const otherBracketNote =
          otherBracketedFiles.length > 0
            ? `Unresolved drafting [bracket(s)] in file(s) not classified as contracts: ${otherBracketedFiles
                .map(b => `${b.file} (${b.count})`)
                .join(', ')}`
            : '';
        const bracketEvidence = {
          bracketCount,
          otherFileBracketCount: allDocsBracketCount - bracketCount,
          bracketedFiles: bracketedFiles.map(({ sourceUri, count }) => ({ sourceUri, count })),
        };

        if (contracts.length === 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'No Commercial Contracts Located for Review',
            summary: `No material commercial agreement documents were identified in the data room under CORP-COM-03.${otherBracketNote ? ` ${otherBracketNote}.` : ''}${reviewNote ? ` ${reviewNote}.` : ''}`,
            factIds: orderFactIds(docFacts.map(f => f.id), bracketedFactIds),
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              commercialContractCount: 0,
              renewalClockCount: renewalClockIds.length,
              ...bracketEvidence,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        const scopedFactIds = [
          ...new Set([...bracketedFactIds, ...contracts.map(c => c.factId).filter(id => factById.has(id))]),
        ];
        const redFlags: string[] = [];
        const reviewWarnings: string[] = [];
        let hasUncapped = false;
        let hasMfnOrExclusivity = false;
        let hasCocTrap = false;
        const missingRenewalClockFiles: string[] = [];
        const incompleteCommercialFiles: string[] = [];

        for (const c of contracts) {
          const f = factById.get(c.factId);
          if (!f) continue;
          const fileLabel = factFileLabel(f);

          if (c.hasUncappedLiability) hasUncapped = true;
          if (c.hasMfnOrExclusivity) hasMfnOrExclusivity = true;
          if (c.hasChangeOfControlTrap) hasCocTrap = true;

          // Per-contract auto-renewal Clock verification (deterministic)
          const factClocks = renewalClocks.filter(clk => clk.metadata?.['sourceFactId'] === f.id);
          if (c.hasAutoRenewal && factClocks.length === 0) {
            missingRenewalClockFiles.push(fileLabel);
          }
          for (const clk of factClocks) {
            if (clk.metadata?.['noticeWindowNeedsReview'] === true) {
              const reason =
                typeof clk.metadata?.['noticeWindowReason'] === 'string'
                  ? clk.metadata['noticeWindowReason']
                  : 'Renewal notice window requires manual verification';
              reviewWarnings.push(`${fileLabel}: ${reason}`);
            }
          }

          const hasTermOrExpiration = factClocks.length > 0 || c.hasFixedTermOrNoAutoRenew;
          if (!c.hasLiabilityCap || !hasTermOrExpiration) {
            const missingParts: string[] = [];
            if (!c.hasLiabilityCap) missingParts.push('liability cap');
            if (!hasTermOrExpiration) missingParts.push('term/expiration clock');
            incompleteCommercialFiles.push(`${fileLabel} (missing ${missingParts.join(' & ')})`);
          }
        }

        if (otherBracketNote) reviewWarnings.push(otherBracketNote);
        if (reviewNote) reviewWarnings.push(reviewNote);

        const missingRenewalClock = missingRenewalClockFiles.length > 0;
        if (hasUncapped) redFlags.push('Uncapped / unlimited general liability detected');
        if (hasMfnOrExclusivity) redFlags.push('MFN pricing or exclusivity restriction detected');
        if (hasCocTrap) redFlags.push('Change-of-control consent/termination blocker detected');
        if (bracketCount > 0) redFlags.push(`${bracketCount} unresolved drafting [bracket(s)] detected`);
        if (missingRenewalClock) {
          redFlags.push(
            `Auto-renewal clause without parseable expiration/opt-out Clock in ${missingRenewalClockFiles.join(', ')}`,
          );
        }

        if (redFlags.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: hasUncapped || hasMfnOrExclusivity || hasCocTrap ? 'high' : 'medium',
            title: 'Commercial Contract Red Flags Identified',
            summary: `${redFlags.length} commercial risk(s) under CORP-COM-03: ${redFlags.join('; ')}.${otherBracketNote ? ` ${otherBracketNote}.` : ''}`,
            factIds: scopedFactIds.length > 0 ? scopedFactIds : docFacts.map(f => f.id),
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              hasUncapped,
              hasMfnOrExclusivity,
              hasCocTrap,
              ...bracketEvidence,
              missingRenewalClock,
              missingRenewalClockFiles,
              redFlags,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (reviewWarnings.length > 0 || incompleteCommercialFiles.length > 0) {
          const allWarnings = [
            ...reviewWarnings,
            ...(incompleteCommercialFiles.length > 0
              ? [`Unconfirmed material commercial terms in ${incompleteCommercialFiles.join('; ')}`]
              : []),
          ];
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Commercial Contract Terms Require Review',
            summary: `${allWarnings.length} commercial review warning(s) under CORP-COM-03: ${allWarnings.join('; ')}.`,
            factIds: scopedFactIds.length > 0 ? scopedFactIds : docFacts.map(f => f.id),
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              renewalClockCount: renewalClockIds.length,
              ...bracketEvidence,
              reviewWarnings,
              incompleteCommercialFiles,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Commercial Contract Terms Found — Confirm Portfolio',
          summary: `Reviewed ${contracts.length} commercial agreement(s) with grounded liability cap language and ${renewalClockIds.length} renewal clock(s) under CORP-COM-03 — confirm complete executed terms at L2 review.`,
          factIds: scopedFactIds.length > 0 ? scopedFactIds : docFacts.map(f => f.id),
          normIds,
          clockIds: renewalClockIds,
          evidence: {
            commercialContractCount: contracts.length,
            renewalClockCount: renewalClockIds.length,
            ...bracketEvidence,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-co-privacy-dpa',
      name: 'Privacy & DPA Baseline Verifier',
      description:
        'Evaluates grounded DPA execution, subprocessor disclosure, <=72h incident notice commitment, and unauthorized AI training restrictions.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan'],
      citedEvidence: facts => getCompanySemanticEnvelope(facts)?.data?.privacyDpa,
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['CORP-PRIV-04']);
        const docFacts = sourceDocFacts(facts);
        const envelope = getCompanySemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Privacy & DPA Semantic Analysis Not Run',
            normCitation: 'CORP-PRIV-04',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
          });
        }

        const priv = envelope.data.privacyDpa;
        const factIds = citedFactIdsOrAll(
          [
            priv.dpa.citation,
            priv.subprocessorDisclosure.citation,
            priv.breachNotice.citation,
            priv.aiTrainingExposure.citation,
          ],
          facts,
          docFacts,
        );

        const gaps: string[] = [];
        const unconfirmed: string[] = [];

        const hasMissingDpaFlag =
          priv.dpa.status === 'missing_or_negated' || priv.dpa.status === 'not_found';
        if (hasMissingDpaFlag) {
          gaps.push('Missing or unexecuted Data Processing Addendum (DPA)');
        } else if (priv.dpa.status === 'mentioned_unconfirmed') {
          unconfirmed.push('DPA execution status (mentioned without executed/signed confirmation)');
        }

        if (
          priv.subprocessorDisclosure.status === 'missing_or_negated' ||
          priv.subprocessorDisclosure.status === 'not_found'
        ) {
          gaps.push('No subprocessor disclosure/notice schedule found');
        } else if (priv.subprocessorDisclosure.status === 'mentioned_unconfirmed') {
          unconfirmed.push('subprocessor disclosure/notice schedule');
        }

        // Deterministic numerical threshold check: <= 72 hours
        const breachHours = priv.breachNotice.hours ?? null;
        const hasSlowBreachNotice = breachHours !== null && breachHours > 72;
        const hasAffirmed72hBreach =
          priv.breachNotice.status === 'contractual_commitment' &&
          breachHours !== null &&
          breachHours <= 72;
        const hasAspirational72hBreach =
          priv.breachNotice.status === 'aspirational_or_policy_only' &&
          breachHours !== null &&
          breachHours <= 72;

        if (hasSlowBreachNotice) {
          gaps.push(`Security incident notification window (${breachHours}h) exceeds 72-hour baseline`);
        } else if (!hasAffirmed72hBreach && hasAspirational72hBreach) {
          unconfirmed.push('contractual <= 72-hour breach notice commitment (only aspirational/policy target found)');
        } else if (
          breachHours === null &&
          priv.breachNotice.status !== 'not_stated' &&
          issuesForDomain(envelope.groundingIssues, 'privacyDpa.breachNotice').length > 0
        ) {
          unconfirmed.push('contractual <= 72-hour breach notice commitment (the extracted window is not in its cited quote)');
        } else if (!hasAffirmed72hBreach) {
          gaps.push('Missing explicit <= 72-hour contractual security incident notification commitment');
        }

        const hasAiTrainingExposure = priv.aiTrainingExposure.permissiveTrainingOnCustomerData;
        if (hasAiTrainingExposure) {
          gaps.push('Permissive AI model training clause on customer/personal data detected');
        } else if (!priv.aiTrainingExposure.citation) {
          unconfirmed.push('AI model training restriction (no grounded quote found)');
        }
        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'privacyDpa.'));
        if (reviewNote) unconfirmed.push(reviewNote);

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: hasMissingDpaFlag || hasAiTrainingExposure ? 'high' : 'medium',
            title: 'Privacy & DPA Compliance Gaps Detected',
            summary: `${gaps.length} privacy/DPA gap(s) under CORP-PRIV-04: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              hasDpa: priv.dpa.status === 'executed',
              hasSubprocessorPolicy: priv.subprocessorDisclosure.status === 'executed',
              has72hBreachNotice: hasAffirmed72hBreach,
              breachHours,
              hasSlowBreachNotice,
              hasAiTrainingExposure,
              gaps,
              unconfirmed,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        if (unconfirmed.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Privacy & DPA Execution Unconfirmed',
            summary: `Privacy/DPA references require confirmation under CORP-PRIV-04: ${unconfirmed.join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              hasDpa: priv.dpa.status === 'executed',
              hasSubprocessorPolicy: priv.subprocessorDisclosure.status === 'executed',
              has72hBreachNotice: hasAffirmed72hBreach,
              breachHours,
              unconfirmed,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Privacy & DPA Terms Found — Confirm Executed Copies',
          summary:
            'DPA, subprocessor schedule, <= 72-hour contractual incident notification, and AI data restrictions verified with verbatim citations under CORP-PRIV-04 — confirm executed originals at L2 review.',
          factIds,
          normIds,
          evidence: {
            hasDpa: true,
            hasSubprocessorPolicy: true,
            has72hBreachNotice: true,
            breachHours,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },
  ],

  artifactGenerators: [
    {
      id: 'gen-co-audit-remediation-plan',
      name: 'Company Audit Remediation Plan Generator',
      description: 'Drafts a prioritized corporate audit remediation roadmap citing every failed/warned verifier, fact, norm, and clock.',
      artifactKind: 'memo',
      actKind: 'company_audit_remediation_plan',
      generate({ runId, matterId, actor, norms, clocks, verifierResults }) {
        const gaps = verifierResults.filter(
          v =>
            (v.output.status === 'fail' || v.output.status === 'warn') &&
            v.output.evidence?.['proseConfirmOnly'] !== true &&
            !semanticAnalysisMissing(v.output),
        );
        if (gaps.length === 0) return null;

        const normMap = new Map(norms.map(n => [n.id, n]));
        const lines: string[] = [
          `# Company Legal Audit Remediation Plan — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          `- **Open Audit Gaps:** ${gaps.length}`,
          `- **Tracked Clocks:** ${clocks.length}`,
          '',
          '## Prioritized Remediation Actions',
          '',
        ];

        for (const g of gaps) {
          const citations = g.output.normIds.map(id => normMap.get(id)?.citation ?? id).join(', ');
          lines.push(`### ${g.output.title} [${g.output.status.toUpperCase()} / ${(g.output.severity ?? g.verifier.severity).toUpperCase()}]`);
          lines.push(`- **Verifier:** \`${g.verifier.id}\``);
          lines.push(`- **Governing Norm(s):** ${citations || 'none'}`);
          lines.push(`- **Evidence Facts:** ${g.output.factIds.join(', ') || 'none'}`);
          lines.push(`- **Summary:** ${g.output.summary}`);
          if (g.verifier.id === 'verify-co-governance-hygiene') {
            lines.push('- **Remediation Step:** Assemble missing charter/bylaws/cap-table records, execute the Omnibus Board Ratification Consent, and cure any past-due state/franchise filings.');
          } else if (g.verifier.id === 'verify-co-piia-ip-chain') {
            lines.push('- **Remediation Step:** Execute Confirmatory IP Assignment & PIIA agreements with present-tense "hereby assigns" language for all uncovered founders, employees, and contractors.');
          } else if (g.verifier.id === 'verify-co-commercial-contracts') {
            lines.push('- **Remediation Step:** Issue targeted contract amendments to cap general liability at 12 months fees, remove MFN/exclusivity or CoC traps, resolve open brackets, and calendar opt-out notices.');
          } else if (g.verifier.id === 'verify-co-privacy-dpa') {
            lines.push('- **Remediation Step:** Execute standard DPA incorporating <= 72-hour breach notice, published subprocessor list, and explicit prohibition on AI model training with customer data.');
          }
          lines.push('');
        }

        if (clocks.length > 0) {
          lines.push('## Tracked Kernel Clocks', '');
          for (const clk of clocks) {
            lines.push(`- **${clk.computedDeadline}** (${clk.consequenceSeverity}): ${clk.triggerEvent}`);
          }
          lines.push('');
        }

        return {
          fileName: 'company-audit-remediation-plan.md',
          artifactKind: 'memo',
          title: `Company Audit Remediation Plan (${gaps.length} gap${gaps.length === 1 ? '' : 's'})`,
          summary: `Prioritized corporate remediation roadmap addressing ${gaps.map(g => g.verifier.id).join(', ')}.`,
          content: `${lines.join('\n')}\n`,
          findingVerifierIds: gaps.map(g => g.verifier.id),
          preconditions: [
            {
              id: 'pre:co-audit:counsel_signoff',
              description: 'Named company counsel / actor sign-off required before initiating remediation workflow.',
              satisfied: false,
            },
          ],
        };
      },
    },
    {
      id: 'gen-co-ip-assignment-pack',
      name: 'Confirmatory IP Assignment Draft Generator',
      description: 'Drafts a confirmatory IP assignment & PIIA remediation notice when IP chain-of-title gaps are detected.',
      artifactKind: 'memo',
      actKind: 'ip_chain_remediation_draft',
      generate({ runId, matterId, actor, verifierResults }) {
        const ipGap = verifierResults.find(
          v =>
            v.verifier.id === 'verify-co-piia-ip-chain' &&
            (v.output.status === 'fail' || v.output.status === 'warn') &&
            v.output.evidence?.['proseConfirmOnly'] !== true &&
            !semanticAnalysisMissing(v.output),
        );
        if (!ipGap) return null;

        const content = [
          `# Draft Confirmatory IP Assignment & PIIA Remediation Package — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          `- **Audit Finding:** ${ipGap.output.summary}`,
          '',
          '## Model Present-Tense Assignment Clause (CORP-IP-02)',
          '',
          '> "Contributor **hereby irrevocably assigns**, transfers, and conveys to the Company all right, title, and interest worldwide in and to all Work Product, Inventions, source code, designs, and associated Intellectual Property Rights conceived, developed, or reduced to practice in connection with services for the Company, effective automatically upon creation."',
          '',
          '## Execution Checklist',
          '- [ ] Confirm complete roster of founders, current/former employees, and technical contractors.',
          '- [ ] Verify Exhibit A (Prior Inventions) contains zero overlap with core company code or products.',
          '- [ ] Collect signed confirmatory assignments with independent consideration where required by state law.',
          '- [ ] Store fully countersigned PDFs in the Company Vault data room and re-run `audit.company`.',
          '',
        ].join('\n');

        return {
          fileName: 'confirmatory-ip-assignment-draft.md',
          artifactKind: 'memo',
          title: 'Confirmatory IP Assignment & PIIA Remediation Draft',
          summary: 'Draft confirmatory present-tense IP assignment clause and signatory remediation checklist.',
          content,
          findingVerifierIds: ['verify-co-piia-ip-chain'],
          clockIds: [],
          preconditions: [
            {
              id: 'pre:co-audit:ip_counsel_review',
              description: 'Verify state-specific statutory employee invention notices before circulating.',
              satisfied: false,
            },
          ],
        };
      },
    },
    {
      id: 'gen-co-remediation-consents',
      name: 'Omnibus Board Ratification Consent Draft Generator',
      description: 'Drafts an omnibus board ratification consent when corporate governance gaps are found.',
      artifactKind: 'memo',
      actKind: 'governance_consent_draft',
      generate({ runId, matterId, actor, verifierResults }) {
        const govGap = verifierResults.find(
          v =>
            v.verifier.id === 'verify-co-governance-hygiene' &&
            (v.output.status === 'fail' || v.output.status === 'warn') &&
            v.output.evidence?.['proseConfirmOnly'] !== true &&
            !semanticAnalysisMissing(v.output),
        );
        if (!govGap) return null;

        const content = [
          `# Draft Omnibus Board Ratification & Governance Housekeeping Consent — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          `- **Audit Finding:** ${govGap.output.summary}`,
          '',
          '## Proposed Unanimous Written Consent Resolutions (CORP-GOV-01)',
          '',
          '1. **Ratification of Prior Corporate Acts:** RESOLVED, that all prior organizational actions, equity issuances, and commercial agreements listed on Schedule A are hereby ratified, approved, and confirmed in all respects.',
          '2. **Corporate Records & Cap Table Verification:** RESOLVED, that the Secretary is directed to update and maintain the corporate charter, bylaws, minute book, and capitalization ledger in good order.',
          '3. **Good Standing & State Filings:** RESOLVED, that the Officers are authorized and directed to file all required annual reports, franchise tax returns, and foreign qualifications and pay applicable fees.',
          '',
          '## Sign-Off Checklist',
          '- [ ] Attach Schedule A listing unratified grants, officer appointments, or material contracts.',
          '- [ ] Obtain signatures of all sitting directors (unanimous written consent).',
          '- [ ] File executed consent in the Company Vault governance folder and re-run `audit.company`.',
          '',
        ].join('\n');

        return {
          fileName: 'omnibus-board-ratification-draft.md',
          artifactKind: 'memo',
          title: 'Omnibus Board Ratification Consent Draft',
          summary: 'Draft unanimous written consent to ratify governance actions and cure recordkeeping gaps.',
          content,
          findingVerifierIds: ['verify-co-governance-hygiene'],
          clockIds: [],
          preconditions: [
            {
              id: 'pre:co-audit:board_approval',
              description: 'Confirm director roster and Schedule A before circulating for unanimous board signature.',
              satisfied: false,
            },
          ],
        };
      },
    },
  ],

  processes: [
    {
      id: 'audit.company',
      name: 'Company Legal & Diligence Audit',
      description:
        'Scans a Company Vault data-room folder using SemanticExtractor for grounded governance, PIIA/IP chain-of-title, commercial contract risks, and privacy/DPA extraction, paired with deterministic Kernel Clocks, bracket checks, and L2 Disengagement gates.',
      taskClass: 'process.audit.company',
      supportedVaultKinds: ['company'],
      normSourceIds: ['ns-company-audit-baseline'],
      clockRuleIds: ['clk-co-contract-renewal', 'clk-co-corporate-filing'],
      verifierIds: [
        'verify-co-governance-hygiene',
        'verify-co-piia-ip-chain',
        'verify-co-commercial-contracts',
        'verify-co-privacy-dpa',
      ],
      artifactGeneratorIds: [
        'gen-co-audit-remediation-plan',
        'gen-co-ip-assignment-pack',
        'gen-co-remediation-consents',
      ],
      policy: {
        minimumAutonomyForAutoExecute: 'L3',
        allowAutoExecute: false,
        requireAllVerifiersPassForAutoExecute: true,
        requireNoCriticalOrHighFindingsForAutoExecute: true,
      },
      async ingestFacts({
        matterId,
        matterPolicy,
        effectiveLocality = matterPolicy.locality,
        discoveredFacts = [],
        existingFacts,
        semanticExtractor,
        inputs,
        now,
      }) {
        const documents = collectSemanticDocuments(discoveredFacts, existingFacts);
        if (documents.length === 0) return [];

        let envelope: StoredSemanticEnvelope<CompanyAuditExtraction>;
        if (!semanticExtractor) {
          envelope = {
            status: 'not_run',
            reason:
              effectiveLocality === 'local_only'
                ? 'No local LLM provider (e.g. Ollama or LM Studio) is configured for this local_only vault.'
                : 'No LLM provider is configured for semantic legal extraction.',
            groundingIssues: [],
          };
        } else {
          const res = await semanticExtractor.extract<CompanyAuditExtraction>({
            taskId: COMPANY_AUDIT_TASK_ID,
            lawPackId: 'company.audit',
            processId: 'audit.company',
            matterId,
            matterLocality: effectiveLocality,
            documents,
            instructions: COMPANY_AUDIT_INSTRUCTIONS,
            schemaDescription: COMPANY_AUDIT_SCHEMA_DESC,
            outputSchema: CompanyAuditExtractionSchema,
            inputs,
          });
          envelope = toSemanticEnvelope(res, data => groundCompanyAuditExtraction(data, documents));
        }

        const fact: UpsertFactInput = {
          id: `${COMPANY_SEMANTIC_FACT_PREFIX}${matterId}`,
          matterId,
          content:
            envelope.status === 'ok'
              ? `Semantic extraction completed for audit.company via ${envelope.providerId ?? 'extractor'} across ${documents.length} document chunk(s) (${envelope.groundingIssues.length} grounding warning(s)).`
              : `Semantic extraction ${envelope.status} for audit.company: ${envelope.reason ?? 'no provider available'}.`,
          data: { semanticExtraction: envelope },
          sourceRef: {
            kind: 'manual',
            uri: `semantic://company.audit/${matterId}`,
            label: 'Company Audit Semantic Extraction',
          },
          epistemicStatus: 'asserted',
          asOf: now.toISOString(),
        };
        return [fact];
      },
    },
  ],
};
