import type { UpsertClockInput } from '@counsel-os/kernel';
import type { LawPack } from '../lawpack';
import {
  COMMON_DATE_FRAGMENT,
  DEFAULT_MODAL_OR_PRESCRIPTIVE_RE,
  DEFAULT_RECORD_NEGATION_RE,
  addDaysIso,
  addYearsIso,
  computeNoticeDeadlineIso,
  daysBetweenIso,
  extractLabeledDates,
  extractNoticeWindow,
  factFileLabel,
  formatUnconfirmedClockNotice,
  normIdsByCitation,
  parseDateToIso,
  safeSlug,
  selectRelevantFacts,
  splitSentences,
  textDerivedClockMeta,
} from './shared';

const GRANT_DATE_LABEL =
  'grant\\s+date|purchase\\s+date|early[\\s-]exercise\\s+date|stock\\s+issuance\\s+date';

const SECTION_83B_NEGATION_OR_UNCONFIRMED_RE =
  /\b(?:not|never|unfiled|unsubmitted|pending|hasn't|haven't|didn't|did\s+not|have\s+not|has\s+not|failed\s+to|forgot\s+to|missed|yet\s+to|still\s+need|no\s+(?:record|proof|receipt)|unconfirmed|unsigned|draft|blank|template|cannot\s+locate|can't\s+locate|unable\s+to\s+locate|late\s+filing|untimely)\b/i;

const SECTION_83B_MODAL_OR_INSTRUCTIONAL_RE =
  /\b(?:must\s+be|shall\s+be|should\s+be|may\s+be|can\s+be|will\s+be|would\s+be|could\s+be|might\s+be|to\s+be|needs?\s+to\s+be|has\s+to\s+be|ought\s+to\s+be|is\s+to\s+be|must\s+file|shall\s+file|should\s+file|may\s+file|can\s+file|could\s+file|might\s+file|will\s+file|would\s+file|to\s+file|need\s+to\s+file|needs\s+to\s+file|plan(?:s|ning)?\s+to\s+file|intend(?:s|ing)?\s+to\s+file|responsible\s+for|sole\s+responsibility|within\s+(?:30|thirty(?:\s*\(30\))?)\s+(?:calendar\s+)?days|if\s+(?:you|purchaser|recipient|grantee|employee|filed|submitted)|for\s+example|e\.g\.|hypothetical|valid\s+only\s+(?:when|if)|effective\s+only\s+(?:when|if)|only\s+(?:when|if)\s+(?:filed|submitted|mailed|postmarked)|when\s+filed|once\s+filed|unless\s+filed|is\s+valid\s+only|requires?\s+filing|to\s+qualify|in\s+order\s+to|eligible\s+to\s+file|option\s+to\s+file|consult\s+(?:your\s+)?tax|instructions?\s+for)\b/i;

/**
 * Rejects sentences where the 83(b) form was mailed/sent/returned to the employee/purchaser
 * (not directly to the IRS) or where the IRS is named only as a future filing destination.
 */
const SECTION_83B_NON_IRS_RECIPIENT_OR_FUTURE_RE =
  /\b(?:(?:mailed|sent|delivered|transmitted|returned|forwarded|provided|gave)\b[^.!?\n]{0,60}\b(?:back\s+)?to\s+(?:the\s+)?(?:purchaser|employee|grantee|recipient|participant|founder|holder|optionee|company|employer|you|him|her|them)\b|for\s+(?:later\s+|your\s+)?(?:filing|submission|mailing|delivery|sending)\s+(?:with|to)\s+(?:the\s+)?(?:irs|internal\s+revenue\s+service)|with\s+instructions?\s+to\s+(?:file|mail|submit|send))\b/i;

/**
 * Requires explicit IRS / Internal Revenue Service as recipient or issuing authority.
 * Mailing/sending an 83(b) form to Purchaser/Employee/Company does NOT satisfy this check.
 */
const SECTION_83B_IRS_RECIPIENT_RE =
  /\b(?:(?:filed|submitted|mailed|sent|delivered|transmitted|postmarked)\b[^.!?\n]{0,80}\b(?:with|to)\s+(?:the\s+)?(?:irs|internal\s+revenue\s+service)|(?:with|to)\s+(?:the\s+)?(?:irs|internal\s+revenue\s+service)\b[^.!?\n]{0,60}\b(?:filed|submitted|mailed|sent|delivered|transmitted|postmarked)|(?:irs|internal\s+revenue\s+service)\s+(?:filing\s+)?(?:receipt|stamp|stamped|confirmation|service\s+center))\b/i;

const SECTION_83B_PAST_EVIDENCE_RE = new RegExp(
  `(?:(?:timely\\s+)?(?:filed|submitted|mailed|postmarked|sent)\\b[^.!?\\n]{0,90}\\b(?:on\\s+${COMMON_DATE_FRAGMENT}|via\\s+(?:usps\\s+)?certified\\s+mail|certified\\s+mail\\s+receipt|return\\s+receipt|postmark\\s+receipt|irs\\s+stamp|confirmation\\s+(?:number|#)|tracking\\s+(?:number|#))|\\b(?:certified\\s+mail\\s+receipt|return\\s+receipt|stamped\\s+postmark|irs\\s+(?:filing\\s+)?receipt|proof\\s+of\\s+(?:timely\\s+)?filing)\\b|\\b(?:was|has\\s+been)\\s+(?:timely\\s+)?(?:filed|submitted|mailed|postmarked)\\s+(?:with|to)\\s+(?:the\\s+)?(?:irs|internal\\s+revenue\\s+service)|\\b(?:filing|filed|submission|mailing|postmark(?:ed)?)\\s+date\\s*[:\\-]\\s*${COMMON_DATE_FRAGMENT}|\\bdate\\s+(?:filed|submitted|mailed|postmarked)\\s*[:\\-]\\s*${COMMON_DATE_FRAGMENT})`,
  'i',
);

const SECTION_83B_DATELESS_RECEIPT_RE =
  /\b(?:certified\s+mail\s+receipt|return\s+receipt|stamped\s+postmark|irs\s+(?:filing\s+)?receipt|proof\s+of\s+(?:timely\s+)?filing)\b/i;

const FILING_DATE_PATTERNS = [
  new RegExp(`(?:filed|submitted|mailed|postmarked|sent)[^.!?\\n]{0,90}?\\bon\\s+(${COMMON_DATE_FRAGMENT})`, 'gi'),
  new RegExp(`\\bon\\s+(${COMMON_DATE_FRAGMENT})[^.!?\\n]{0,60}?\\b(?:filed|submitted|mailed|postmarked|sent)\\b`, 'gi'),
  new RegExp(`(?:filing|filed|submission|mailing|postmark(?:ed)?)\\s+date\\s*[:\\-]\\s*(${COMMON_DATE_FRAGMENT})`, 'gi'),
  new RegExp(`date\\s+(?:filed|submitted|mailed|postmarked)\\s*[:\\-]\\s*(${COMMON_DATE_FRAGMENT})`, 'gi'),
];

const SENTENCE_GRANT_DATE_BEFORE_RE = new RegExp(
  `(${COMMON_DATE_FRAGMENT})\\s+(?:equity\\s+|stock\\s+|restricted\\s+stock\\s+|rsa\\s+|option\\s+)?(?:grant|award|purchase)\\b`,
  'gi',
);
const SENTENCE_GRANT_DATE_AFTER_RE = new RegExp(
  `\\b(?:grant|award|purchase)\\s+(?:dated|of|on|made\\s+on|from)\\s+(${COMMON_DATE_FRAGMENT})`,
  'gi',
);
const SENTENCE_GRANT_YEAR_RE =
  /\b(19\d{2}|20\d{2})\s+(?:equity\s+|stock\s+|restricted\s+stock\s+|rsa\s+|option\s+)?(?:grant|award)\b/gi;

export interface Section83bFilingEvidence {
  id: string;
  sourceFactId: string;
  sourceLabel: string;
  filingDate: string;
  referencedGrantDates: string[];
  referencedGrantYears: string[];
}

function extractGrantReferences(text: string): { dates: string[]; years: string[] } {
  const dates = new Set<string>(extractLabeledDates(text, GRANT_DATE_LABEL));
  const years = new Set<string>();

  for (const re of [SENTENCE_GRANT_DATE_BEFORE_RE, SENTENCE_GRANT_DATE_AFTER_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const iso = m[1] ? parseDateToIso(m[1]) : null;
      if (iso) dates.add(iso);
    }
  }

  SENTENCE_GRANT_YEAR_RE.lastIndex = 0;
  let ym: RegExpExecArray | null;
  while ((ym = SENTENCE_GRANT_YEAR_RE.exec(text)) !== null) {
    if (ym[1]) years.add(ym[1]);
  }

  return { dates: [...dates].sort(), years: [...years].sort() };
}

function filingMatchesGrant(filing: Section83bFilingEvidence, grantDate: string): boolean {
  if (filing.referencedGrantDates.length > 0 && !filing.referencedGrantDates.includes(grantDate)) {
    return false;
  }
  if (filing.referencedGrantYears.length > 0 && !filing.referencedGrantYears.includes(grantDate.slice(0, 4))) {
    return false;
  }
  return true;
}

/**
 * Returns true ONLY when `text` contains affirmative past-tense proof of an IRS § 83(b) filing
 * sent/filed WITH THE IRS (e.g. "filed with the IRS on <date>", "IRS filing receipt").
 * Rejects forms merely mailed to Purchaser/Employee/Company, modal/instructional language, and negations.
 */
export function hasAffirmative83bFilingEvidence(text: string): boolean {
  const docMentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\))/i.test(text);
  const docHasIrsRecipient = SECTION_83B_IRS_RECIPIENT_RE.test(text);
  for (const sentence of splitSentences(text)) {
    const mentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\)|\belection\b)/i.test(sentence);
    const isLabeledFilingLine =
      docMentions83b &&
      docHasIrsRecipient &&
      /\b(?:(?:filing|filed|submission|mailing|postmark(?:ed)?)\s+date|date\s+(?:filed|submitted|mailed|postmarked))\s*[:\-]/i.test(
        sentence,
      );
    if (!mentions83b && !isLabeledFilingLine) continue;
    if (SECTION_83B_NEGATION_OR_UNCONFIRMED_RE.test(sentence)) continue;
    if (SECTION_83B_MODAL_OR_INSTRUCTIONAL_RE.test(sentence)) continue;
    if (SECTION_83B_NON_IRS_RECIPIENT_OR_FUTURE_RE.test(sentence)) continue;
    if (!isLabeledFilingLine && !SECTION_83B_IRS_RECIPIENT_RE.test(sentence)) continue;
    if (SECTION_83B_PAST_EVIDENCE_RE.test(sentence) || isLabeledFilingLine) return true;
  }
  return false;
}

/**
 * Extracts structured IRS § 83(b) filing evidence entries, each carrying its canonical filing date
 * and any grant date/year explicitly named in the sentence (or parent receipt file).
 */
export function extractAffirmative83bFilings(
  text: string,
  sourceFactId = 'inline',
  sourceLabel = 'inline',
  inheritDocGrantRefs = false,
): Section83bFilingEvidence[] {
  const entries: Section83bFilingEvidence[] = [];
  const docMentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\))/i.test(text);
  const docHasIrsRecipient = SECTION_83B_IRS_RECIPIENT_RE.test(text);
  const docRefs = inheritDocGrantRefs ? extractGrantReferences(text) : { dates: [], years: [] };
  let idx = 0;

  for (const sentence of splitSentences(text)) {
    const mentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\)|\belection\b)/i.test(sentence);
    const isLabeledFilingLine =
      docMentions83b &&
      docHasIrsRecipient &&
      /\b(?:(?:filing|filed|submission|mailing|postmark(?:ed)?)\s+date|date\s+(?:filed|submitted|mailed|postmarked))\s*[:\-]/i.test(
        sentence,
      );
    if (!mentions83b && !isLabeledFilingLine) continue;
    if (SECTION_83B_NEGATION_OR_UNCONFIRMED_RE.test(sentence)) continue;
    if (SECTION_83B_MODAL_OR_INSTRUCTIONAL_RE.test(sentence)) continue;
    if (SECTION_83B_NON_IRS_RECIPIENT_OR_FUTURE_RE.test(sentence)) continue;
    if (!isLabeledFilingLine && !SECTION_83B_IRS_RECIPIENT_RE.test(sentence)) continue;
    if (!SECTION_83B_PAST_EVIDENCE_RE.test(sentence) && !isLabeledFilingLine) continue;

    const sentenceRefs = extractGrantReferences(sentence);
    const referencedGrantDates =
      sentenceRefs.dates.length > 0 ? sentenceRefs.dates : docRefs.dates;
    const referencedGrantYears =
      sentenceRefs.years.length > 0 ? sentenceRefs.years : docRefs.years;

    const sentenceDates = new Set<string>();
    for (const pattern of FILING_DATE_PATTERNS) {
      pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(sentence)) !== null) {
        const iso = m[1] ? parseDateToIso(m[1]) : null;
        if (iso) sentenceDates.add(iso);
      }
    }

    for (const filingDate of [...sentenceDates].sort()) {
      idx += 1;
      entries.push({
        id: `${sourceFactId}:83b:${idx}:${filingDate}`,
        sourceFactId,
        sourceLabel,
        filingDate,
        referencedGrantDates,
        referencedGrantYears,
      });
    }
  }
  return entries;
}

/**
 * Extracts canonical `YYYY-MM-DD` IRS § 83(b) filing dates from affirmative, non-negated,
 * non-instructional IRS filing sentences.
 */
export function extractAffirmative83bFilingDates(text: string): string[] {
  return [...new Set(extractAffirmative83bFilings(text).map(e => e.filingDate))].sort();
}

function hasDateless83bReceiptMention(text: string): boolean {
  const docMentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\))/i.test(text);
  for (const sentence of splitSentences(text)) {
    const mentions83b = /(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\)|\belection\b)/i.test(sentence);
    if (!mentions83b && !docMentions83b) continue;
    if (SECTION_83B_NEGATION_OR_UNCONFIRMED_RE.test(sentence)) continue;
    if (SECTION_83B_MODAL_OR_INSTRUCTIONAL_RE.test(sentence)) continue;
    if (SECTION_83B_DATELESS_RECEIPT_RE.test(sentence)) return true;
  }
  return false;
}

function hasExplicit83bNegation(text: string): boolean {
  for (const sentence of splitSentences(text)) {
    if (!/(?:\b83\(b\)(?!\w)|\bsection\s+83\(b\)|\belection\b)/i.test(sentence)) continue;
    if (SECTION_83B_NEGATION_OR_UNCONFIRMED_RE.test(sentence)) return true;
  }
  return false;
}

interface EquityGrantUnit {
  factId: string;
  label: string;
  grantDate: string | null;
  text: string;
}

/** Splits an equity document into per-grant units when multiple grant dates appear in one file. */
function splitEquityGrantUnits(factId: string, label: string, content: string): EquityGrantUnit[] {
  const allGrantDates = extractLabeledDates(content, GRANT_DATE_LABEL);
  if (allGrantDates.length <= 1) {
    return [{ factId, label, grantDate: allGrantDates[0] ?? null, text: content }];
  }

  // Split into sections by blank lines or markdown headings; if multiple grants sit in the same
  // paragraph/list without blank lines, split at each line carrying a grant date.
  const blocks = content
    .split(/\n\s*\n+/)
    .map(b => b.trim())
    .filter(Boolean);

  const units: EquityGrantUnit[] = [];
  for (const block of blocks) {
    const blockDates = extractLabeledDates(block, GRANT_DATE_LABEL);
    if (blockDates.length === 0) continue;
    if (blockDates.length === 1) {
      units.push({
        factId,
        label: `${label} (grant ${blockDates[0]})`,
        grantDate: blockDates[0]!,
        text: block,
      });
    } else {
      // Multiple grants inside one contiguous block — partition by line containing a grant date
      const lines = block.split(/\r?\n/);
      let currentLines: string[] = [];
      let currentDate: string | null = null;
      for (const line of lines) {
        const lineDates = extractLabeledDates(line, GRANT_DATE_LABEL);
        if (lineDates.length > 0 && currentDate !== null) {
          units.push({
            factId,
            label: `${label} (grant ${currentDate})`,
            grantDate: currentDate,
            text: currentLines.join('\n'),
          });
          currentLines = [line];
          currentDate = lineDates[0]!;
        } else {
          if (lineDates.length > 0 && currentDate === null) currentDate = lineDates[0]!;
          currentLines.push(line);
        }
      }
      if (currentDate !== null) {
        units.push({
          factId,
          label: `${label} (grant ${currentDate})`,
          grantDate: currentDate,
          text: currentLines.join('\n'),
        });
      }
    }
  }

  if (units.length === 0) {
    return allGrantDates.map(gd => ({
      factId,
      label: `${label} (grant ${gd})`,
      grantDate: gd,
      text: content,
    }));
  }
  return units;
}

function parseDollarLimit(text: string): number | null {
  const m = /(?:liability\s+limit|personal\s+liability|bodily\s+injury|coverage\s+limit)\s*[:\-]?\s*\$\s*([\d,]+)(?:\s*(k|thousand|m|million))?/i.exec(
    text,
  );
  if (!m) return null;
  let val = Number(m[1]!.replace(/,/g, ''));
  if (!Number.isFinite(val)) return null;
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 'm' || unit === 'million') val *= 1_000_000;
  else if (unit === 'k' || unit === 'thousand') val *= 1_000;
  return val;
}

/**
 * K4 LawPack 3: `personal.audit` (`audit.personal` — Personal Vault).
 *
 * Audits a personal legal folder across four core household legal domains:
 * 1. Residential lease (renewal opt-out window, security deposit, holdover/habitability traps)
 * 2. Employment & equity offer (fatal 30-day IRC § 83(b) election window, vesting cliff, PTE window, outside-inventions carve-out, non-compete)
 * 3. Personal insurance declarations (home/renters, auto, umbrella coverage, liability limits, renewal dates)
 * 4. Estate checklist (will/trust, durable financial POA, advance healthcare directive, beneficiary designations)
 *
 * Emits a cited Proof & Gap Matrix, Kernel Clocks (opt-out, renewals, tax/vesting deadlines),
 * and draft Personal Action Plan / § 83(b) Filing Checklist Remediation Acts.
 */
export const PERSONAL_AUDIT_LAWPACK: LawPack = {
  id: 'personal.audit',
  version: '1.0.0',
  name: 'Personal Legal Health Audit LawPack',
  description:
    'Audits a personal legal folder covering residential leases, employment/equity offers & 83(b)/vesting deadlines, insurance declarations, and core estate documents.',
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
      description: 'Computes the strict fatal 30-calendar-day IRC § 83(b) election filing deadline from grant or early-exercise purchase date.',
      triggerEvent: 'Restricted stock grant or early-exercise purchase date',
      offsetDays: 30,
      jurisdiction: 'US-FED',
      consequenceSeverity: 'fatal',
      governingNormId: 'norm:pers:emp-02',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (!/(?:\b83\(b\)(?!\w)|\brestricted\s+stock\b|\bearly[\s-]exercise\b|\brsa\b)/i.test(f.content)) continue;
          const grantDates = extractLabeledDates(f.content, GRANT_DATE_LABEL);
          for (const gd of grantDates) {
            const deadline = addDaysIso(gd, 30);
            if (!deadline) continue;
            const id = `clk:${matterId}:pers-83b:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `FATAL IRC § 83(b) election filing deadline (30d after ${gd}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:pers:emp-02',
              jurisdiction: 'US-FED',
              computedDeadline: deadline,
              consequenceSeverity: 'fatal',
              status: 'open',
              description: `Strict 30-day statutory deadline under IRC § 83(b) from grant/purchase date ${gd} (${f.sourceRef.uri}) — confirm this date.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({ grantDate: gd, sourceFactId: f.id }),
            });
          }
        }
        return clocks;
      },
    },
    {
      id: 'clk-pers-vesting-cliff',
      name: 'Equity 1-Year Vesting Cliff Date',
      description: 'Tracks the 1-year equity vesting cliff milestone from explicit cliff date or vesting commencement date.',
      triggerEvent: 'Equity 1-year vesting cliff milestone',
      offsetDays: 365,
      jurisdiction: 'US-FED',
      consequenceSeverity: 'forfeiture',
      governingNormId: 'norm:pers:emp-02',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          const explicitCliffs = extractLabeledDates(
            f.content,
            'cliff\\s+date|first\\s+vesting\\s+date',
          );
          const startDates = extractLabeledDates(
            f.content,
            'vesting\\s+commencement\\s+date|vesting\\s+start\\s+date',
          );
          const cliffDates = [
            ...explicitCliffs,
            ...startDates.map(d => addYearsIso(d, 1)).filter((d): d is string => d !== null),
          ];
          for (const cliff of cliffDates) {
            const id = `clk:${matterId}:pers-vesting-cliff:${cliff}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Equity 1-year vesting cliff milestone (${cliff}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:pers:emp-02',
              jurisdiction: 'US-FED',
              computedDeadline: cliff,
              consequenceSeverity: 'forfeiture',
              status: 'open',
              description: `Equity cliff vesting milestone derived from ${f.sourceRef.uri} — confirm this date.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({ cliffDate: cliff, sourceFactId: f.id }),
            });
          }
        }
        return clocks;
      },
    },
    {
      id: 'clk-pers-lease-opt-out',
      name: 'Residential Lease Renewal Opt-Out Deadline',
      description: 'Computes the advance non-renewal notice deadline prior to residential lease expiration.',
      triggerEvent: 'Residential lease expiration / non-renewal notice window',
      offsetDays: -60,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:pers:lease-01',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (!/\b(?:lease|landlord|tenant|premises|rent|apartment)\b/i.test(`${f.sourceRef.uri} ${f.content}`)) {
            continue;
          }
          const endDates = extractLabeledDates(
            f.content,
            'lease\\s+(?:end|expiration)\\s+date|lease\\s+expires?\\s+on|term\\s+ends?\\s+on|expiration\\s+date|auto(?:matically)?[\\s-]*renews?\\s+on|renews?\\s+automatically\\s+on',
          );
          if (endDates.length === 0) continue;
          const notice = extractNoticeWindow(f.content, 60);
          for (const endDate of endDates) {
            const computed = computeNoticeDeadlineIso(endDate, notice);
            if (!computed) continue;
            const { deadline, effectiveDays: noticeDays } = computed;
            const id = `clk:${matterId}:pers-lease-opt-out:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Residential lease non-renewal notice due (${noticeDays}d before ${endDate}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:pers:lease-01',
              jurisdiction: 'US-GEN',
              computedDeadline: deadline,
              consequenceSeverity: 'auto_renew',
              status: 'open',
              description: `Lease ends ${endDate}; ${noticeDays}-day advance opt-out notice due ${deadline} (${f.sourceRef.uri})${notice.reason ? ` — ${notice.reason}` : ' — confirm this date'}.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({
                leaseEndDate: endDate,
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
      id: 'clk-pers-insurance-renewal',
      name: 'Personal Insurance Policy Renewal Review Clock',
      description: 'Computes 30-day advance review deadline before personal insurance policy expiration.',
      triggerEvent: 'Personal insurance policy renewal / expiration date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:pers:ins-03',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          if (!/\b(?:insurance|policy|umbrella|renters|homeowners|auto\s+policy|declarations?)\b/i.test(`${f.sourceRef.uri} ${f.content}`)) {
            continue;
          }
          const dates = extractLabeledDates(
            f.content,
            'policy\\s+(?:expiration|end|renewal)\\s+date|coverage\\s+(?:ends|through)|expires?\\s+on',
          );
          const slug = safeSlug(factFileLabel(f), 20);
          for (const exp of dates) {
            const deadline = addDaysIso(exp, -30);
            if (!deadline) continue;
            const id = `clk:${matterId}:pers-ins-renewal:${slug}:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Insurance policy renewal review (30d before ${exp}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:pers:ins-03',
              jurisdiction: 'US-GEN',
              computedDeadline: deadline,
              consequenceSeverity: 'penalty',
              status: 'open',
              description: `Policy expires ${exp}; 30-day coverage review clock derived from ${f.sourceRef.uri} — confirm this date.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({ expirationDate: exp, sourceFactId: f.id }),
            });
          }
        }
        return clocks;
      },
    },
  ],

  deterministicVerifiers: [
    {
      id: 'verify-pers-residential-lease',
      name: 'Residential Lease & Renewal Verifier',
      description: 'Audits residential lease terms for opt-out clocks, auto-renewal traps, habitability waivers, and punitive holdover clauses.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['PERS-LEASE-01']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /lease|landlord|tenant|premises|security\s+deposit|rent|apartment/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const leaseClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out');
        const leaseClockIds = leaseClocks.map(c => c.id);

        const gaps: string[] = [];
        const hasLeaseDoc = /\b(?:residential\s+lease|lease\s+agreement|landlord|tenant)\b/i.test(corpus);
        const hasHabitabilityWaiver =
          /\b(?:waives?\s+(?:any\s+)?(?:warranty\s+of\s+)?habitability|as-is\s+and\s+waives?\s+all\s+repair\s+rights)\b/i.test(
            corpus,
          );
        const hasPunitiveHoldover =
          /\b(?:holdover\s+rent\s+(?:of|at|equals?)\s+(?:200%|250%|300%|double|triple)|200%\s+of\s+(?:monthly\s+)?rent)\b/i.test(
            corpus,
          );
        const hasLongAutoRenew =
          /\b(?:auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically)\b/i.test(corpus) &&
          leaseClocks.some(c => typeof c.metadata?.['noticeDays'] === 'number' && c.metadata['noticeDays'] >= 60);
        const noticeReviewClocks = leaseClocks.filter(c => c.metadata?.['noticeWindowNeedsReview'] === true);

        if (!hasLeaseDoc) gaps.push('No residential lease agreement found in personal folder');
        if (hasLeaseDoc && leaseClockIds.length === 0) {
          gaps.push('No lease expiration / non-renewal opt-out Clock extracted');
        }
        if (hasHabitabilityWaiver) gaps.push('Potential unlawful tenant waiver of habitability / repair rights');
        if (hasPunitiveHoldover) gaps.push('Punitive holdover rent multiplier (>= 200%) detected');
        if (hasLongAutoRenew) gaps.push('Long residential auto-renewal opt-out window (60–90+ days)');
        for (const clk of noticeReviewClocks) {
          const reason =
            typeof clk.metadata?.['noticeWindowReason'] === 'string'
              ? clk.metadata['noticeWindowReason']
              : 'Lease renewal notice window requires manual verification';
          gaps.push(reason);
        }

        const clockConfirm = formatUnconfirmedClockNotice(leaseClocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        if (gaps.length > 0) {
          return {
            passed: false,
            status: hasHabitabilityWaiver || !hasLeaseDoc || leaseClockIds.length === 0 ? 'fail' : 'warn',
            severity: hasHabitabilityWaiver ? 'high' : 'medium',
            title: 'Residential Lease Risks & Notice Gaps Detected',
            summary: `${gaps.length} lease issue(s) under PERS-LEASE-01: ${gaps.join('; ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds: leaseClockIds,
            evidence: {
              hasLeaseDoc,
              leaseClockCount: leaseClockIds.length,
              hasHabitabilityWaiver,
              hasPunitiveHoldover,
              hasLongAutoRenew,
              gaps,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        // Prose-only evidence in audit.personal is capped at WARN ("found, confirm") so text-only
        // checks never display as a green PASS without human confirmation.
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Residential Lease Found — Confirm Terms & Dates',
          summary: `Residential lease reviewed in prose with ${leaseClockIds.length} opt-out notice clock(s) and no high-risk flags under PERS-LEASE-01 — confirm executed lease terms.${clockSuffix}`,
          factIds,
          normIds,
          clockIds: leaseClockIds,
          evidence: {
            hasLeaseDoc,
            leaseClockCount: leaseClockIds.length,
            proseConfirmOnly: true,
            unconfirmedClocks: clockConfirm.unconfirmedClocks,
          },
        };
      },
    },

    {
      id: 'verify-pers-employment-equity',
      name: 'Employment, Equity & IRC § 83(b) Verifier',
      description:
        'Checks employment offer & equity grant for fatal 30-day § 83(b) election windows, vesting cliffs, post-termination exercise windows, outside-inventions carve-outs, and non-competes.',
      severity: 'critical',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-pers-audit-action-plan', 'gen-pers-83b-checklist'],
      run({ facts, norms, clocks, now }) {
        const nowIso = now.toISOString().slice(0, 10);
        const normIds = normIdsByCitation(norms, ['PERS-EMP-02']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /offer\s+letter|employment|equity|stock\s+option|restricted\s+stock|83\(b\)|vesting|exercise\s+window|piia|non-compete/i,
        );
        const scopedFacts = matched.length > 0 ? matched : facts;
        const corpus = scopedFacts.map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const empClocks = clocks.filter(
          c =>
            c.metadata?.['clockRuleId'] === 'clk-pers-83b-election' ||
            c.metadata?.['clockRuleId'] === 'clk-pers-vesting-cliff',
        );
        const empClockIds = empClocks.map(c => c.id);
        const clockConfirm = formatUnconfirmedClockNotice(empClocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        const gaps: string[] = [];
        const hasEmploymentDoc = /\b(?:offer\s+letter|employment\s+agreement|equity\s+grant|stock\s+option|restricted\s+stock|stock\s+purchase\s+agreement)\b/i.test(
          corpus,
        );

        // Evaluate IRC § 83(b) filing evidence PER GRANT with strict statutory date-window validation:
        // - Require explicit IRS recipient evidence (`filed/mailed/submitted with/to the IRS`).
        // - Require a parsed filing date satisfying `grantDate <= filingDate <= grantDate + 30`.
        // - Reject filings whose sentence/receipt names a DIFFERENT grant date or year.
        // - Enforce 1:1 matching: one filing clears AT MOST one grant; an unlinked receipt that
        //   could match >1 grant warns instead of clearing either.
        const equity83bFacts = scopedFacts.filter(f =>
          /(?:\b83\(b\)(?!\w)|\brestricted\s+stock\b|\bearly[\s-]exercise\b|\brsa\b)/i.test(f.content),
        );

        const isStandaloneReceiptFact = (content: string): boolean => {
          const hasReceiptEvidence =
            hasAffirmative83bFilingEvidence(content) || hasDateless83bReceiptMention(content);
          if (!hasReceiptEvidence) return false;
          const isGrantAgreement =
            /\b(?:restricted\s+stock\s+(?:purchase\s+)?agreement|stock\s+purchase\s+agreement|stock\s+option\s+agreement|offer\s+letter|employment\s+agreement|equity\s+grant\s+agreement|vesting\s+schedule|vesting\s+commencement|cliff\s+date|early[\s-]exercise\s+agreement)\b/i.test(
              content,
            );
          if (isGrantAgreement) return false;
          const mentionsReceiptHeader =
            /\b(?:filing\s+receipt|irs\s+(?:filing\s+)?receipt|certified\s+mail\s+receipt|return\s+receipt)\b/i.test(
              content,
            );
          if (mentionsReceiptHeader) return true;
          return !/\b(?:restricted\s+stock|early[\s-]exercise|equity\s+grant|stock\s+purchase)\b/i.test(content);
        };

        const receiptEntries: Section83bFilingEvidence[] = [];
        const datelessReceiptFacts: Array<{ factId: string; label: string; referencedGrantDates: string[] }> = [];

        for (const f of scopedFacts) {
          if (!isStandaloneReceiptFact(f.content)) continue;
          const label = factFileLabel(f);
          const filings = extractAffirmative83bFilings(f.content, f.id, label, true);
          if (filings.length > 0) {
            receiptEntries.push(...filings);
          } else if (hasDateless83bReceiptMention(f.content) || hasAffirmative83bFilingEvidence(f.content)) {
            datelessReceiptFacts.push({
              factId: f.id,
              label,
              referencedGrantDates: extractGrantReferences(f.content).dates,
            });
          }
        }

        const grantUnits: EquityGrantUnit[] = [];
        for (const f of equity83bFacts) {
          if (isStandaloneReceiptFact(f.content)) continue;
          grantUnits.push(...splitEquityGrantUnits(f.id, factFileLabel(f), f.content));
        }

        const has83bMention = grantUnits.length > 0;
        const late83bGrants: string[] = [];
        const unfiled83bGrants: string[] = [];
        const unconfirmed83bGrants: string[] = [];
        const timely83bGrants: Array<{ label: string; grantDate: string; filingDate: string; daysElapsed: number }> = [];

        interface PendingGrantUnit {
          unit: EquityGrantUnit;
          grantDate: string;
          windowEnd: string;
          inDocFilings: Section83bFilingEvidence[];
          inDocMatchedFilings: Section83bFilingEvidence[];
        }

        const pendingUnits: PendingGrantUnit[] = [];
        const allDatedGrants: Array<{ unit: EquityGrantUnit; grantDate: string; windowEnd: string }> = [];
        const consumedReceiptIds = new Set<string>();
        let openUnconfirmed83b = false;

        // Pre-index ALL dated grant units so Pass 2 checks window ambiguity across the ENTIRE
        // portfolio (including grants already cleared in Pass 1).
        for (const unit of grantUnits) {
          if (!unit.grantDate) continue;
          const windowEnd = addDaysIso(unit.grantDate, 30);
          if (windowEnd) {
            allDatedGrants.push({ unit, grantDate: unit.grantDate, windowEnd });
          }
        }

        // Pass 1: In-document IRS filings and explicitly grant-linked standalone receipt filings (1:1)
        for (const unit of grantUnits) {
          if (!unit.grantDate) {
            if (hasExplicit83bNegation(unit.text)) {
              unfiled83bGrants.push(`${unit.label} (grant date missing; election marked unfiled)`);
            } else {
              openUnconfirmed83b = true;
              unconfirmed83bGrants.push(
                `${unit.label} (missing parseable Grant Date — cannot verify 30-day IRC § 83(b) window)`,
              );
            }
            continue;
          }

          const windowEnd = addDaysIso(unit.grantDate, 30);
          if (!windowEnd) {
            openUnconfirmed83b = true;
            unconfirmed83bGrants.push(`${unit.label} (invalid Grant Date "${unit.grantDate}")`);
            continue;
          }

          const inDocFilings = extractAffirmative83bFilings(unit.text, unit.factId, unit.label, false);
          const inDocMatchedFilings = inDocFilings.filter(f => filingMatchesGrant(f, unit.grantDate!));

          // 1a. Timely in-document IRS filing
          const timelyInDoc = inDocMatchedFilings.find(
            f => f.filingDate >= unit.grantDate! && f.filingDate <= windowEnd,
          );
          if (timelyInDoc) {
            timely83bGrants.push({
              label: unit.label,
              grantDate: unit.grantDate,
              filingDate: timelyInDoc.filingDate,
              daysElapsed: daysBetweenIso(unit.grantDate, timelyInDoc.filingDate) ?? 0,
            });
            continue;
          }

          // 1b. Timely explicitly-linked standalone receipt (names this grantDate; consumed 1:1)
          const timelyExplicitReceipt = receiptEntries.find(
            r =>
              !consumedReceiptIds.has(r.id) &&
              r.sourceFactId !== unit.factId &&
              r.referencedGrantDates.includes(unit.grantDate!) &&
              r.filingDate >= unit.grantDate! &&
              r.filingDate <= windowEnd,
          );
          if (timelyExplicitReceipt) {
            consumedReceiptIds.add(timelyExplicitReceipt.id);
            timely83bGrants.push({
              label: unit.label,
              grantDate: unit.grantDate,
              filingDate: timelyExplicitReceipt.filingDate,
              daysElapsed: daysBetweenIso(unit.grantDate, timelyExplicitReceipt.filingDate) ?? 0,
            });
            continue;
          }

          // 1c. Late in-document or explicitly-linked receipt filing (> grantDate + 30)
          const lateInDoc = inDocMatchedFilings.find(f => f.filingDate > windowEnd);
          const lateExplicitReceipt = receiptEntries.find(
            r =>
              !consumedReceiptIds.has(r.id) &&
              r.sourceFactId !== unit.factId &&
              r.referencedGrantDates.includes(unit.grantDate!) &&
              r.filingDate > windowEnd,
          );
          const lateFiling = lateInDoc ?? lateExplicitReceipt;
          if (lateFiling) {
            if (lateExplicitReceipt) consumedReceiptIds.add(lateExplicitReceipt.id);
            const elapsed = daysBetweenIso(unit.grantDate, lateFiling.filingDate);
            late83bGrants.push(
              `${unit.label} (filed ${lateFiling.filingDate}${elapsed !== null ? `, ${elapsed} days after grant ${unit.grantDate}` : ''}; missed fatal 30-day deadline ${windowEnd})`,
            );
            continue;
          }

          pendingUnits.push({
            unit,
            grantDate: unit.grantDate,
            windowEnd,
            inDocFilings,
            inDocMatchedFilings,
          });
        }

        // Pass 2: Unlinked standalone receipts (name NO grant date or year).
        // Count window matches across ALL grant units (including those already cleared in Pass 1).
        // One unlinked receipt can clear at most one grant ONLY when exactly one grant in the entire
        // portfolio falls within its 30-day window; otherwise WARN on every still-pending grant
        // (and preserve the 83(b) filing checklist while its deadline is still open).
        const resolvedInPass2 = new Set<PendingGrantUnit>();
        const unlinkedReceipts = receiptEntries.filter(
          r =>
            !consumedReceiptIds.has(r.id) &&
            r.referencedGrantDates.length === 0 &&
            r.referencedGrantYears.length === 0,
        );

        for (const r of unlinkedReceipts) {
          const allMatching = allDatedGrants.filter(
            g =>
              r.sourceFactId !== g.unit.factId &&
              r.filingDate >= g.grantDate &&
              r.filingDate <= g.windowEnd,
          );
          const pendingMatching = pendingUnits.filter(
            p =>
              !resolvedInPass2.has(p) &&
              r.sourceFactId !== p.unit.factId &&
              r.filingDate >= p.grantDate &&
              r.filingDate <= p.windowEnd,
          );
          if (pendingMatching.length === 0) continue;

          consumedReceiptIds.add(r.id);
          if (allMatching.length === 1 && pendingMatching.length === 1) {
            const p = pendingMatching[0]!;
            resolvedInPass2.add(p);
            timely83bGrants.push({
              label: p.unit.label,
              grantDate: p.grantDate,
              filingDate: r.filingDate,
              daysElapsed: daysBetweenIso(p.grantDate, r.filingDate) ?? 0,
            });
          } else {
            for (const p of pendingMatching) {
              resolvedInPass2.add(p);
              if (nowIso <= p.windowEnd) {
                openUnconfirmed83b = true;
              }
              unconfirmed83bGrants.push(
                `${p.unit.label} (unlinked IRS receipt ${r.sourceLabel} dated ${r.filingDate} names no grant and matches ${allMatching.length} grants; one filing clears only one grant — confirm which grant was filed)`,
              );
            }
          }
        }

        // Pass 3: Classify remaining unresolved grant units
        for (const p of pendingUnits) {
          if (resolvedInPass2.has(p)) continue;
          const { unit, grantDate, windowEnd, inDocFilings, inDocMatchedFilings } = p;

          // Filings in-doc that explicitly named a different grant date/year cannot clear this grant
          const rejectedOtherGrantFilings = inDocFilings.filter(f => !filingMatchesGrant(f, grantDate));
          if (rejectedOtherGrantFilings.length > 0 && inDocMatchedFilings.length === 0) {
            unfiled83bGrants.push(
              `${unit.label} (IRS filing on ${rejectedOtherGrantFilings.map(f => f.filingDate).join(', ')} references a different grant; no timely IRS election confirmed for ${grantDate})`,
            );
            continue;
          }

          // Only filing dates strictly BEFORE this grantDate belong to an earlier grant, not this grant
          const hasOnlyEarlierGrantDates =
            inDocMatchedFilings.length > 0 && inDocMatchedFilings.every(f => f.filingDate < grantDate);
          if (hasOnlyEarlierGrantDates) {
            unfiled83bGrants.push(
              `${unit.label} (only earlier filing date ${inDocMatchedFilings.map(f => f.filingDate).join(', ')} found before grant date ${grantDate}; no timely election for this grant)`,
            );
            continue;
          }

          // Dateless IRS filing claim or dateless certified mail receipt explicitly for this grant -> warn (NEVER pass)
          const hasDatelessReceiptForGrant = datelessReceiptFacts.some(
            rf => rf.factId !== unit.factId && rf.referencedGrantDates.includes(grantDate),
          );
          if (
            (hasAffirmative83bFilingEvidence(unit.text) && inDocFilings.length === 0) ||
            hasDatelessReceiptForGrant
          ) {
            if (nowIso <= windowEnd) {
              openUnconfirmed83b = true;
            }
            unconfirmed83bGrants.push(
              `${unit.label} (filing or receipt mentioned without a parseable IRS filing date to confirm within ${grantDate}..${windowEnd})`,
            );
            continue;
          }

          unfiled83bGrants.push(unit.label);
        }

        const late83b = late83bGrants.length > 0;
        const unfiled83b = unfiled83bGrants.length > 0;
        const unconfirmed83b = unconfirmed83bGrants.length > 0;
        const is83bFiled = has83bMention && !late83b && !unfiled83b && !unconfirmed83b;
        const hasShortPte =
          /\b(?:post[\s-]termination\s+exercise|pte|exercise\s+period)[^\n.]{0,60}\b(?:30|60|90)\s+days?\b/i.test(
            corpus,
          );
        const hasNonCompete =
          /\b(?:non-compete|covenant\s+not\s+to\s+compete)\b/i.test(corpus) &&
          !/\bno\s+non-compete|without\s+(?:a\s+)?non-compete\b/i.test(corpus);
        const missingOutsideInventionCarveout =
          /\b(?:invention\s+assignment|assigns?\s+all\s+inventions?)\b/i.test(corpus) &&
          !/\b(?:2870|outside\s+inventions?\s+carve-?out|own\s+time\s+without\s+(?:using\s+)?company\s+(?:equipment|resources)|prior\s+inventions?\s+exhibit)\b/i.test(
            corpus,
          );

        if (!hasEmploymentDoc) gaps.push('No employment offer or equity grant record found');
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
        if (hasShortPte) gaps.push('Short post-termination option exercise window (<= 90 days)');
        if (hasNonCompete) gaps.push('Post-employment non-compete restriction present');
        if (missingOutsideInventionCarveout) {
          gaps.push('Broad IP assignment missing statutory outside-inventions carve-out (e.g. Cal. Lab. Code § 2870)');
        }

        if (gaps.length > 0) {
          const isHardFailure = late83b || unfiled83b || hasNonCompete || !hasEmploymentDoc;
          return {
            passed: false,
            status: isHardFailure ? 'fail' : 'warn',
            severity: late83b || unfiled83b ? 'critical' : unconfirmed83b || hasNonCompete ? 'high' : 'medium',
            title: late83b
              ? 'URGENT: Late IRC § 83(b) Election Detected (Past 30-Day Statutory Window)'
              : unfiled83b
                ? 'URGENT: IRC § 83(b) Election Window & Equity Review Required'
                : unconfirmed83b
                  ? 'IRC § 83(b) Filing Window Unconfirmed — Date Verification Required'
                  : 'Employment & Equity Terms Require Attention',
            summary: `${gaps.length} employment/equity issue(s) under PERS-EMP-02: ${gaps.join('; ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds: empClockIds,
            evidence: {
              hasEmploymentDoc,
              has83bMention,
              is83bFiled,
              late83b,
              unfiled83b,
              unconfirmed83b,
              openUnconfirmed83b,
              evaluatedGrantCount: grantUnits.length,
              timely83bGrants,
              late83bGrants,
              unfiled83bGrants,
              unconfirmed83bGrants,
              hasShortPte,
              hasNonCompete,
              missingOutsideInventionCarveout,
              gaps,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        const timelyDetail =
          timely83bGrants.length > 0
            ? ` (${timely83bGrants.map(g => `${g.filingDate} within 30d of ${g.grantDate}`).join('; ')})`
            : '';

        // Prose-only evidence in audit.personal is capped at WARN ("found, confirm") so text-only
        // checks never display as a green PASS without human confirmation.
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
              ? `IRS § 83(b) filing date found within 30-day window${timelyDetail} — confirm original signed election and USPS certified mail postmark receipt (${empClockIds.length} tracked tax/vesting clock(s) under PERS-EMP-02).${clockSuffix}`
              : `Employment and equity records found in prose with ${empClockIds.length} tracked tax/vesting clock(s) under PERS-EMP-02 — confirm signed originals.${clockSuffix}`,
          factIds,
          normIds,
          clockIds: empClockIds,
          evidence: {
            hasEmploymentDoc,
            is83bFiled,
            timely83bGrants,
            empClockCount: empClockIds.length,
            proseConfirmOnly: true,
            unconfirmedClocks: clockConfirm.unconfirmedClocks,
          },
        };
      },
    },

    {
      id: 'verify-pers-insurance-declarations',
      name: 'Personal Insurance Declarations Verifier',
      description: 'Checks renters/homeowners, auto, and umbrella insurance declarations for lapses, low liability limits, and tracked renewal clocks.',
      severity: 'medium',
      blocking: false,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['PERS-INS-03']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /insurance|declarations?|umbrella|renters|homeowners|auto\s+policy|liability\s+limit/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const insClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-insurance-renewal');
        const insClockIds = insClocks.map(c => c.id);
        const clockConfirm = formatUnconfirmedClockNotice(insClocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        const gaps: string[] = [];
        const hasInsuranceDoc = /\b(?:insurance|declarations?\s+page|policy\s+number|renters\s+policy|homeowners\s+policy|auto\s+policy)\b/i.test(
          corpus,
        );
        const hasLapsed = splitSentences(corpus).some(s => {
          if (
            /\b(?:unless|if|may\s+be|might\s+be|can\s+be|could\s+be|will\s+be|would\s+be|not\s+(?:lapsed|expired|cancelled|canceled|terminated))\b/i.test(
              s,
            )
          ) {
            return false;
          }
          return (
            /\b(?:policy|policies|umbrella|coverage|homeowners|renters|auto)\b[^.!?\n]{0,60}\b(?:(?:was|were|is|are|has\s+been|have\s+been)\s+)?(?:lapsed|expired|cancelled|canceled|terminated|non-renewed|revoked|suspended|ended)\b/i.test(
              s,
            ) ||
            /\b(?:lapsed|expired|cancelled|canceled|terminated|non-renewed)\s+(?:insurance\s+)?(?:policy|policies|coverage|umbrella)\b/i.test(
              s,
            ) ||
            /\bstatus\s*[:\-]\s*(?:lapsed|expired|cancelled|canceled|terminated|inactive)\b/i.test(s)
          );
        });
        const hasUmbrella = splitSentences(corpus).some(
          s =>
            /\bumbrella\s+(?:policy|coverage|liability)\b/i.test(s) &&
            !/\bno\s+umbrella|umbrella\s*(?:[:\-]|\s+coverage\s*[:\-])\s*(?:none|missing|not\s+carried)|(?:should|must|need\s+to|plan\s+to|intend\s+to|will)\s+(?:get|buy|purchase|obtain|add)\s+(?:an?\s+)?umbrella\b/i.test(
              s,
            ) &&
            !DEFAULT_RECORD_NEGATION_RE.test(s),
        );
        const limit = parseDollarLimit(corpus);
        const lowLimit = limit !== null && limit < 300_000;

        if (!hasInsuranceDoc) gaps.push('No personal insurance declarations page found');
        if (hasLapsed) gaps.push('Lapsed, cancelled, or expired insurance policy detected');
        if (!hasUmbrella) gaps.push('No active personal umbrella liability policy documented');
        if (lowLimit) gaps.push(`Primary personal liability limit ($${limit!.toLocaleString('en-US')}) is below $300,000 baseline`);
        if (hasInsuranceDoc && insClockIds.length === 0) gaps.push('No insurance renewal review Clock tracked');

        if (gaps.length > 0) {
          return {
            passed: false,
            status: hasLapsed || !hasInsuranceDoc ? 'fail' : 'warn',
            severity: hasLapsed ? 'high' : 'medium',
            title: 'Personal Insurance Coverage / Renewal Gaps Detected',
            summary: `${gaps.length} insurance finding(s) under PERS-INS-03: ${gaps.join('; ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds: insClockIds,
            evidence: {
              hasInsuranceDoc,
              hasLapsed,
              hasUmbrella,
              liabilityLimit: limit,
              insClockCount: insClockIds.length,
              gaps,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        // Prose-only evidence in audit.personal is capped at WARN ("found, confirm").
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Personal Insurance Declarations Found — Confirm Active Coverage & Dates',
          summary: `Personal insurance declarations including umbrella mention and ${insClockIds.length} renewal clock(s) found in prose under PERS-INS-03 — confirm active policy status and limits.${clockSuffix}`,
          factIds,
          normIds,
          clockIds: insClockIds,
          evidence: {
            hasInsuranceDoc,
            hasUmbrella,
            liabilityLimit: limit,
            insClockCount: insClockIds.length,
            proseConfirmOnly: true,
            unconfirmedClocks: clockConfirm.unconfirmedClocks,
          },
        };
      },
    },

    {
      id: 'verify-pers-estate-checklist',
      name: 'Personal Estate & Beneficiary Checklist Verifier',
      description: 'Audits core estate readiness (will/trust, durable financial POA, advance healthcare directive, beneficiary designations).',
      severity: 'high',
      blocking: false,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-pers-audit-action-plan'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['PERS-ESTATE-04']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /estate|will\b|revocable\s+trust|power\s+of\s+attorney|healthcare\s+directive|beneficiar/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');

        const isDone = (itemRe: RegExp): boolean => {
          const lines = corpus.split(/\r?\n/);
          for (const line of lines) {
            if (!itemRe.test(line)) continue;
            if (
              DEFAULT_RECORD_NEGATION_RE.test(line) ||
              DEFAULT_MODAL_OR_PRESCRIPTIVE_RE.test(line) ||
              /\b(?:missing|none|not\s+(?:completed|executed|signed|designated|located|found|in\s+place)|unsigned|unexecuted|pending|todo|needed|outdated|no\s+(?:will|trust|power\s+of\s+attorney|poa|healthcare\s+directive|beneficiar)|have\s+no|never\s+(?:executed|signed|completed))\b/i.test(
                line,
              )
            ) {
              return false;
            }
            if (/^\s*-\s*\[\s\]/.test(line)) return false;
            if (
              /^\s*-\s*\[[xX]\]/.test(line) ||
              /\b(?:executed|signed|notarized|completed|verified|updated|designated|on\s+file|in\s+place|active)\b/i.test(
                line,
              )
            ) {
              return true;
            }
          }
          return false;
        };

        const hasWillOrTrust = isDone(/\b(?:last\s+will|will\s+and\s+testament|revocable\s+(?:living\s+)?trust|will\/trust)\b/i);
        const hasPoa = isDone(/\b(?:durable\s+(?:financial\s+)?power\s+of\s+attorney|financial\s+poa)\b/i);
        const hasHealthcare = isDone(/\b(?:advance\s+healthcare\s+directive|healthcare\s+proxy|living\s+will)\b/i);
        const hasBeneficiaries = isDone(/\bbeneficiar(?:y|ies)\b/i);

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
            },
          };
        }

        // Prose-only evidence in audit.personal is capped at WARN ("found, confirm").
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Personal Estate Checklist Items Found — Confirm Executed Originals',
          summary:
            'Will/trust, durable financial POA, advance healthcare directive, and beneficiary designations found in prose under PERS-ESTATE-04 — confirm executed originals and account records.',
          factIds,
          normIds,
          evidence: { hasWillOrTrust, hasPoa, hasHealthcare, hasBeneficiaries, proseConfirmOnly: true },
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
            v.output.evidence?.['proseConfirmOnly'] !== true,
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
        'Audits a Personal Vault folder (residential lease, employment/equity offer & IRC § 83(b)/vesting windows, insurance declarations, and estate checklist) to emit a cited Proof & Gap Matrix, fatal/renewal Kernel Clocks, and action plans.',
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
    },
  ],
};
