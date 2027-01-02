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
  datesInText,
  GroundingLedger,
  groundingReviewNote,
  issuesForDomain,
  quoteStatesDayCount,
  quoteStatesPercent,
  quoteStatesUsd,
} from './grounding';
import {
  addDaysIso,
  addYearsIso,
  collectSemanticDocuments,
  computeNoticeDeadlineIso,
  dateAmbiguityClockMeta,
  daysBetweenIso,
  factFileLabel,
  normIdsByCitation,
  resolveExtractedNoticeWindows,
  resolveGroundedDate,
  safeSlug,
  semanticAnalysisMissing,
  semanticAnalysisNotRunOutput,
  textDerivedClockMeta,
  toSemanticEnvelope,
  type ParsedDateResult,
  type StoredSemanticEnvelope,
} from './shared';

const EstateItemSchema = z.object({
  status: z.enum(['executed', 'missing_or_unexecuted', 'not_found']).default('not_found'),
  citation: SemanticCitationSchema.optional(),
});

const EquityGrantSchema = z.object({
  label: z.string().trim().min(1).max(200),
  grantRawDate: z.string().trim().max(80).optional(),
  vestingCommencementRawDate: z.string().trim().max(80).optional(),
  /** Use when `citation.quote` does not contain the vesting commencement date. */
  vestingCommencementCitation: SemanticCitationSchema.optional(),
  explicitCliffRawDate: z.string().trim().max(80).optional(),
  /** Use when `citation.quote` does not contain the cliff date. */
  explicitCliffCitation: SemanticCitationSchema.optional(),
  subjectTo83b: z.boolean().default(false),
  explicitlyUnfiled83b: z.boolean().default(false),
  citation: SemanticCitationSchema,
});

const Section83bFilingSchema = z.object({
  filingRawDate: z.string().trim().max(80).optional(),
  /** True ONLY when filed/mailed/postmarked directly WITH/TO THE IRS (never a form mailed to the employee/company for later filing). */
  filedDirectlyWithIrs: z.boolean().default(false),
  /** True ONLY for actual past-tense filing/receipt proof (never modal/instructional "must be filed within 30 days"). */
  isPastTenseActualFiling: z.boolean().default(false),
  isDatelessReceipt: z.boolean().default(false),
  isStandaloneReceipt: z.boolean().default(false),
  referencedGrantRawDate: z.string().trim().max(80).optional(),
  /** Use when `citation.quote` does not contain the referenced grant date. */
  referencedGrantCitation: SemanticCitationSchema.optional(),
  referencedGrantYear: z.string().trim().max(10).optional(),
  citation: SemanticCitationSchema,
});

export const PersonalAuditExtractionSchema = z.object({
  lease: z.object({
    hasLeaseDoc: z.boolean().default(false),
    leaseEndDates: z
      .array(
        z.object({
          rawDateText: z.string().trim().min(1).max(80),
          hasAutoRenewal: z.boolean().default(false),
          noticeWindows: z.array(ExtractedNoticeWindowSchema).default([]),
          unparsedNoticeClause: z.boolean().default(false),
          citation: SemanticCitationSchema,
        }),
      )
      .default([]),
    hasHabitabilityWaiver: z.boolean().default(false),
    habitabilityCitation: SemanticCitationSchema.optional(),
    holdoverMultiplierPercent: z.number().nonnegative().max(1000).nullable().optional(),
    holdoverCitation: SemanticCitationSchema.optional(),
    citations: z.array(SemanticCitationSchema).default([]),
  }),
  employmentEquity: z.object({
    hasEmploymentDoc: z.boolean().default(false),
    equityGrants: z.array(EquityGrantSchema).default([]),
    section83bFilings: z.array(Section83bFilingSchema).default([]),
    postTerminationExerciseDays: z.number().int().positive().max(3650).nullable().optional(),
    pteCitation: SemanticCitationSchema.optional(),
    hasNonCompete: z.boolean().default(false),
    nonCompeteCitation: SemanticCitationSchema.optional(),
    hasBroadIpAssignmentWithoutOutsideCarveout: z.boolean().default(false),
    ipAssignmentCitation: SemanticCitationSchema.optional(),
    citations: z.array(SemanticCitationSchema).default([]),
  }),
  insurance: z.object({
    hasInsuranceDoc: z.boolean().default(false),
    lapsedPolicies: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(300),
          citation: SemanticCitationSchema,
        }),
      )
      .default([]),
    hasActiveUmbrella: z.boolean().default(false),
    umbrellaCitation: SemanticCitationSchema.optional(),
    primaryLiabilityLimitUsd: z.number().nonnegative().nullable().optional(),
    liabilityLimitCitation: SemanticCitationSchema.optional(),
    policyExpirations: z
      .array(
        z.object({
          policyName: z.string().max(160).optional(),
          rawDateText: z.string().trim().min(1).max(80),
          citation: SemanticCitationSchema,
        }),
      )
      .default([]),
    citations: z.array(SemanticCitationSchema).default([]),
  }),
  estate: z.object({
    willOrTrust: EstateItemSchema,
    durableFinancialPoa: EstateItemSchema,
    advanceHealthcareDirective: EstateItemSchema,
    beneficiaryDesignations: EstateItemSchema,
  }),
});
export type PersonalAuditExtraction = z.infer<typeof PersonalAuditExtractionSchema>;

type RawEmploymentEquity = PersonalAuditExtraction['employmentEquity'];

/** Extraction after the Kernel verified each quote and value. */
interface GroundedPersonalAudit extends Omit<PersonalAuditExtraction, 'employmentEquity'> {
  employmentEquity: Omit<RawEmploymentEquity, 'section83bFilings'> & {
    section83bFilings: Array<
      RawEmploymentEquity['section83bFilings'][number] & {
        /** True only when a grounded quote states `referencedGrantRawDate`. */
        referencedGrantVerified: boolean;
      }
    >;
  };
}

const PERSONAL_AUDIT_TASK_ID = 'audit.personal.extract';
const PERSONAL_SEMANTIC_FACT_PREFIX = 'fact:semantic:personal.audit:';

const PERSONAL_AUDIT_INSTRUCTIONS = [
  'Extract structured personal legal health audit facts across 4 household domains:',
  '1. Residential Lease: Identify whether a lease exists, extract lease end/expiration dates, auto-renewal flag, non-renewal/vacate notice windows (distinguishing lease_non_renewal from landlord entry/rent-increase notices), unlawful habitability/repair waivers, and holdover rent multiplier percentage (e.g. 200 for 200% or double rent).',
  '2. Employment & Equity (IRC § 83(b)): Extract each distinct restricted stock / early-exercise equity grant separately with its grantRawDate, vestingCommencementRawDate, explicitCliffRawDate, subjectTo83b, and explicitlyUnfiled83b. For section83bFilings, set filedDirectlyWithIrs=true AND isPastTenseActualFiling=true ONLY for affirmative historical proof that the election was actually filed/mailed/postmarked directly WITH THE IRS (NEVER instructional prose like "must be filed within 30 days", NEVER forms mailed to the employee/company for later filing, NEVER negated/pending claims). Record referencedGrantRawDate/referencedGrantYear and isStandaloneReceipt accurately. Also extract postTerminationExerciseDays, hasNonCompete (distinguishing "no non-compete"), and hasBroadIpAssignmentWithoutOutsideCarveout (e.g. missing Cal. Lab. Code § 2870 carve-out).',
  '3. Insurance Declarations: Identify active insurance declarations, actually lapsed/cancelled/expired policies (NOT hypothetical "may be cancelled if unpaid" clauses), active personal umbrella coverage (NOT "plan to get umbrella" or "no umbrella"), primaryLiabilityLimitUsd (as exact USD number), and policy expiration dates.',
  '4. Estate Checklist: Determine executed status vs missing/unexecuted/unchecked-todo status for Will/Revocable Trust, Durable Financial Power of Attorney, Advance Healthcare Directive, and Account Beneficiary Designations.',
  'Every extracted fact, grant, filing receipt, date, notice window, and risk MUST carry a verbatim `citation` copied from the provided documents.',
  'The quote of each date or number MUST contain that date or number. When one quote cannot contain all the dates of a grant or a filing, use vestingCommencementCitation, explicitCliffCitation, or referencedGrantCitation. The quote of a § 83(b) filing MUST contain the filing date and MUST NOT contain unrelated dates.',
].join('\n');

const PERSONAL_AUDIT_SCHEMA_DESC =
  '{ lease: { hasLeaseDoc, leaseEndDates[], hasHabitabilityWaiver, habitabilityCitation?, holdoverMultiplierPercent, holdoverCitation?, citations[] }, employmentEquity: { hasEmploymentDoc, equityGrants: [{ label, grantRawDate?, vestingCommencementRawDate?, vestingCommencementCitation?, explicitCliffRawDate?, explicitCliffCitation?, subjectTo83b, explicitlyUnfiled83b, citation }], section83bFilings: [{ filingRawDate?, filedDirectlyWithIrs, isPastTenseActualFiling, isDatelessReceipt, isStandaloneReceipt, referencedGrantRawDate?, referencedGrantCitation?, referencedGrantYear?, citation }], postTerminationExerciseDays, pteCitation?, hasNonCompete, nonCompeteCitation?, hasBroadIpAssignmentWithoutOutsideCarveout, ipAssignmentCitation?, citations[] }, insurance: { hasInsuranceDoc, lapsedPolicies[], hasActiveUmbrella, umbrellaCitation?, primaryLiabilityLimitUsd, liabilityLimitCitation?, policyExpirations[], citations[] }, estate: { willOrTrust, durableFinancialPoa, advanceHealthcareDirective, beneficiaryDesignations } }';

function groundPersonalAuditExtraction(
  raw: PersonalAuditExtraction,
  documents: readonly SemanticDocumentInput[],
): { grounded: GroundedPersonalAudit; issues: string[] } {
  const ledger = new GroundingLedger(documents);
  const { lease, employmentEquity: emp, insurance: ins } = raw;

  const leaseEndDates = ledger.datedItems('lease.endDate', lease.leaseEndDates).map(item => {
    const notice = ledger.noticeWindows('lease.noticeWindow', item.noticeWindows);
    return {
      ...item,
      noticeWindows: notice.windows,
      unparsedNoticeClause: item.unparsedNoticeClause || notice.unresolved,
    };
  });

  /** A date uses its own citation when it has one. Otherwise it uses the citation of its item. */
  const itemDate = (
    label: string,
    rawDate: string | undefined,
    own: SemanticCitation | undefined,
    item: SemanticCitation,
  ) => ledger.date(label, rawDate, own ? ledger.cite(label, own) : item);

  const equityGrants = emp.equityGrants.flatMap(raw83b => {
    const label = `employmentEquity.grant(${raw83b.label})`;
    return ledger.citedItems(label, [raw83b]).map(g => ({
      ...g,
      grantRawDate: ledger.date(`${label}.grantDate`, g.grantRawDate, g.citation),
      vestingCommencementRawDate: itemDate(
        `${label}.vestingCommencement`,
        g.vestingCommencementRawDate,
        g.vestingCommencementCitation,
        g.citation,
      ),
      explicitCliffRawDate: itemDate(
        `${label}.cliff`,
        g.explicitCliffRawDate,
        g.explicitCliffCitation,
        g.citation,
      ),
    }));
  });

  // Hard safety invariant: an ungrounded § 83(b) filing claim is REJECTED, and a filing date that
  // its own quote does not state is removed, so a hallucination can NEVER clear a fatal 30-day
  // statutory IRS election deadline. An unverified grant reference stays as a restriction only.
  const section83bFilings = ledger
    .citedItems('employmentEquity.section83bFiling', emp.section83bFilings)
    .map(f => ({
      ...f,
      filingRawDate: ledger.date('employmentEquity.section83bFiling.filingDate', f.filingRawDate, f.citation),
      referencedGrantVerified:
        itemDate(
          'employmentEquity.section83bFiling.referencedGrant',
          f.referencedGrantRawDate,
          f.referencedGrantCitation,
          f.citation,
        ) !== undefined,
    }));

  const groundEstateItem = (
    label: string,
    item: z.infer<typeof EstateItemSchema>,
  ): z.infer<typeof EstateItemSchema> => {
    const citation = ledger.cite(label, item.citation);
    if (item.status === 'executed' && !citation) {
      ledger.reject(label, '"executed" downgraded to "missing_or_unexecuted" (no verbatim grounded citation).');
      return { status: 'missing_or_unexecuted', citation: undefined };
    }
    return { status: item.status, citation };
  };

  const habitabilityCitation = ledger.cite('lease.habitabilityWaiver', lease.habitabilityCitation);
  const holdoverCitation = ledger.cite('lease.holdover', lease.holdoverCitation);
  const pteCitation = ledger.cite('employmentEquity.pte', emp.pteCitation);
  const nonCompeteCitation = ledger.cite('employmentEquity.nonCompete', emp.nonCompeteCitation);
  const ipAssignmentCitation = ledger.cite('employmentEquity.ipAssignment', emp.ipAssignmentCitation);
  const umbrellaCitation = ledger.cite('insurance.umbrella', ins.umbrellaCitation);
  const liabilityLimitCitation = ledger.cite('insurance.liabilityLimit', ins.liabilityLimitCitation);

  return {
    grounded: {
      lease: {
        hasLeaseDoc: lease.hasLeaseDoc,
        leaseEndDates,
        hasHabitabilityWaiver: ledger.risk(
          'lease.habitabilityWaiver',
          lease.hasHabitabilityWaiver,
          habitabilityCitation,
        ),
        habitabilityCitation,
        holdoverMultiplierPercent: ledger.number(
          'lease.holdoverMultiplierPercent',
          lease.holdoverMultiplierPercent,
          holdoverCitation,
          quoteStatesPercent,
        ),
        holdoverCitation,
        citations: ledger.citeAll('lease.citation', lease.citations),
      },
      employmentEquity: {
        hasEmploymentDoc: emp.hasEmploymentDoc,
        equityGrants,
        section83bFilings,
        postTerminationExerciseDays: ledger.number(
          'employmentEquity.postTerminationExerciseDays',
          emp.postTerminationExerciseDays,
          pteCitation,
          quoteStatesDayCount,
        ),
        pteCitation,
        hasNonCompete: ledger.risk('employmentEquity.nonCompete', emp.hasNonCompete, nonCompeteCitation),
        nonCompeteCitation,
        hasBroadIpAssignmentWithoutOutsideCarveout: ledger.risk(
          'employmentEquity.ipAssignment',
          emp.hasBroadIpAssignmentWithoutOutsideCarveout,
          ipAssignmentCitation,
        ),
        ipAssignmentCitation,
        citations: ledger.citeAll('employmentEquity.citation', emp.citations),
      },
      insurance: {
        hasInsuranceDoc: ins.hasInsuranceDoc,
        lapsedPolicies: ledger.citedItems('insurance.lapsedPolicy', ins.lapsedPolicies),
        hasActiveUmbrella: ins.hasActiveUmbrella && Boolean(umbrellaCitation),
        umbrellaCitation,
        primaryLiabilityLimitUsd: ledger.number(
          'insurance.primaryLiabilityLimitUsd',
          ins.primaryLiabilityLimitUsd,
          liabilityLimitCitation,
          quoteStatesUsd,
        ),
        liabilityLimitCitation,
        policyExpirations: ledger.datedItems('insurance.policyExpiration', ins.policyExpirations),
        citations: ledger.citeAll('insurance.citation', ins.citations),
      },
      estate: {
        willOrTrust: groundEstateItem('estate.willOrTrust', raw.estate.willOrTrust),
        durableFinancialPoa: groundEstateItem(
          'estate.durableFinancialPoa',
          raw.estate.durableFinancialPoa,
        ),
        advanceHealthcareDirective: groundEstateItem(
          'estate.advanceHealthcareDirective',
          raw.estate.advanceHealthcareDirective,
        ),
        beneficiaryDesignations: groundEstateItem(
          'estate.beneficiaryDesignations',
          raw.estate.beneficiaryDesignations,
        ),
      },
    },
    issues: ledger.issues,
  };
}

function getPersonalSemanticEnvelope(
  facts: readonly Fact[],
): StoredSemanticEnvelope<GroundedPersonalAudit> | null {
  const sf = facts.find(f => f.id.startsWith(PERSONAL_SEMANTIC_FACT_PREFIX));
  if (!sf?.data?.['semanticExtraction']) return null;
  return sf.data['semanticExtraction'] as StoredSemanticEnvelope<GroundedPersonalAudit>;
}

function sourceDocFacts(facts: readonly Fact[]): Fact[] {
  return facts.filter(f => !f.id.startsWith('fact:semantic:'));
}

function citedFactIdsOrAll(
  citations: ReadonlyArray<SemanticCitation | undefined>,
  allFacts: readonly Fact[],
  fallbackDocs: readonly Fact[],
): string[] {
  const known = new Set(allFacts.map(f => f.id));
  const ids = new Set<string>();
  for (const c of citations) {
    if (c?.factId && known.has(c.factId)) ids.add(c.factId);
  }
  if (ids.size > 0) return [...ids];
  return (fallbackDocs.length > 0 ? fallbackDocs : allFacts).map(f => f.id);
}

/**
 * Deterministic IRC § 83(b) 30-day statutory window & 1:1 receipt-matching evaluator.
 * Operates exclusively on grounded LLM-extracted equity grants and IRS filings.
 */
interface AmbiguousDateEvidence {
  field: string;
  raw: string;
  candidates: string[];
  warning: string;
  sourceLabel?: string;
}

type FilingOutcomeForGrant = 'timely' | 'late' | 'before_grant' | 'other_grant';

interface NormalizedFiling {
  id: string;
  /** The file, not the chunk: a long file has one Fact for each part. */
  sourceUri: string;
  sourceLabel: string;
  filingDate: string | null;
  parsedFilingDate: ParsedDateResult | null;
  isDatelessReceipt: boolean;
  isStandaloneReceipt: boolean;
  referencedGrantDate: string | null;
  parsedReferencedGrantDate: ParsedDateResult | null;
  /** True only when a grounded quote states the complete referenced grant date. */
  referencedGrantVerified: boolean;
  /** Every date that the filing quote states. */
  quotedDates: string[];
  referencedGrantYear: string | null;
}

function evaluateCandidateFilingOutcomes(
  parsedGrant: ParsedDateResult,
  filing: NormalizedFiling,
): { outcomes: Set<FilingOutcomeForGrant>; maxWindowEnd: string | null } {
  const outcomes = new Set<FilingOutcomeForGrant>();
  let maxWindowEnd: string | null = null;
  const filingCandidates = filing.parsedFilingDate?.candidates ?? [];
  const refCandidates: Array<string | null> = filing.parsedReferencedGrantDate
    ? filing.parsedReferencedGrantDate.candidates
    : [null];

  for (const gIso of parsedGrant.candidates) {
    const windowEnd = addDaysIso(gIso, 30);
    if (!windowEnd) continue;
    if (maxWindowEnd === null || windowEnd > maxWindowEnd) maxWindowEnd = windowEnd;

    for (const rIso of refCandidates) {
      const matchesRef =
        (rIso === null || rIso === gIso) &&
        (!filing.referencedGrantYear || filing.referencedGrantYear === gIso.slice(0, 4));
      for (const fIso of filingCandidates) {
        if (!matchesRef) {
          outcomes.add('other_grant');
        } else if (fIso < gIso) {
          outcomes.add('before_grant');
        } else if (fIso <= windowEnd) {
          outcomes.add('timely');
        } else {
          outcomes.add('late');
        }
      }
    }
  }
  return { outcomes, maxWindowEnd };
}

function describeAmbiguous83bReadings(
  parsedGrant: ParsedDateResult,
  filing: NormalizedFiling,
): string {
  const parts: string[] = [];
  if (parsedGrant.ambiguous) {
    parts.push(`grant date "${parsedGrant.raw}" (${parsedGrant.candidates.join(' or ')})`);
  }
  if (filing.parsedFilingDate?.ambiguous) {
    parts.push(
      `filing date "${filing.parsedFilingDate.raw}" (${filing.parsedFilingDate.candidates.join(' or ')})`,
    );
  }
  if (filing.parsedReferencedGrantDate?.ambiguous) {
    parts.push(
      `referenced grant date "${filing.parsedReferencedGrantDate.raw}" (${filing.parsedReferencedGrantDate.candidates.join(' or ')})`,
    );
  }
  return parts.join(' and ');
}

function filingMatchesGrant(f: NormalizedFiling, grantDate: string): boolean {
  if (f.referencedGrantDate && f.referencedGrantDate !== grantDate) return false;
  if (f.referencedGrantYear && f.referencedGrantYear !== grantDate.slice(0, 4)) return false;
  return true;
}

interface DatedGrant {
  grantDate: string;
  windowEnd: string;
}

/** True when each grant can have its own filing (maximum bipartite matching). */
function eachGrantHasOwnFiling(
  grants: readonly DatedGrant[],
  filings: readonly NormalizedFiling[],
  fits: (f: NormalizedFiling, g: DatedGrant) => boolean,
): boolean {
  const grantOf = new Map<NormalizedFiling, DatedGrant>();
  const assign = (g: DatedGrant, tried: Set<NormalizedFiling>): boolean => {
    for (const f of filings) {
      if (tried.has(f) || !fits(f, g)) continue;
      tried.add(f);
      const holder = grantOf.get(f);
      if (!holder || assign(holder, tried)) {
        grantOf.set(f, g);
        return true;
      }
    }
    return false;
  };
  return grants.every(g => assign(g, new Set()));
}

/**
 * Returns why a timely filing cannot clear `grant`, or null when it can. A filing clears a fatal
 * deadline only when its quote has no date after the window, and when it identifies one grant:
 * by a verified grant reference, or because each grant that it can fit has its own filing.
 */
function filingClearanceBlocker(
  filing: NormalizedFiling,
  grant: DatedGrant,
  grants: readonly DatedGrant[],
  filings: readonly NormalizedFiling[],
): string | null {
  const laterDate = filing.quotedDates.find(d => d > grant.windowEnd);
  if (laterDate) {
    return `the filing quote also states ${laterDate}, which is after the window — confirm which date is the IRS filing date`;
  }
  if (
    filing.referencedGrantVerified &&
    filing.referencedGrantDate === grant.grantDate &&
    grants.filter(g => g.grantDate === grant.grantDate).length === 1
  ) {
    return null;
  }
  if (filing.isStandaloneReceipt && filing.referencedGrantDate && !filing.referencedGrantVerified) {
    return `the receipt ${filing.sourceLabel} does not state the grant date ${filing.referencedGrantDate} — confirm which grant was filed`;
  }
  const fits = (f: NormalizedFiling, g: DatedGrant) =>
    f.filingDate !== null &&
    f.filingDate >= g.grantDate &&
    f.filingDate <= g.windowEnd &&
    // An unverified reference cannot narrow the choice of grants.
    (!f.referencedGrantVerified || filingMatchesGrant(f, g.grantDate));

  // The extractor can report one filing more than once, so one document and date is one filing.
  // A filing that names its grant takes priority over a duplicate that does not.
  const distinct: NormalizedFiling[] = [];
  for (const f of [...filings].sort(
    (a, b) => Number(b.referencedGrantVerified) - Number(a.referencedGrantVerified),
  )) {
    const isDuplicate = distinct.some(
      d =>
        d.sourceUri === f.sourceUri &&
        d.filingDate === f.filingDate &&
        (!f.referencedGrantVerified || d.referencedGrantDate === f.referencedGrantDate),
    );
    if (!isDuplicate) distinct.push(f);
  }

  // Collect every grant that shares a possible filing with this grant, directly or through others.
  const linked = new Set<DatedGrant>(grants.filter(g => fits(filing, g)));
  for (const g of linked) {
    for (const f of distinct) {
      if (fits(f, g)) grants.filter(other => fits(f, other)).forEach(other => linked.add(other));
    }
  }
  return eachGrantHasOwnFiling([...linked], distinct, fits)
    ? null
    : `the filing dated ${filing.filingDate} can match ${linked.size} grants, and there is not one filing for each; one filing clears only one grant — confirm which grant was filed`;
}

/**
 * K5 LawPack 3: `personal.audit` (`audit.personal` — Personal Vault).
 *
 * Delegates legal reading across residential leases, employment/equity offers & § 83(b)
 * filings, insurance declarations, and estate documents to `SemanticExtractor`, while keeping
 * deterministic Kernel TypeScript strictly for fatal 30-day § 83(b) window math & 1:1 receipt
 * matching, calendar clocks (always `dateConfirmed: false`), numeric thresholds, grounding
 * checks, honest `not_run` reporting, and L2 gates.
 */
export const PERSONAL_AUDIT_LAWPACK: LawPack = {
  id: 'personal.audit',
  version: '2.0.0',
  name: 'Personal Legal Health Audit LawPack',
  description:
    'Audits a personal legal folder using SemanticExtractor for grounded extraction across leases, employment/equity & § 83(b), insurance, and estate checklists, paired with deterministic Kernel statutory/calendar math and L2 gates.',
  domain: 'personal_legal_audit',

  normSources: [
    {
      id: 'ns-personal-audit-baseline',
      name: 'Personal Legal Protection & Deadlines Baseline',
      jurisdiction: 'US-GEN',
      hierarchy: 'policy',
      staticNorms: [
        {
          id: 'norm:pers:lease-01',
          title: 'Residential Lease Renewal & Tenant Protections',
          jurisdiction: 'US-GEN',
          hierarchy: 'contract',
          citation: 'PERS-LEASE-01',
          summary:
            'Residential leases must have calendared non-renewal opt-out clocks, clear security deposit return terms, and zero unlawful waivers of habitability or punitive holdover clauses.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://personal.audit/PERS-LEASE-01',
            label: 'PERS-LEASE-01 Residential Lease Standard',
          },
        },
        {
          id: 'norm:pers:emp-02',
          title: 'Employment, Equity, IRC § 83(b) & Vesting Windows',
          jurisdiction: 'US-FED',
          hierarchy: 'statute',
          citation: 'PERS-EMP-02',
          summary:
            'Restricted stock and early-exercised options subject to vesting carry a strict fatal 30-calendar-day IRC § 83(b) election deadline; employment agreements should include statutory outside-inventions carve-outs, reasonable post-termination exercise windows, and enforceable mobility terms.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://personal.audit/PERS-EMP-02',
            label: 'PERS-EMP-02 IRC § 83(b) & Employment Equity Standard',
          },
        },
        {
          id: 'norm:pers:ins-03',
          title: 'Personal Insurance Coverage & Renewal Continuity',
          jurisdiction: 'US-GEN',
          hierarchy: 'policy',
          citation: 'PERS-INS-03',
          summary:
            'Active renters/homeowners, auto, and personal umbrella policies must maintain continuous coverage with adequate liability limits and tracked advance renewal clocks.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://personal.audit/PERS-INS-03',
            label: 'PERS-INS-03 Insurance Continuity Standard',
          },
        },
        {
          id: 'norm:pers:estate-04',
          title: 'Core Estate Planning & Beneficiary Designations',
          jurisdiction: 'US-GEN',
          hierarchy: 'policy',
          citation: 'PERS-ESTATE-04',
          summary:
            'Personal legal records should include executed core directives (will or revocable trust, durable financial power of attorney, advance healthcare directive) and verified retirement/life beneficiary designations.',
          effectiveFrom: '2026-01-01',
          verificationStatus: 'verified_cached',
          sourceRef: {
            kind: 'manual',
            uri: 'lawpack://personal.audit/PERS-ESTATE-04',
            label: 'PERS-ESTATE-04 Estate Checklist Standard',
          },
        },
      ],
    },
  ],

  clockRules: [
    {
      id: 'clk-pers-83b-election',
      name: 'IRC § 83(b) Fatal 30-Day Election Deadline',
      description: 'Deterministically computes the strict fatal 30-calendar-day IRC § 83(b) election filing deadline from grounded equity grant dates.',
      triggerEvent: 'Restricted stock grant or early-exercise purchase date',
      offsetDays: 30,
      jurisdiction: 'US-FED',
      consequenceSeverity: 'fatal',
      governingNormId: 'norm:pers:emp-02',
      evaluate({ matterId, facts }) {
        const envelope = getPersonalSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const grant of envelope.data.employmentEquity.equityGrants) {
          if (!grant.subjectTo83b || !grant.grantRawDate) continue;
          const parsedGrant = resolveGroundedDate(grant.grantRawDate, grant.citation.quote);
          if (!parsedGrant) continue;
          const gd = parsedGrant.iso;
          const deadline = addDaysIso(gd, 30);
          if (!deadline) continue;
          const sourceFact = factById.get(grant.citation.factId);
          if (!sourceFact) continue;

          const id = `clk:${matterId}:pers-83b:${deadline}`;
          if (seen.has(id)) continue;
          seen.add(id);
          clocks.push({
            id,
            matterId,
            triggerEvent: `FATAL IRC § 83(b) election filing deadline (30d after ${gd}) — ${factFileLabel(sourceFact)}`,
            governingNormId: 'norm:pers:emp-02',
            jurisdiction: 'US-FED',
            computedDeadline: deadline,
            consequenceSeverity: 'fatal',
            status: 'open',
            description: `Strict 30-day statutory deadline under IRC § 83(b) from grant/purchase date ${gd} (${sourceFact.sourceRef.uri})${parsedGrant.warning ? ` — ${parsedGrant.warning}` : ' — confirm this date.'}`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              grantDate: gd,
              ...dateAmbiguityClockMeta(parsedGrant),
              sourceFactId: sourceFact.id,
              citationQuote: grant.citation.quote,
            }),
          });
        }
        return clocks;
      },
    },
    {
      id: 'clk-pers-vesting-cliff',
      name: 'Equity 1-Year Vesting Cliff Date',
      description: 'Deterministically tracks the 1-year equity vesting cliff milestone from grounded cliff or vesting commencement dates.',
      triggerEvent: 'Equity 1-year vesting cliff milestone',
      offsetDays: 365,
      jurisdiction: 'US-FED',
      consequenceSeverity: 'forfeiture',
      governingNormId: 'norm:pers:emp-02',
      evaluate({ matterId, facts }) {
        const envelope = getPersonalSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const grant of envelope.data.employmentEquity.equityGrants) {
          const sourceFact = factById.get(grant.citation.factId);
          if (!sourceFact) continue;
          const cliffEntries: Array<{ cliff: string; parsed: ParsedDateResult }> = [];
          if (grant.explicitCliffRawDate) {
            const parsed = resolveGroundedDate(grant.explicitCliffRawDate, grant.citation.quote);
            if (parsed) cliffEntries.push({ cliff: parsed.iso, parsed });
          }
          if (grant.vestingCommencementRawDate) {
            const parsedStart = resolveGroundedDate(grant.vestingCommencementRawDate, grant.citation.quote);
            const plusOne = parsedStart ? addYearsIso(parsedStart.iso, 1) : null;
            if (parsedStart && plusOne) cliffEntries.push({ cliff: plusOne, parsed: parsedStart });
          }
          for (const { cliff, parsed } of cliffEntries) {
            const id = `clk:${matterId}:pers-vesting-cliff:${cliff}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Equity 1-year vesting cliff milestone (${cliff}) — ${factFileLabel(sourceFact)}`,
              governingNormId: 'norm:pers:emp-02',
              jurisdiction: 'US-FED',
              computedDeadline: cliff,
              consequenceSeverity: 'forfeiture',
              status: 'open',
              description: `Equity cliff vesting milestone derived from ${sourceFact.sourceRef.uri}${parsed.warning ? ` — ${parsed.warning}` : ' — confirm this date.'}`,
              sourceRef: sourceFact.sourceRef,
              metadata: textDerivedClockMeta({
                cliffDate: cliff,
                ...dateAmbiguityClockMeta(parsed),
                sourceFactId: sourceFact.id,
              }),
            });
          }
        }
        return clocks;
      },
    },
    {
      id: 'clk-pers-lease-opt-out',
      name: 'Residential Lease Renewal Opt-Out Deadline',
      description: 'Deterministically computes advance non-renewal notice deadlines from grounded lease expiration dates and notice windows.',
      triggerEvent: 'Residential lease expiration / non-renewal notice window',
      offsetDays: -60,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:pers:lease-01',
      evaluate({ matterId, facts }) {
        const envelope = getPersonalSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const item of envelope.data.lease.leaseEndDates) {
          const parsedEnd = resolveGroundedDate(item.rawDateText, item.citation.quote);
          if (!parsedEnd) continue;
          const endDate = parsedEnd.iso;
          const sourceFact = factById.get(item.citation.factId);
          if (!sourceFact) continue;

          const notice = resolveExtractedNoticeWindows(item.noticeWindows, 60, {
            unparsedNoticeClause: item.unparsedNoticeClause,
          });
          const computed = computeNoticeDeadlineIso(endDate, notice);
          if (!computed) continue;
          const { deadline, effectiveDays: noticeDays } = computed;
          const id = `clk:${matterId}:pers-lease-opt-out:${deadline}`;
          if (seen.has(id)) continue;
          seen.add(id);

          const extraNotes = [notice.reason, parsedEnd.warning].filter((s): s is string => Boolean(s));
          clocks.push({
            id,
            matterId,
            triggerEvent: `Residential lease non-renewal notice due (${noticeDays}d before ${endDate}) — ${factFileLabel(sourceFact)}`,
            governingNormId: 'norm:pers:lease-01',
            jurisdiction: 'US-GEN',
            computedDeadline: deadline,
            consequenceSeverity: 'auto_renew',
            status: 'open',
            description: `Lease ends ${endDate}; ${noticeDays}-day advance opt-out notice due ${deadline} (${sourceFact.sourceRef.uri})${extraNotes.length > 0 ? ` — ${extraNotes.join(' ')}` : ' — confirm this date'}.`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              leaseEndDate: endDate,
              noticeDays,
              noticeWindowMatched: notice.matched,
              noticeWindowConflict: notice.conflict,
              noticeWindowNeedsReview: notice.needsReview,
              ...(notice.isBusinessDays ? { noticeWindowBusinessDays: true } : {}),
              ...(notice.candidates.length > 0 ? { noticeWindowCandidates: notice.candidates } : {}),
              ...(notice.reason ? { noticeWindowReason: notice.reason } : {}),
              ...dateAmbiguityClockMeta(parsedEnd),
              sourceFactId: sourceFact.id,
              citationQuote: item.citation.quote,
            }),
          });
        }
        return clocks;
      },
    },
    {
      id: 'clk-pers-insurance-renewal',
      name: 'Personal Insurance Policy Renewal Review Clock',
      description: 'Deterministically computes 30-day advance review deadlines before grounded insurance policy expirations.',
      triggerEvent: 'Personal insurance policy renewal / expiration date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:pers:ins-03',
      evaluate({ matterId, facts }) {
        const envelope = getPersonalSemanticEnvelope(facts);
        if (!envelope || envelope.status !== 'ok' || !envelope.data) return [];
        const factById = new Map(facts.map(f => [f.id, f]));
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();

        for (const pe of envelope.data.insurance.policyExpirations) {
          const parsedExp = resolveGroundedDate(pe.rawDateText, pe.citation.quote);
          if (!parsedExp) continue;
          const exp = parsedExp.iso;
          const deadline = addDaysIso(exp, -30);
          if (!deadline) continue;
          const sourceFact = factById.get(pe.citation.factId);
          if (!sourceFact) continue;
          const slug = safeSlug(pe.policyName || factFileLabel(sourceFact), 20);
          const id = `clk:${matterId}:pers-ins-renewal:${slug}:${deadline}`;
          if (seen.has(id)) continue;
          seen.add(id);

          clocks.push({
            id,
            matterId,
            triggerEvent: `Insurance policy renewal review (30d before ${exp}) — ${pe.policyName || factFileLabel(sourceFact)}`,
            governingNormId: 'norm:pers:ins-03',
            jurisdiction: 'US-GEN',
            computedDeadline: deadline,
            consequenceSeverity: 'penalty',
            status: 'open',
            description: `Policy expires ${exp}; 30-day coverage review clock derived from ${sourceFact.sourceRef.uri}${parsedExp.warning ? ` — ${parsedExp.warning}` : ' — confirm this date.'}`,
            sourceRef: sourceFact.sourceRef,
            metadata: textDerivedClockMeta({
              expirationDate: exp,
              ...dateAmbiguityClockMeta(parsedExp),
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
      id: 'verify-pers-residential-lease',
      name: 'Residential Lease & Renewal Verifier',
      description: 'Evaluates grounded lease terms, opt-out clocks, auto-renewal traps, habitability waivers, and punitive holdover multipliers.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      citedEvidence: facts => getPersonalSemanticEnvelope(facts)?.data?.lease,
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['PERS-LEASE-01']);
        const docFacts = sourceDocFacts(facts);
        const leaseClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out');
        const leaseClockIds = leaseClocks.map(c => c.id);
        const envelope = getPersonalSemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Residential Lease Semantic Analysis Not Run',
            normCitation: 'PERS-LEASE-01',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
            clockIds: leaseClockIds,
          });
        }

        const lease = envelope.data.lease;
        const factIds = citedFactIdsOrAll(
          [
            ...lease.citations,
            ...lease.leaseEndDates.map(d => d.citation),
            lease.habitabilityCitation,
            lease.holdoverCitation,
          ],
          facts,
          docFacts,
        );

        const gaps: string[] = [];
        const hasPunitiveHoldover =
          lease.holdoverMultiplierPercent !== null &&
          lease.holdoverMultiplierPercent !== undefined &&
          lease.holdoverMultiplierPercent >= 200;
        const hasAutoRenew = lease.leaseEndDates.some(d => d.hasAutoRenewal);
        const hasLongAutoRenew =
          hasAutoRenew &&
          leaseClocks.some(c => typeof c.metadata?.['noticeDays'] === 'number' && c.metadata['noticeDays'] >= 60);
        const noticeReviewClocks = leaseClocks.filter(c => c.metadata?.['noticeWindowNeedsReview'] === true);

        if (!lease.hasLeaseDoc) gaps.push('No residential lease agreement found in personal folder');
        if (lease.hasLeaseDoc && leaseClockIds.length === 0) {
          gaps.push('No lease expiration / non-renewal opt-out Clock extracted');
        }
        if (lease.hasHabitabilityWaiver) {
          gaps.push('Potential unlawful tenant waiver of habitability / repair rights');
        }
        if (hasPunitiveHoldover) {
          gaps.push(`Punitive holdover rent multiplier (${lease.holdoverMultiplierPercent}% >= 200%) detected`);
        }
        if (hasLongAutoRenew) gaps.push('Long residential auto-renewal opt-out window (60–90+ days)');
        for (const clk of noticeReviewClocks) {
          const reason =
            typeof clk.metadata?.['noticeWindowReason'] === 'string'
              ? clk.metadata['noticeWindowReason']
              : 'Lease renewal notice window requires manual verification';
          gaps.push(reason);
        }
        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'lease.'));
        if (reviewNote) gaps.push(reviewNote);

        if (gaps.length > 0) {
          return {
            passed: false,
            status: lease.hasHabitabilityWaiver || !lease.hasLeaseDoc || leaseClockIds.length === 0 ? 'fail' : 'warn',
            severity: lease.hasHabitabilityWaiver ? 'high' : 'medium',
            title: 'Residential Lease Risks & Notice Gaps Detected',
            summary: `${gaps.length} lease issue(s) under PERS-LEASE-01: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            clockIds: leaseClockIds,
            evidence: {
              hasLeaseDoc: lease.hasLeaseDoc,
              leaseClockCount: leaseClockIds.length,
              hasHabitabilityWaiver: lease.hasHabitabilityWaiver,
              hasPunitiveHoldover,
              hasLongAutoRenew,
              gaps,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Residential Lease Found — Confirm Terms & Dates',
          summary: `Residential lease reviewed with ${leaseClockIds.length} opt-out notice clock(s) and no high-risk flags under PERS-LEASE-01 — confirm executed lease terms.`,
          factIds,
          normIds,
          clockIds: leaseClockIds,
          evidence: {
            hasLeaseDoc: lease.hasLeaseDoc,
            leaseClockCount: leaseClockIds.length,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-pers-employment-equity',
      name: 'Employment, Equity & IRC § 83(b) Verifier',
      description:
        'Deterministically validates fatal 30-day IRC § 83(b) statutory windows and 1:1 IRS receipt matching on grounded grants/filings, plus PTE windows, outside-inventions carve-outs, and non-competes.',
      severity: 'critical',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-pers-audit-action-plan', 'gen-pers-83b-checklist'],
      citedEvidence: facts => getPersonalSemanticEnvelope(facts)?.data?.employmentEquity,
      run({ facts, norms, clocks, now }) {
        const nowIso = now.toISOString().slice(0, 10);
        const normIds = normIdsByCitation(norms, ['PERS-EMP-02']);
        const docFacts = sourceDocFacts(facts);
        const empClocks = clocks.filter(
          c =>
            c.metadata?.['clockRuleId'] === 'clk-pers-83b-election' ||
            c.metadata?.['clockRuleId'] === 'clk-pers-vesting-cliff',
        );
        const empClockIds = empClocks.map(c => c.id);
        const envelope = getPersonalSemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Employment & IRC § 83(b) Semantic Analysis Not Run',
            normCitation: 'PERS-EMP-02',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
            clockIds: empClockIds,
          });
        }

        const emp = envelope.data.employmentEquity;
        const factById = new Map(facts.map(f => [f.id, f]));
        const factIds = citedFactIdsOrAll(
          [
            ...emp.citations,
            ...emp.equityGrants.map(g => g.citation),
            ...emp.section83bFilings.map(f => f.citation),
            emp.pteCitation,
            emp.nonCompeteCitation,
            emp.ipAssignmentCitation,
          ],
          facts,
          docFacts,
        );

        const uriOf = (c: SemanticCitation) => factById.get(c.factId)?.sourceRef.uri ?? c.sourceUri;

        const ambiguousDates: AmbiguousDateEvidence[] = [];
        const seenAmbiguous = new Set<string>();
        const recordAmbiguousDate = (
          field: string,
          parsed: ParsedDateResult | null,
          sourceLabel?: string,
        ) => {
          if (!parsed?.ambiguous) return;
          const key = `${field}|${parsed.raw}|${sourceLabel ?? ''}`;
          if (seenAmbiguous.has(key)) return;
          seenAmbiguous.add(key);
          ambiguousDates.push({
            field,
            raw: parsed.raw,
            candidates: parsed.candidates,
            warning:
              parsed.warning ??
              `Ambiguous numeric slash date "${parsed.raw}" could be ${parsed.candidates.join(' or ')} — confirm this date manually.`,
            ...(sourceLabel ? { sourceLabel } : {}),
          });
        };

        // Normalize ONLY affirmative, past-tense, IRS-recipient grounded filings
        const validFilings: NormalizedFiling[] = [];
        let fIdx = 0;
        for (const f of emp.section83bFilings) {
          if (!f.filedDirectlyWithIrs || !f.isPastTenseActualFiling) continue;
          fIdx += 1;
          const sf = factById.get(f.citation.factId);
          const sourceLabel = sf ? factFileLabel(sf) : f.citation.sourceUri;
          const parsedReferencedGrantDate = f.referencedGrantRawDate
            ? resolveGroundedDate(f.referencedGrantRawDate, f.citation.quote)
            : null;
          const parsedFilingDate = f.filingRawDate
            ? resolveGroundedDate(f.filingRawDate, f.citation.quote)
            : null;
          recordAmbiguousDate('section83bFiling.filingRawDate', parsedFilingDate, sourceLabel);
          recordAmbiguousDate(
            'section83bFiling.referencedGrantRawDate',
            parsedReferencedGrantDate,
            sourceLabel,
          );
          const referencedGrantDate = parsedReferencedGrantDate?.iso ?? null;
          validFilings.push({
            id: `${f.citation.factId}:83b:${fIdx}`,
            sourceUri: uriOf(f.citation),
            sourceLabel,
            filingDate: parsedFilingDate?.iso ?? null,
            parsedFilingDate,
            isDatelessReceipt: f.isDatelessReceipt || !f.filingRawDate,
            isStandaloneReceipt: f.isStandaloneReceipt,
            referencedGrantDate,
            parsedReferencedGrantDate,
            // A partial reference, such as a year, does not identify a grant.
            referencedGrantVerified: f.referencedGrantVerified && referencedGrantDate !== null,
            quotedDates: datesInText(f.citation.quote),
            referencedGrantYear: f.referencedGrantYear?.trim() || null,
          });
        }

        const datedStandaloneReceipts = validFilings.filter(
          f => f.isStandaloneReceipt && f.filingDate !== null,
        );
        const datelessReceipts = validFilings.filter(f => f.filingDate === null);
        const grants83b = emp.equityGrants.filter(g => g.subjectTo83b);

        const late83bGrants: string[] = [];
        const unfiled83bGrants: string[] = [];
        const unconfirmed83bGrants: string[] = [];
        const timely83bGrants: Array<{
          label: string;
          grantDate: string;
          filingDate: string;
          daysElapsed: number;
        }> = [];

        interface PendingGrant {
          grant: (typeof grants83b)[number];
          grantDate: string;
          parsedGrantDate: ParsedDateResult;
          windowEnd: string;
          inDocFilings: NormalizedFiling[];
          inDocMatchedFilings: NormalizedFiling[];
        }

        const pendingGrants: PendingGrant[] = [];
        const allDatedGrants: Array<{
          grant: (typeof grants83b)[number];
          grantDate: string;
          parsedGrantDate: ParsedDateResult;
          windowEnd: string;
        }> = [];
        const consumedReceiptIds = new Set<string>();
        let openUnconfirmed83b = false;

        const parsedGrantByGrant = new Map<(typeof grants83b)[number], ParsedDateResult | null>();
        for (const grant of grants83b) {
          const sf = factById.get(grant.citation.factId);
          const parsedGrant = grant.grantRawDate
            ? resolveGroundedDate(grant.grantRawDate, grant.citation.quote)
            : null;
          parsedGrantByGrant.set(grant, parsedGrant);
          recordAmbiguousDate(
            'equityGrant.grantRawDate',
            parsedGrant,
            sf ? factFileLabel(sf) : grant.citation.sourceUri,
          );
          if (!parsedGrant) continue;
          const gd = parsedGrant.iso;
          const windowEnd = addDaysIso(gd, 30);
          if (windowEnd) allDatedGrants.push({ grant, grantDate: gd, parsedGrantDate: parsedGrant, windowEnd });
        }

        // Pass 1: In-document IRS filings and explicitly grant-linked standalone receipts (1:1)
        for (const grant of grants83b) {
          const parsedGrant = parsedGrantByGrant.get(grant) ?? null;
          const gd = parsedGrant?.iso ?? null;
          if (!parsedGrant || !gd) {
            if (grant.explicitlyUnfiled83b) {
              unfiled83bGrants.push(`${grant.label} (grant date missing; election marked unfiled)`);
            } else {
              openUnconfirmed83b = true;
              unconfirmed83bGrants.push(
                `${grant.label} (missing parseable Grant Date — cannot verify 30-day IRC § 83(b) window)`,
              );
            }
            continue;
          }
          const windowEnd = addDaysIso(gd, 30);
          if (!windowEnd) {
            openUnconfirmed83b = true;
            unconfirmed83bGrants.push(`${grant.label} (invalid Grant Date "${grant.grantRawDate}")`);
            continue;
          }

          const inDocFilings = validFilings.filter(
            f => !f.isStandaloneReceipt && f.sourceUri === uriOf(grant.citation) && f.filingDate !== null,
          );
          const inDocMatched = inDocFilings.filter(f => filingMatchesGrant(f, gd));

          const unambiguousInDocTimely = !parsedGrant.ambiguous
            ? inDocMatched.filter(
                f =>
                  !f.parsedFilingDate?.ambiguous &&
                  !f.parsedReferencedGrantDate?.ambiguous &&
                  f.filingDate! >= gd &&
                  f.filingDate! <= windowEnd,
              )
            : [];
          const blockerOf = (f: NormalizedFiling) =>
            filingClearanceBlocker(f, { grantDate: gd, windowEnd }, allDatedGrants, inDocFilings);
          const timelyInDoc = unambiguousInDocTimely.find(f => blockerOf(f) === null);
          const inDocBlocker =
            !timelyInDoc && unambiguousInDocTimely.length > 0 ? blockerOf(unambiguousInDocTimely[0]!) : null;
          if (inDocBlocker) {
            if (nowIso <= windowEnd) openUnconfirmed83b = true;
            unconfirmed83bGrants.push(`${grant.label} (${inDocBlocker})`);
            continue;
          }
          if (timelyInDoc) {
            timely83bGrants.push({
              label: grant.label,
              grantDate: gd,
              filingDate: timelyInDoc.filingDate!,
              daysElapsed: daysBetweenIso(gd, timelyInDoc.filingDate!) ?? 0,
            });
            continue;
          }

          // M8: If any in-document filing or explicitly referencing standalone receipt involves an
          // ambiguous slash date whose candidate readings include 'timely' alongside a non-timely
          // outcome (e.g. timely vs before_grant, timely vs late, or matching vs other_grant), NEVER
          // classify as timely, late, or unfiled — surface both readings in unconfirmed83bGrants for
          // human verification. Conversely, when NO candidate reading is timely (e.g. before_grant vs
          // late), never downgrade to a warning: let it fail critically below while still showing both
          // candidate readings.
          const candidateExplicitReceipts = datedStandaloneReceipts.filter(
            r =>
              !consumedReceiptIds.has(r.id) &&
              r.parsedReferencedGrantDate !== null &&
              r.parsedReferencedGrantDate.candidates.some(rc => parsedGrant.candidates.includes(rc)),
          );
          let divergentAmbiguous: {
            filing: NormalizedFiling;
            maxWindowEnd: string | null;
          } | null = null;
          let lateAmbiguous: {
            filing: NormalizedFiling;
            maxWindowEnd: string | null;
          } | null = null;
          for (const f of [...inDocFilings, ...candidateExplicitReceipts]) {
            const involvesAmbiguity =
              parsedGrant.ambiguous ||
              f.parsedFilingDate?.ambiguous === true ||
              f.parsedReferencedGrantDate?.ambiguous === true;
            if (!involvesAmbiguity) continue;
            const evalRes = evaluateCandidateFilingOutcomes(parsedGrant, f);
            if (evalRes.outcomes.size > 1 && evalRes.outcomes.has('timely')) {
              divergentAmbiguous = { filing: f, maxWindowEnd: evalRes.maxWindowEnd };
              break;
            }
            if (!evalRes.outcomes.has('timely') && evalRes.outcomes.has('late') && !lateAmbiguous) {
              lateAmbiguous = { filing: f, maxWindowEnd: evalRes.maxWindowEnd };
            }
          }
          if (divergentAmbiguous) {
            if (divergentAmbiguous.filing.isStandaloneReceipt) {
              consumedReceiptIds.add(divergentAmbiguous.filing.id);
            }
            const effectiveMaxWindow = divergentAmbiguous.maxWindowEnd ?? windowEnd;
            if (nowIso <= effectiveMaxWindow) openUnconfirmed83b = true;
            const readings = describeAmbiguous83bReadings(parsedGrant, divergentAmbiguous.filing);
            unconfirmed83bGrants.push(
              `${grant.label} (ambiguous ${readings} yields conflicting IRC § 83(b) timeliness readings — confirm exact date before relying on filing status)`,
            );
            continue;
          }

          // If an ambiguous in-document filing has all candidate readings inside the 30-day window,
          // still run normal clearance checks on it (all readings agree on 'timely').
          const agreedAmbiguousTimelyInDoc = inDocMatched.filter(
            f =>
              (parsedGrant.ambiguous ||
                f.parsedFilingDate?.ambiguous === true ||
                f.parsedReferencedGrantDate?.ambiguous === true) &&
              evaluateCandidateFilingOutcomes(parsedGrant, f).outcomes.size === 1 &&
              evaluateCandidateFilingOutcomes(parsedGrant, f).outcomes.has('timely'),
          );
          const agreedTimely = agreedAmbiguousTimelyInDoc.find(f => blockerOf(f) === null);
          const agreedBlocker =
            !agreedTimely && agreedAmbiguousTimelyInDoc.length > 0
              ? blockerOf(agreedAmbiguousTimelyInDoc[0]!)
              : null;
          if (agreedBlocker) {
            if (nowIso <= windowEnd) openUnconfirmed83b = true;
            unconfirmed83bGrants.push(`${grant.label} (${agreedBlocker})`);
            continue;
          }
          if (agreedTimely) {
            timely83bGrants.push({
              label: grant.label,
              grantDate: gd,
              filingDate: agreedTimely.filingDate!,
              daysElapsed: daysBetweenIso(gd, agreedTimely.filingDate!) ?? 0,
            });
            continue;
          }

          const timelyExplicitReceipt = datedStandaloneReceipts.find(
            r =>
              !consumedReceiptIds.has(r.id) &&
              r.referencedGrantDate === gd &&
              r.filingDate! >= gd &&
              r.filingDate! <= windowEnd,
          );
          if (timelyExplicitReceipt) {
            consumedReceiptIds.add(timelyExplicitReceipt.id);
            const receiptBlocker = filingClearanceBlocker(
              timelyExplicitReceipt,
              { grantDate: gd, windowEnd },
              allDatedGrants,
              datedStandaloneReceipts,
            );
            if (receiptBlocker) {
              if (nowIso <= windowEnd) openUnconfirmed83b = true;
              unconfirmed83bGrants.push(`${grant.label} (${receiptBlocker})`);
              continue;
            }
            timely83bGrants.push({
              label: grant.label,
              grantDate: gd,
              filingDate: timelyExplicitReceipt.filingDate!,
              daysElapsed: daysBetweenIso(gd, timelyExplicitReceipt.filingDate!) ?? 0,
            });
            continue;
          }

          if (lateAmbiguous) {
            if (lateAmbiguous.filing.isStandaloneReceipt) {
              consumedReceiptIds.add(lateAmbiguous.filing.id);
            }
            const readings = describeAmbiguous83bReadings(parsedGrant, lateAmbiguous.filing);
            late83bGrants.push(
              `${grant.label} (ambiguous ${readings}; no reading falls within the fatal 30-day statutory window ending ${lateAmbiguous.maxWindowEnd ?? windowEnd})`,
            );
            continue;
          }

          const lateInDoc = inDocMatched.find(f => f.filingDate! > windowEnd);
          const lateExplicitReceipt = datedStandaloneReceipts.find(
            r =>
              !consumedReceiptIds.has(r.id) &&
              r.referencedGrantDate === gd &&
              r.filingDate! > windowEnd,
          );
          const lateFiling = lateInDoc ?? lateExplicitReceipt;
          if (lateFiling) {
            if (lateExplicitReceipt) consumedReceiptIds.add(lateExplicitReceipt.id);
            const elapsed = daysBetweenIso(gd, lateFiling.filingDate!);
            late83bGrants.push(
              `${grant.label} (filed ${lateFiling.filingDate}${elapsed !== null ? `, ${elapsed} days after grant ${gd}` : ''}; missed fatal 30-day deadline ${windowEnd})`,
            );
            continue;
          }

          pendingGrants.push({
            grant,
            grantDate: gd,
            parsedGrantDate: parsedGrant,
            windowEnd,
            inDocFilings,
            inDocMatchedFilings: inDocMatched,
          });
        }

        // Pass 2: Unlinked standalone receipts (1:1 strict match across ALL dated grants)
        const resolvedInPass2 = new Set<PendingGrant>();
        const unlinkedReceipts = datedStandaloneReceipts.filter(
          r =>
            !consumedReceiptIds.has(r.id) &&
            r.referencedGrantDate === null &&
            r.referencedGrantYear === null,
        );

        for (const r of unlinkedReceipts) {
          // M8: Check if any pending grant has divergent candidate outcomes with this unlinked receipt
          const divergentPending = pendingGrants.filter(p => {
            if (resolvedInPass2.has(p)) return false;
            if (!p.parsedGrantDate.ambiguous && !r.parsedFilingDate?.ambiguous) return false;
            const { outcomes } = evaluateCandidateFilingOutcomes(p.parsedGrantDate, r);
            return outcomes.size > 1 && outcomes.has('timely');
          });
          if (divergentPending.length > 0) {
            consumedReceiptIds.add(r.id);
            for (const p of divergentPending) {
              resolvedInPass2.add(p);
              const { maxWindowEnd } = evaluateCandidateFilingOutcomes(p.parsedGrantDate, r);
              if (nowIso <= (maxWindowEnd ?? p.windowEnd)) openUnconfirmed83b = true;
              const readings = describeAmbiguous83bReadings(p.parsedGrantDate, r);
              unconfirmed83bGrants.push(
                `${p.grant.label} (unlinked IRS receipt ${r.sourceLabel} has ambiguous ${readings} yielding conflicting IRC § 83(b) timeliness readings — confirm exact date)`,
              );
            }
            continue;
          }

          const allMatching = allDatedGrants.filter(
            g => r.filingDate! >= g.grantDate && r.filingDate! <= g.windowEnd,
          );
          const pendingMatching = pendingGrants.filter(
            p => !resolvedInPass2.has(p) && r.filingDate! >= p.grantDate && r.filingDate! <= p.windowEnd,
          );
          if (pendingMatching.length === 0) continue;

          consumedReceiptIds.add(r.id);
          const only = pendingMatching[0]!;
          const laterDate = r.quotedDates.find(d => d > only.windowEnd);
          if (allMatching.length === 1 && pendingMatching.length === 1 && laterDate) {
            resolvedInPass2.add(only);
            if (nowIso <= only.windowEnd) openUnconfirmed83b = true;
            unconfirmed83bGrants.push(
              `${only.grant.label} (IRS receipt ${r.sourceLabel} also states ${laterDate}, which is after the window — confirm which date is the IRS filing date)`,
            );
          } else if (allMatching.length === 1 && pendingMatching.length === 1) {
            const p = only;
            resolvedInPass2.add(p);
            timely83bGrants.push({
              label: p.grant.label,
              grantDate: p.grantDate,
              filingDate: r.filingDate!,
              daysElapsed: daysBetweenIso(p.grantDate, r.filingDate!) ?? 0,
            });
          } else {
            for (const p of pendingMatching) {
              resolvedInPass2.add(p);
              if (nowIso <= p.windowEnd) openUnconfirmed83b = true;
              unconfirmed83bGrants.push(
                `${p.grant.label} (unlinked IRS receipt ${r.sourceLabel} dated ${r.filingDate} names no grant and matches ${allMatching.length} grants; one filing clears only one grant — confirm which grant was filed)`,
              );
            }
          }
        }

        // Pass 3: Classify remaining unresolved grants
        for (const p of pendingGrants) {
          if (resolvedInPass2.has(p)) continue;
          const { grant, grantDate, windowEnd, inDocFilings, inDocMatchedFilings } = p;

          const rejectedOtherGrantFilings = inDocFilings.filter(f => !filingMatchesGrant(f, grantDate));
          if (rejectedOtherGrantFilings.length > 0 && inDocMatchedFilings.length === 0) {
            unfiled83bGrants.push(
              `${grant.label} (IRS filing on ${rejectedOtherGrantFilings.map(f => f.filingDate).join(', ')} references a different grant; no timely IRS election confirmed for ${grantDate})`,
            );
            continue;
          }

          if (
            inDocMatchedFilings.length > 0 &&
            inDocMatchedFilings.every(f => f.filingDate! < grantDate)
          ) {
            const detail = inDocMatchedFilings
              .map(f =>
                f.parsedFilingDate?.ambiguous
                  ? `${f.parsedFilingDate.raw} (${f.parsedFilingDate.candidates.join(' or ')})`
                  : f.filingDate,
              )
              .join(', ');
            unfiled83bGrants.push(
              `${grant.label} (only earlier filing date ${detail} found before grant date ${grantDate}; no timely election for this grant)`,
            );
            continue;
          }

          const hasDatelessForGrant = datelessReceipts.some(
            rf =>
              rf.sourceUri === uriOf(grant.citation) ||
              rf.referencedGrantDate === grantDate,
          );
          if (hasDatelessForGrant) {
            if (nowIso <= windowEnd) openUnconfirmed83b = true;
            unconfirmed83bGrants.push(
              `${grant.label} (IRS filing or receipt mentioned without a parseable filing date to confirm within ${grantDate}..${windowEnd})`,
            );
            continue;
          }

          unfiled83bGrants.push(grant.label);
        }

        const late83b = late83bGrants.length > 0;
        const unfiled83b = unfiled83bGrants.length > 0;
        const unconfirmed83b = unconfirmed83bGrants.length > 0;
        const has83bMention = grants83b.length > 0;
        const is83bFiled = has83bMention && !late83b && !unfiled83b && !unconfirmed83b;
        const hasShortPte =
          emp.postTerminationExerciseDays !== null &&
          emp.postTerminationExerciseDays !== undefined &&
          emp.postTerminationExerciseDays <= 90;

        const gaps: string[] = [];
        if (!emp.hasEmploymentDoc) gaps.push('No employment offer or equity grant record found');
        if (late83b) {
          gaps.push(
            `LATE IRC § 83(b) election for ${late83bGrants.join('; ')} — statutory 30-day deadline expired; immediate CPA/tax counsel review required`,
          );
        }
        if (unfiled83b) {
          gaps.push(
            `Unconfirmed IRC § 83(b) election for ${unfiled83bGrants.join(', ')} (fatal 30-day IRS deadline; verified filing date within grantDate..grantDate+30 required)`,
          );
        }
        if (unconfirmed83b) {
          gaps.push(
            `IRC § 83(b) window unverified for ${unconfirmed83bGrants.join('; ')} — supply both Grant Date and IRS filing/postmark date`,
          );
        }
        if (hasShortPte) {
          gaps.push(`Short post-termination option exercise window (${emp.postTerminationExerciseDays} days <= 90 days)`);
        }
        if (emp.hasNonCompete) gaps.push('Post-employment non-compete restriction present');
        if (emp.hasBroadIpAssignmentWithoutOutsideCarveout) {
          gaps.push('Broad IP assignment missing statutory outside-inventions carve-out (e.g. Cal. Lab. Code § 2870)');
        }
        const reviewNote = groundingReviewNote(
          issuesForDomain(envelope.groundingIssues, 'employmentEquity.'),
        );
        if (reviewNote) gaps.push(reviewNote);

        if (gaps.length > 0) {
          const isHardFailure = late83b || unfiled83b || emp.hasNonCompete || !emp.hasEmploymentDoc;
          return {
            passed: false,
            status: isHardFailure ? 'fail' : 'warn',
            severity: late83b || unfiled83b ? 'critical' : unconfirmed83b || emp.hasNonCompete ? 'high' : 'medium',
            title: late83b
              ? 'URGENT: Late IRC § 83(b) Election Detected (Past 30-Day Statutory Window)'
              : unfiled83b
                ? 'URGENT: IRC § 83(b) Election Window & Equity Review Required'
                : unconfirmed83b
                  ? 'IRC § 83(b) Filing Window Unconfirmed — Date Verification Required'
                  : 'Employment & Equity Terms Require Attention',
            summary: `${gaps.length} employment/equity issue(s) under PERS-EMP-02: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            clockIds: empClockIds,
            evidence: {
              hasEmploymentDoc: emp.hasEmploymentDoc,
              has83bMention,
              is83bFiled,
              late83b,
              unfiled83b,
              unconfirmed83b,
              openUnconfirmed83b,
              evaluatedGrantCount: grants83b.length,
              timely83bGrants,
              late83bGrants,
              unfiled83bGrants,
              unconfirmed83bGrants,
              hasShortPte,
              hasNonCompete: emp.hasNonCompete,
              missingOutsideInventionCarveout: emp.hasBroadIpAssignmentWithoutOutsideCarveout,
              gaps,
              ...(ambiguousDates.length > 0 ? { ambiguousDates } : {}),
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        const timelyDetail =
          timely83bGrants.length > 0
            ? ` (${timely83bGrants.map(g => `${g.filingDate} within 30d of ${g.grantDate}`).join('; ')})`
            : '';

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title:
            timely83bGrants.length > 0
              ? 'Filing date found within window — confirm'
              : 'Employment & Equity Records Found — Confirm Originals',
          summary:
            timely83bGrants.length > 0
              ? `IRS § 83(b) filing date found within 30-day window${timelyDetail} — confirm original signed election and USPS certified mail postmark receipt (${empClockIds.length} tracked tax/vesting clock(s) under PERS-EMP-02).`
              : `Employment and equity records found with ${empClockIds.length} tracked tax/vesting clock(s) under PERS-EMP-02 — confirm signed originals.`,
          factIds,
          normIds,
          clockIds: empClockIds,
          evidence: {
            hasEmploymentDoc: emp.hasEmploymentDoc,
            is83bFiled,
            timely83bGrants,
            empClockCount: empClockIds.length,
            proseConfirmOnly: true,
            ...(ambiguousDates.length > 0 ? { ambiguousDates } : {}),
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-pers-insurance-declarations',
      name: 'Personal Insurance Declarations Verifier',
      description: 'Evaluates grounded insurance declarations for lapses, low liability limits (< $300k), umbrella coverage, and renewal clocks.',
      severity: 'medium',
      blocking: false,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      citedEvidence: facts => getPersonalSemanticEnvelope(facts)?.data?.insurance,
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['PERS-INS-03']);
        const docFacts = sourceDocFacts(facts);
        const insClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-insurance-renewal');
        const insClockIds = insClocks.map(c => c.id);
        const envelope = getPersonalSemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Personal Insurance Semantic Analysis Not Run',
            normCitation: 'PERS-INS-03',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
            clockIds: insClockIds,
          });
        }

        const ins = envelope.data.insurance;
        const factIds = citedFactIdsOrAll(
          [
            ...ins.citations,
            ...ins.lapsedPolicies.map(p => p.citation),
            ...ins.policyExpirations.map(p => p.citation),
            ins.umbrellaCitation,
            ins.liabilityLimitCitation,
          ],
          facts,
          docFacts,
        );

        const gaps: string[] = [];
        const hasLapsed = ins.lapsedPolicies.length > 0;
        const limit = ins.primaryLiabilityLimitUsd ?? null;
        const lowLimit = limit !== null && limit < 300_000;

        if (!ins.hasInsuranceDoc) gaps.push('No personal insurance declarations page found');
        if (hasLapsed) {
          gaps.push(`Lapsed, cancelled, or expired policy: ${ins.lapsedPolicies.map(p => p.description).join('; ')}`);
        }
        if (!ins.hasActiveUmbrella) gaps.push('No active personal umbrella liability policy documented');
        if (lowLimit) {
          gaps.push(`Primary personal liability limit ($${limit!.toLocaleString('en-US')}) is below $300,000 baseline`);
        }
        if (ins.hasInsuranceDoc && insClockIds.length === 0) {
          gaps.push('No insurance renewal review Clock tracked');
        }
        const reviewNote = groundingReviewNote(issuesForDomain(envelope.groundingIssues, 'insurance.'));
        if (reviewNote) gaps.push(reviewNote);

        if (gaps.length > 0) {
          return {
            passed: false,
            status: hasLapsed || !ins.hasInsuranceDoc ? 'fail' : 'warn',
            severity: hasLapsed ? 'high' : 'medium',
            title: 'Personal Insurance Coverage / Renewal Gaps Detected',
            summary: `${gaps.length} insurance finding(s) under PERS-INS-03: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            clockIds: insClockIds,
            evidence: {
              hasInsuranceDoc: ins.hasInsuranceDoc,
              hasLapsed,
              hasUmbrella: ins.hasActiveUmbrella,
              liabilityLimit: limit,
              insClockCount: insClockIds.length,
              gaps,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Personal Insurance Declarations Found — Confirm Active Coverage & Dates',
          summary: `Personal insurance declarations including umbrella coverage and ${insClockIds.length} renewal clock(s) verified with citations under PERS-INS-03 — confirm active policy status and limits.`,
          factIds,
          normIds,
          clockIds: insClockIds,
          evidence: {
            hasInsuranceDoc: ins.hasInsuranceDoc,
            hasUmbrella: ins.hasActiveUmbrella,
            liabilityLimit: limit,
            insClockCount: insClockIds.length,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },

    {
      id: 'verify-pers-estate-checklist',
      name: 'Personal Estate & Beneficiary Checklist Verifier',
      description: 'Evaluates grounded core estate readiness (will/trust, durable financial POA, advance healthcare directive, beneficiary designations).',
      severity: 'high',
      blocking: false,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      citedEvidence: facts => getPersonalSemanticEnvelope(facts)?.data?.estate,
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['PERS-ESTATE-04']);
        const docFacts = sourceDocFacts(facts);
        const envelope = getPersonalSemanticEnvelope(facts);

        if (!envelope || envelope.status !== 'ok' || !envelope.data) {
          return semanticAnalysisNotRunOutput({
            title: 'Personal Estate Semantic Analysis Not Run',
            normCitation: 'PERS-ESTATE-04',
            status: envelope?.status === 'error' ? 'error' : 'not_run',
            reason: envelope?.reason,
            factIds: docFacts.map(f => f.id),
            normIds,
          });
        }

        const est = envelope.data.estate;
        const factIds = citedFactIdsOrAll(
          [
            est.willOrTrust.citation,
            est.durableFinancialPoa.citation,
            est.advanceHealthcareDirective.citation,
            est.beneficiaryDesignations.citation,
          ],
          facts,
          docFacts,
        );

        const hasWillOrTrust = est.willOrTrust.status === 'executed';
        const hasPoa = est.durableFinancialPoa.status === 'executed';
        const hasHealthcare = est.advanceHealthcareDirective.status === 'executed';
        const hasBeneficiaries = est.beneficiaryDesignations.status === 'executed';

        const missing: string[] = [];
        if (!hasWillOrTrust) missing.push('Executed Will or Revocable Trust');
        if (!hasPoa) missing.push('Durable Financial Power of Attorney');
        if (!hasHealthcare) missing.push('Advance Healthcare Directive / Proxy');
        if (!hasBeneficiaries) missing.push('Verified Account Beneficiary Designations');

        if (missing.length > 0) {
          return {
            passed: false,
            status: missing.length >= 2 ? 'fail' : 'warn',
            severity: missing.length >= 2 ? 'high' : 'medium',
            title: 'Personal Estate Checklist Incomplete',
            summary: `${missing.length} core estate item(s) missing or unexecuted under PERS-ESTATE-04: ${missing.join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              hasWillOrTrust,
              hasPoa,
              hasHealthcare,
              hasBeneficiaries,
              missing,
              groundingIssues: envelope.groundingIssues,
              providerId: envelope.providerId,
            },
          };
        }

        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Personal Estate Checklist Items Found — Confirm Executed Originals',
          summary:
            'Will/trust, durable financial POA, advance healthcare directive, and beneficiary designations verified with verbatim citations under PERS-ESTATE-04 — confirm executed originals and account records.',
          factIds,
          normIds,
          evidence: {
            hasWillOrTrust,
            hasPoa,
            hasHealthcare,
            hasBeneficiaries,
            proseConfirmOnly: true,
            providerId: envelope.providerId,
          },
        };
      },
    },
  ],

  artifactGenerators: [
    {
      id: 'gen-pers-audit-action-plan',
      name: 'Personal Legal Health Action Plan Generator',
      description: 'Drafts a prioritized personal legal checklist covering lease opt-out notices, equity/83(b) deadlines, insurance gaps, and estate items.',
      artifactKind: 'memo',
      actKind: 'personal_legal_action_plan',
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
          `# Personal Legal Health Action Plan — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          `- **Open Findings:** ${gaps.length}`,
          `- **Tracked Personal Deadlines (Clocks):** ${clocks.length}`,
          '',
          '## Priority Findings & Next Steps',
          '',
        ];

        for (const g of gaps) {
          const citations = g.output.normIds.map(id => normMap.get(id)?.citation ?? id).join(', ');
          lines.push(`### ${g.output.title} [${g.output.status.toUpperCase()} / ${(g.output.severity ?? g.verifier.severity).toUpperCase()}]`);
          lines.push(`- **Verifier:** \`${g.verifier.id}\` · **Standard:** ${citations || 'none'}`);
          lines.push(`- **Finding:** ${g.output.summary}`);
          lines.push(`- **Cited Facts:** ${g.output.factIds.join(', ') || 'none'}`);
          lines.push('');
        }

        if (clocks.length > 0) {
          lines.push('## Calendarized Personal Legal Clocks', '');
          for (const c of clocks) {
            lines.push(`- **${c.computedDeadline}** [${c.consequenceSeverity.toUpperCase()}]: ${c.triggerEvent}`);
          }
          lines.push('');
        }

        return {
          fileName: 'personal-legal-action-plan.md',
          artifactKind: 'memo',
          title: `Personal Legal Action Plan (${gaps.length} item${gaps.length === 1 ? '' : 's'})`,
          summary: `Prioritized personal legal health action plan covering ${gaps.map(g => g.verifier.id).join(', ')}.`,
          content: `${lines.join('\n')}\n`,
          findingVerifierIds: gaps.map(g => g.verifier.id),
          preconditions: [
            {
              id: 'pre:pers:actor_review',
              description: 'Personal vault owner review required before executing notices or filings.',
              satisfied: false,
            },
          ],
        };
      },
    },
    {
      id: 'gen-pers-83b-checklist',
      name: 'IRC § 83(b) Election Filing Checklist Generator',
      description: 'Generates an urgent IRC § 83(b) filing checklist whenever an unconfirmed 83(b) election window is detected.',
      artifactKind: 'memo',
      actKind: 'section_83b_filing_checklist',
      generate({ runId, matterId, actor, clocks, verifierResults }) {
        const emp = verifierResults.find(v => v.verifier.id === 'verify-pers-employment-equity');
        if (
          !emp ||
          (emp.output.evidence?.['unfiled83b'] !== true &&
            emp.output.evidence?.['openUnconfirmed83b'] !== true)
        ) {
          return null;
        }

        const electionClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-83b-election');
        const deadlineLine =
          electionClocks.length > 0
            ? electionClocks.map(c => `${c.computedDeadline} (${c.triggerEvent})`).join('; ')
            : '30 calendar days from grant/purchase date (verify exact date on Stock Purchase Agreement)';

        const content = [
          `# URGENT: IRC § 83(b) Election Filing Checklist — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Vault Owner:** ${actor.name} (\`${actor.id}\`)`,
          `- **Computed Fatal Deadline:** ${deadlineLine}`,
          '',
          '> **Note:** This checklist is generated by local software for recordkeeping and workflow tracking — confirm tax elections and IRS filing addresses with your CPA or tax counsel.',
          '',
          '## Filing Steps (Must Be Postmarked Within 30 Calendar Days — No Extensions)',
          '- [ ] Complete IRS Form 15620 (or signed § 83(b) election statement) with exact share count, FMV, purchase price, and grant/purchase date.',
          '- [ ] Mail original signed election to the applicable IRS Service Center via USPS Certified Mail with Return Receipt Requested (retain stamped postmark receipt).',
          '- [ ] Deliver a signed copy of the election to the company equity administrator / legal team.',
          '- [ ] Save scanned copy of signed election + USPS certified mail receipt into this Personal Vault folder and re-run `audit.personal`.',
          '',
        ].join('\n');

        return {
          fileName: 'section-83b-filing-checklist.md',
          artifactKind: 'memo',
          title: 'Urgent IRC § 83(b) Election Filing Checklist',
          summary: `Fatal 30-day IRC § 83(b) election checklist (${deadlineLine}).`,
          content,
          findingVerifierIds: ['verify-pers-employment-equity'],
          clockIds: electionClocks.map(c => c.id),
          preconditions: [
            {
              id: 'pre:pers:cpa_verify_83b',
              description: 'Verify grant date, FMV, and IRS mailing address before postmarking § 83(b) election.',
              satisfied: false,
            },
          ],
        };
      },
    },
  ],

  processes: [
    {
      id: 'audit.personal',
      name: 'Personal Legal Health Audit',
      description:
        'Audits a Personal Vault folder using SemanticExtractor for grounded extraction across leases, employment/equity & IRC § 83(b) filings, insurance, and estate documents, paired with deterministic Kernel statutory/calendar math and L2 gates.',
      taskClass: 'process.audit.personal',
      supportedVaultKinds: ['personal'],
      normSourceIds: ['ns-personal-audit-baseline'],
      clockRuleIds: [
        'clk-pers-83b-election',
        'clk-pers-vesting-cliff',
        'clk-pers-lease-opt-out',
        'clk-pers-insurance-renewal',
      ],
      verifierIds: [
        'verify-pers-residential-lease',
        'verify-pers-employment-equity',
        'verify-pers-insurance-declarations',
        'verify-pers-estate-checklist',
      ],
      artifactGeneratorIds: ['gen-pers-audit-action-plan', 'gen-pers-83b-checklist'],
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

        let envelope: StoredSemanticEnvelope<GroundedPersonalAudit>;
        if (!semanticExtractor) {
          envelope = {
            status: 'not_run',
            reason:
              effectiveLocality === 'local_only'
                ? 'No local LLM provider (e.g. Ollama or LM Studio) is configured for this local_only vault.'
                : 'No LLM provider is configured for semantic personal legal extraction.',
            groundingIssues: [],
          };
        } else {
          const res = await semanticExtractor.extract<PersonalAuditExtraction>({
            taskId: PERSONAL_AUDIT_TASK_ID,
            lawPackId: 'personal.audit',
            processId: 'audit.personal',
            matterId,
            matterLocality: effectiveLocality,
            documents,
            instructions: PERSONAL_AUDIT_INSTRUCTIONS,
            schemaDescription: PERSONAL_AUDIT_SCHEMA_DESC,
            outputSchema: PersonalAuditExtractionSchema,
            inputs,
          });
          envelope = toSemanticEnvelope(res, data => groundPersonalAuditExtraction(data, documents));
        }

        const fact: UpsertFactInput = {
          id: `${PERSONAL_SEMANTIC_FACT_PREFIX}${matterId}`,
          matterId,
          content:
            envelope.status === 'ok'
              ? `Semantic extraction completed for audit.personal via ${envelope.providerId ?? 'extractor'} across ${documents.length} document chunk(s) (${envelope.groundingIssues.length} grounding warning(s)).`
              : `Semantic extraction ${envelope.status} for audit.personal: ${envelope.reason ?? 'no provider available'}.`,
          data: { semanticExtraction: envelope },
          sourceRef: {
            kind: 'manual',
            uri: `semantic://personal.audit/${matterId}`,
            label: 'Personal Audit Semantic Extraction',
          },
          epistemicStatus: 'asserted',
          asOf: now.toISOString(),
        };
        return [fact];
      },
    },
  ],
};
