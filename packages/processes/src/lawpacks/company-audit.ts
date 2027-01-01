import type { UpsertClockInput } from '@counsel-os/kernel';
import { scanTextBrackets } from '@counsel-os/documents';
import type { LawPack } from '../lawpack';
import {
  COMMON_DATE_FRAGMENT,
  DEFAULT_MODAL_OR_PRESCRIPTIVE_RE,
  DEFAULT_RECORD_NEGATION_RE,
  addDaysIso,
  assessDocumentEvidence,
  computeNoticeDeadlineIso,
  daysBetweenIso,
  detectPartialCoverage,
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

const CAP_TABLE_TOPIC_RE =
  /\b(?:cap(?:italization)?\s+table|stock\s+ledger|shareholder\s+register|equity\s+ledger)\b/i;

function detectStaleCapTable(corpus: string, now: Date): string | null {
  const nowIso = now.toISOString().slice(0, 10);
  const nowYear = now.getUTCFullYear();
  const fullDateRe = new RegExp(`(${COMMON_DATE_FRAGMENT})`, 'gi');
  const bareYearRe = /\b(?:in|as\s+of|updated(?:\s+in)?|reconciled(?:\s+in)?|dated|from)\s+(19\d{2}|20\d{2})\b/gi;

  let sawStaleExplicit = false;
  let sawFreshDate = false;
  let staleLabels: string[] = [];

  for (const sentence of splitSentences(corpus)) {
    if (!CAP_TABLE_TOPIC_RE.test(sentence)) continue;
    if (/\b(?:outdated|stale|unreconciled|not\s+current|needs?\s+(?:updating|update|reconciliation))\b/i.test(sentence)) {
      sawStaleExplicit = true;
    }

    let matchedFullDate = false;
    fullDateRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = fullDateRe.exec(sentence)) !== null) {
      const iso = m[1] ? parseDateToIso(m[1]) : null;
      if (!iso) continue;
      matchedFullDate = true;
      const ageDays = daysBetweenIso(iso, nowIso);
      if (ageDays !== null && ageDays > 365) {
        staleLabels.push(iso);
      } else {
        sawFreshDate = true;
      }
    }

    if (!matchedFullDate) {
      bareYearRe.lastIndex = 0;
      while ((m = bareYearRe.exec(sentence)) !== null) {
        const year = Number(m[1]);
        if (!Number.isInteger(year)) continue;
        if (nowYear - year >= 2) {
          staleLabels.push(String(year));
        } else {
          sawFreshDate = true;
        }
      }
    }
  }

  if (sawStaleExplicit) return 'Capitalization table is marked outdated or unreconciled';
  if (staleLabels.length > 0 && !sawFreshDate) {
    return `Capitalization table appears stale (last updated ${staleLabels[staleLabels.length - 1]}) — current reconciliation required`;
  }
  return null;
}

const BLANK_OR_UNEXECUTED_FORM_RE =
  /\b(?:blank\s+form|template\s+(?:piia|ciiaa|ip\s+assignment|agreement|dpa|form)|unexecuted\s+(?:form|template|piia|agreement)|nobody\s+(?:has\s+)?(?:executed|signed)|no\s+one\s+(?:has\s+)?(?:executed|signed)|not\s+(?:yet\s+)?(?:executed|signed)\s+(?:this|the)\s+(?:form|template|agreement))\b/i;

const NEGATED_UNLIMITED_LIABILITY_RE =
  /\b(?:in\s+no\s+event|under\s+no\s+circumstances|neither\s+party|nothing\s+in|(?:shall|will|may|does|do|must)\s+not\b|cannot|can't|won't|don't|doesn't|never\b|without\b|no\s+unlimited\s+liability|no\s+uncapped\s+liability|not\s+(?:unlimited|uncapped)|excluding\s+unlimited)\b/i;

const COMMERCIAL_FACT_INCLUDE_RE =
  /\b(?:msa|master\s+services|sow|statement\s+of\s+work|nda|non-disclosure|vendor|customer|supplier|saas|commercial|order\s+form|subscription\s+agreement|license\s+agreement|service\s+agreement|consulting\s+agreement)\b/i;

const NON_COMMERCIAL_CORP_RECORD_RE =
  /\b(?:piia|ciiaa|inventions?\s+assignment|certificate\s+of\s+incorporation|articles\s+of\s+incorporation|bylaws|unanimous\s+written\s+consent|board\s+minutes|cap(?:italization)?\s+table|data\s+processing\s+addendum)\b/i;

/**
 * K4 LawPack 1: `company.audit` (`audit.company` — Company Vault).
 *
 * Scans a company matter / data-room folder across four core corporate legal pillars:
 * 1. Corporate governance hygiene (charter, bylaws, board consents, cap table, state filings)
 * 2. PIIA & IP chain-of-title (founder/employee/contractor signed assignments, present-tense grant)
 * 3. Commercial contract red flags & renewal clocks (uncapped liability, MFN/exclusivity, CoC, brackets, renewals)
 * 4. Baseline privacy & DPA posture (DPA coverage, subprocessor notice, <=72h breach window, AI training limits)
 *
 * Strictly headless and 100% deterministic — runs offline and on `local_only` vaults.
 */
export const COMPANY_AUDIT_LAWPACK: LawPack = {
  id: 'company.audit',
  version: '1.0.0',
  name: 'Company Legal & Diligence Audit LawPack',
  description:
    'Automated corporate legal audit scanning data-room records for governance hygiene, PIIA/IP chain-of-title, commercial contract risks & renewals, and baseline privacy/DPA gaps.',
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
      description: 'Computes advance non-renewal opt-out deadlines from commercial agreements in the data room.',
      triggerEvent: 'Commercial contract expiration / auto-renewal date',
      offsetDays: -30,
      jurisdiction: 'US-GEN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:co-audit:com-03',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          const dates = extractLabeledDates(
            f.content,
            'expiration\\s*date|expires?\\s*on|renewal\\s*date|initial\\s+term\\s+ends?|term\\s+ends?\\s+on|auto(?:matically)?[\\s-]*renews?\\s+on|renews?\\s+automatically\\s+on',
          );
          if (dates.length === 0) continue;
          const notice = extractNoticeWindow(f.content, 30);
          const slug = safeSlug(factFileLabel(f), 20);
          for (const exp of dates) {
            const computed = computeNoticeDeadlineIso(exp, notice);
            if (!computed) continue;
            const { deadline, effectiveDays: noticeDays } = computed;
            const id = `clk:${matterId}:co-renewal:${slug}:${deadline}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Contract renewal opt-out (${noticeDays}d before ${exp}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:co-audit:com-03',
              jurisdiction: 'US-GEN',
              computedDeadline: deadline,
              consequenceSeverity: 'auto_renew',
              status: 'open',
              description: `Advance non-renewal notice due ${noticeDays} days prior to ${exp} (from ${f.sourceRef.uri})${notice.reason ? ` — ${notice.reason}` : ' — confirm this date'}.`,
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
      id: 'clk-co-corporate-filing',
      name: 'Corporate Annual Report & Franchise Tax Filing Deadline',
      description: 'Computes 15-day advance compliance reminder before corporate annual report or franchise tax due dates.',
      triggerEvent: 'Annual report / franchise tax / corporate qualification filing due date',
      offsetDays: -15,
      jurisdiction: 'US-DE',
      consequenceSeverity: 'penalty',
      governingNormId: 'norm:co-audit:gov-01',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        const seen = new Set<string>();
        for (const f of facts) {
          const dates = extractLabeledDates(
            f.content,
            'annual\\s+report\\s+due|franchise\\s+tax\\s+due|state\\s+filing\\s+due|qualification\\s+renewal\\s+due|filing\\s+deadline',
          );
          if (dates.length === 0) continue;
          const slug = safeSlug(factFileLabel(f), 20);
          for (const due of dates) {
            const reminder = addDaysIso(due, -15) ?? due;
            const id = `clk:${matterId}:co-filing:${slug}:${reminder}`;
            if (seen.has(id)) continue;
            seen.add(id);
            clocks.push({
              id,
              matterId,
              triggerEvent: `Corporate filing preparation (15d before ${due}) — ${factFileLabel(f)}`,
              governingNormId: 'norm:co-audit:gov-01',
              jurisdiction: 'US-DE',
              computedDeadline: reminder,
              consequenceSeverity: 'penalty',
              status: 'open',
              description: `Corporate filing due ${due}; 15-day prep clock derived from ${f.sourceRef.uri} — confirm this date.`,
              sourceRef: f.sourceRef,
              metadata: textDerivedClockMeta({ dueDate: due, sourceFactId: f.id }),
            });
          }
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
        'Checks data room for charter/bylaws, signed board consents, cap table records, and good-standing/franchise tax status.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan', 'gen-co-remediation-consents'],
      run({ facts, norms, clocks, now }) {
        const normIds = normIdsByCitation(norms, ['CORP-GOV-01']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /governance|charter|incorporation|bylaws?|board|consent|minutes|cap[\s_-]?table|stock\s+ledger|franchise\s+tax|annual\s+report/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const filingClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-co-corporate-filing');
        const filingClockIds = filingClocks.map(c => c.id);
        const clockConfirm = formatUnconfirmedClockNotice(filingClocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        const charterState = assessDocumentEvidence(
          corpus,
          /\b(?:certificate\s+of\s+incorporation|articles\s+of\s+incorporation|corporate\s+charter)\b/i,
          /\b(?:filed|executed|signed|certified|on\s+file|adopted|in\s+effect|restated|good\s+standing)\b/i,
        );
        const bylawsState = assessDocumentEvidence(
          corpus,
          /\bbylaws\b/i,
          /\b(?:adopted|executed|signed|approved|on\s+file|in\s+effect)\b/i,
        );
        const boardConsentState = assessDocumentEvidence(
          corpus,
          /\b(?:board\s+(?:consent|resolution|minutes)|unanimous\s+written\s+consent|organizational\s+consent)\b/i,
          /\b(?:executed|signed|adopted|approved|ratified|on\s+file)\b/i,
        );
        const capTableState = assessDocumentEvidence(
          corpus,
          CAP_TABLE_TOPIC_RE,
          /\b(?:reconciled|current|updated|maintained|on\s+file|verified|audited|certified|executed)\b/i,
        );
        const staleCapTableReason = detectStaleCapTable(corpus, now);

        const hasCharter = charterState === 'affirmed';
        const hasBylaws = bylawsState === 'affirmed';
        const hasBoardConsent = boardConsentState === 'affirmed';
        const hasCapTable = capTableState === 'affirmed' && staleCapTableReason === null;

        const hasMissingSignedCopy =
          /\b(?:(?:signed|executed)\s+copy\s+(?:is\s+)?(?:missing|lost|unlocated|not\s+(?:located|found))|(?:cannot|can't|could\s+not|unable\s+to)\s+(?:locate|find)\s+(?:the\s+)?(?:signed|executed)\s+(?:copy|original|document))\b/i.test(
            corpus,
          );
        const hasUnsignedConsent =
          /\b(?:unsigned\s+(?:board|stockholder|written)\s+consent|(?:board|written)\s+consent\s*(?:[:\-]|\s+is)\s*(?:unsigned|draft|missing|not\s+executed)|missing\s+board\s+(?:approval|consent|ratification))\b/i.test(
            corpus,
          );
        const hasDelinquentFiling =
          /\b(?:delinquent|past\s+due|lapsed|voided|not\s+in\s+good\s+standing|unpaid\s+franchise\s+tax|missed\s+annual\s+report)\b/i.test(
            corpus,
          );

        const gaps: string[] = [];
        const unconfirmed: string[] = [];

        if (charterState === 'absent' || charterState === 'negated') {
          gaps.push('Missing or unlocated charter / certificate of incorporation');
        } else if (charterState === 'mentioned_unconfirmed') {
          unconfirmed.push('charter / certificate of incorporation execution/filing status');
        }
        if (bylawsState === 'absent' || bylawsState === 'negated') {
          gaps.push('Missing, unadopted, or unlocated corporate bylaws');
        } else if (bylawsState === 'mentioned_unconfirmed') {
          unconfirmed.push('bylaws adoption status');
        }
        if (boardConsentState === 'absent' || boardConsentState === 'negated') {
          gaps.push('Missing board organizational/ratification consents or minutes');
        } else if (boardConsentState === 'mentioned_unconfirmed') {
          unconfirmed.push('board consent/minutes execution status');
        }
        if (capTableState === 'absent' || capTableState === 'negated') {
          gaps.push('Missing capitalization table / stock ledger');
        } else if (staleCapTableReason) {
          gaps.push(staleCapTableReason);
        } else if (capTableState === 'mentioned_unconfirmed') {
          unconfirmed.push('capitalization table reconciliation status');
        }

        if (hasMissingSignedCopy && bylawsState !== 'negated' && charterState !== 'negated' && boardConsentState !== 'negated') {
          gaps.push('Unlocated or missing signed copy of a governance record detected');
        }
        if (hasUnsignedConsent) gaps.push('Unsigned or unratified board/stockholder consent detected');
        if (hasDelinquentFiling) gaps.push('Delinquent franchise tax or annual report status detected');

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity:
              hasDelinquentFiling || hasUnsignedConsent || charterState === 'absent' || charterState === 'negated'
                ? 'high'
                : 'medium',
            title: 'Corporate Governance Hygiene Gaps Detected',
            summary: `${gaps.length} governance issue(s) identified under CORP-GOV-01: ${gaps.join('; ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds: filingClockIds,
            evidence: {
              hasCharter,
              hasBylaws,
              hasBoardConsent,
              hasCapTable,
              charterState,
              bylawsState,
              boardConsentState,
              capTableState,
              staleCapTableReason,
              hasUnsignedConsent,
              hasDelinquentFiling,
              gaps,
              unconfirmed,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        if (unconfirmed.length > 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Corporate Governance Execution Unconfirmed',
            summary: `Governance records were mentioned without affirmative execution/adoption evidence under CORP-GOV-01: confirm ${unconfirmed.join('; ')}.${clockSuffix}`,
            factIds,
            normIds,
            clockIds: filingClockIds,
            evidence: {
              hasCharter,
              hasBylaws,
              hasBoardConsent,
              hasCapTable,
              charterState,
              bylawsState,
              boardConsentState,
              capTableState,
              unconfirmed,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        // Prose-only evidence in audit.company is capped at WARN ("found, confirm") so keyword
        // scanning on free text never renders a green PASS without counsel confirmation.
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Corporate Governance Records Found — Confirm Originals',
          summary: `Charter, bylaws, board consents, capitalization records, and filing standing found in prose under CORP-GOV-01 — confirm executed originals at L2 review.${clockSuffix}`,
          factIds,
          normIds,
          clockIds: filingClockIds,
          evidence: {
            hasCharter,
            hasBylaws,
            hasBoardConsent,
            hasCapTable,
            proseConfirmOnly: true,
            unconfirmedClocks: clockConfirm.unconfirmedClocks,
          },
        };
      },
    },

    {
      id: 'verify-co-piia-ip-chain',
      name: 'PIIA & IP Chain-of-Title Verifier',
      description:
        'Verifies founder, employee, and contractor PIIA / IP Assignment execution, present-tense assignment language, and prior-invention carve-outs.',
      severity: 'critical',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan', 'gen-co-ip-assignment-pack'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['CORP-IP-02']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /piia|ciiaa|ip[\s_-]?assignment|inventions?\s+assignment|proprietary\s+information|chain[\s_-]?of[\s_-]?title|contractor|founder/i,
        );
        const scopedFacts = matched.length > 0 ? matched : facts;
        const corpus = scopedFacts.map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');

        const piiaTopicRe =
          /\b(?:piia|ciiaa|proprietary\s+information\s+and\s+inventions?\s+assignment|ip\s+assignment|invention\s+assignment)\b/i;
        const piiaAffirmativeRe = /\b(?:signed|executed|countersigned|on\s+file|completed)\b/i;

        let executedPiiaCount = 0;
        let mentionedUnconfirmedPiiaCount = 0;
        let hasBlankOrUnexecutedForm = false;
        let hasPresentTenseAssignment = false;
        let hasWeakFutureAssignment = false;
        const partialCoverageReasons: string[] = [];

        for (const f of scopedFacts) {
          const isBlankForm = BLANK_OR_UNEXECUTED_FORM_RE.test(f.content);
          if (isBlankForm && piiaTopicRe.test(f.content)) {
            hasBlankOrUnexecutedForm = true;
            continue;
          }
          const state = assessDocumentEvidence(f.content, piiaTopicRe, piiaAffirmativeRe);
          if (state === 'affirmed') executedPiiaCount += 1;
          else if (state === 'mentioned_unconfirmed') mentionedUnconfirmedPiiaCount += 1;
          else if (state === 'negated') hasBlankOrUnexecutedForm = true;

          // Scan sentences for partial coverage and present/future assignment phrasing
          for (const sentence of splitSentences(f.content)) {
            if (piiaTopicRe.test(sentence)) {
              const partial = detectPartialCoverage(sentence);
              if (partial) partialCoverageReasons.push(`${factFileLabel(f)}: ${partial}`);
            }
            if (
              DEFAULT_RECORD_NEGATION_RE.test(sentence) ||
              BLANK_OR_UNEXECUTED_FORM_RE.test(sentence) ||
              DEFAULT_MODAL_OR_PRESCRIPTIVE_RE.test(sentence)
            ) {
              continue;
            }
            if (/\bhereby\s+(?:irrevocably\s+)?assigns?\b/i.test(sentence)) {
              hasPresentTenseAssignment = true;
            } else if (/\b(?:agrees?\s+to\s+assign|will\s+assign|shall\s+assign\s+in\s+the\s+future)\b/i.test(sentence)) {
              hasWeakFutureAssignment = true;
            }
          }
        }

        const hasPartialCoverage = partialCoverageReasons.length > 0;
        const hasPiiaEvidence = executedPiiaCount > 0 && !hasPartialCoverage;
        const hasWeakFutureAssignmentOnly = !hasPresentTenseAssignment && hasWeakFutureAssignment;
        const hasMissingSignatory =
          /\b(?:missing\s+(?:piia|ip\s+assignment|signature)|no\s+(?:signed\s+|executed\s+)?(?:piia|ip\s+assignment)|(?:piia|ip\s+assignment)\s*(?:[:\-]|\s+(?:is|are))?\s*(?:missing|unsigned|unexecuted|pending|not\s+(?:signed|executed))|(?:has|have)\s+not\s+(?:yet\s+)?(?:signed|executed)\s+(?:a\s+|an\s+|the\s+|his\s+|her\s+|their\s+)?(?:piia|ciiaa|ip\s+assignment|inventions?\s+assignment)|(?:has|have)\s+yet\s+to\s+(?:sign|execute)\s+(?:a\s+|an\s+|the\s+|his\s+|her\s+|their\s+)?(?:piia|ciiaa|ip\s+assignment|inventions?\s+assignment)|(?:refus(?:ed|es|ing)|declin(?:ed|es|ing))\s+to\s+(?:sign|execute)\s+(?:a\s+|an\s+|the\s+|his\s+|her\s+|their\s+)?(?:piia|ciiaa|ip\s+assignment|inventions?\s+assignment)|except\s+(?:for\s+)?(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a\s+few|several|certain|the)\s+)?(?:founders?|employees?|engineers?|contractors?|consultants?|developers?|staff|team\s+members?)|unsigned\s+(?:contractor|employee|founder)\s+(?:piia|ip\s+assignment)|nobody\s+(?:has\s+)?(?:executed|signed)|no\s+one\s+(?:has\s+)?(?:executed|signed))\b/i.test(
            corpus,
          );
        const hasPriorInventionConflict =
          /\b(?:unresolved\s+prior\s+inventions?|prior\s+inventions?\s+conflict|core\s+product\s+excluded\s+on\s+exhibit)\b/i.test(
            corpus,
          );

        const gaps: string[] = [];
        if (hasPartialCoverage) {
          gaps.push(`Incomplete PIIA / IP assignment signatory coverage (${partialCoverageReasons.join('; ')})`);
        }
        if (hasBlankOrUnexecutedForm && !hasPartialCoverage) {
          gaps.push('Blank template or unexecuted PIIA / IP assignment form found — no executed signature evidence');
        }
        if (!hasPiiaEvidence && mentionedUnconfirmedPiiaCount === 0 && !hasBlankOrUnexecutedForm && !hasPartialCoverage) {
          gaps.push('No executed PIIA or IP assignment records located in data room');
        }
        if (hasMissingSignatory) gaps.push('Missing or unsigned founder/employee/contractor PIIA or IP assignment');
        if (hasWeakFutureAssignmentOnly) {
          gaps.push('Assignment clause uses future-tense ("agrees to assign") instead of present-tense ("hereby assigns")');
        }
        if (hasPriorInventionConflict) gaps.push('Unresolved prior-inventions carve-out conflict detected');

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
              hasPiiaEvidence,
              executedPiiaCount,
              mentionedUnconfirmedPiiaCount,
              hasBlankOrUnexecutedForm,
              hasPartialCoverage,
              partialCoverageReasons,
              hasPresentTenseAssignment,
              hasWeakFutureAssignmentOnly,
              hasMissingSignatory,
              hasPriorInventionConflict,
              gaps,
            },
          };
        }

        if (!hasPiiaEvidence) {
          return {
            passed: false,
            status: 'warn',
            severity: 'high',
            title: 'PIIA / IP Assignment Execution Unconfirmed',
            summary:
              'PIIA / IP assignment language was mentioned without affirmative execution evidence (signed/executed/on file) under CORP-IP-02.',
            factIds,
            normIds,
            evidence: {
              hasPiiaEvidence,
              executedPiiaCount,
              mentionedUnconfirmedPiiaCount,
              hasPresentTenseAssignment,
            },
          };
        }

        if (!hasPresentTenseAssignment) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Confirm Present-Tense IP Assignment Language',
            summary:
              'PIIA records found, but explicit present-tense "hereby assigns" phrasing was not confirmed in the extracted text (CORP-IP-02).',
            factIds,
            normIds,
            evidence: { hasPiiaEvidence, hasPresentTenseAssignment },
          };
        }

        // Prose-only evidence in audit.company is capped at WARN ("found, confirm") so free-text
        // coverage gaps or unlisted exceptions never display as a green PASS.
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'PIIA & IP Assignment Prose Found — Confirm Complete Roster',
          summary:
            'PIIA/IP assignment prose with present-tense language found under CORP-IP-02 — confirm executed originals cover 100% of founders, employees, and contractors at L2 review.',
          factIds,
          normIds,
          evidence: { hasPiiaEvidence, executedPiiaCount, hasPresentTenseAssignment, proseConfirmOnly: true },
        };
      },
    },

    {
      id: 'verify-co-commercial-contracts',
      name: 'Commercial Contract Red Flags & Renewal Verifier',
      description:
        'Scans material commercial agreements for uncapped liability, MFN/exclusivity, change-of-control traps, open brackets, and tracked renewal clocks.',
      severity: 'high',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan'],
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['CORP-COM-03']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /contract|msa|sow|nda|vendor|customer|agreement|liability|renewal|governing\s+law|assignment/i,
        );
        const commercialFacts = facts.filter(f => {
          const combined = `${f.sourceRef.uri}\n${f.sourceRef.label ?? ''}\n${f.content}`;
          if (COMMERCIAL_FACT_INCLUDE_RE.test(combined)) return true;
          if (/\b(?:contract|agreement|liability|renewal|governing\s+law)\b/i.test(combined)) {
            return !NON_COMMERCIAL_CORP_RECORD_RE.test(combined);
          }
          return false;
        });
        const scopedFacts = commercialFacts.length > 0 ? commercialFacts : matched.length > 0 ? matched : facts;
        const renewalClocks = clocks.filter(c => c.metadata?.['clockRuleId'] === 'clk-co-contract-renewal');
        const renewalClockIds = renewalClocks.map(c => c.id);
        const clockConfirm = formatUnconfirmedClockNotice(renewalClocks);
        const clockSuffix = clockConfirm.summarySuffix ? ` ${clockConfirm.summarySuffix}` : '';

        if (commercialFacts.length === 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'No Commercial Contracts Located for Review',
            summary: 'No material commercial agreement documents were identified in the data room under CORP-COM-03.',
            factIds,
            normIds,
            clockIds: renewalClockIds,
            evidence: { commercialContractCount: 0, renewalClockCount: renewalClockIds.length },
          };
        }

        const redFlags: string[] = [];
        const reviewWarnings: string[] = [];
        let hasUncapped = false;
        let hasMfnOrExclusivity = false;
        let hasCocTrap = false;
        let bracketCount = 0;
        const missingRenewalClockFiles: string[] = [];
        const incompleteCommercialFiles: string[] = [];

        for (const f of scopedFacts) {
          const fileLabel = factFileLabel(f);
          const sentences = splitSentences(f.content);

          for (const sentence of sentences) {
            if (
              /\b(?:unlimited\s+liability|uncapped\s+liability|no\s+cap\s+on\s+liability|liability\s+shall\s+be\s+(?:unlimited|uncapped))\b/i.test(
                sentence,
              ) &&
              !NEGATED_UNLIMITED_LIABILITY_RE.test(sentence)
            ) {
              hasUncapped = true;
            }
            if (
              /\b(?:most[\s-]favored[\s-](?:nation|customer|pricing)|mfn\s+pricing|exclusive\s+(?:supplier|provider|vendor)|exclusivity\s+obligation)\b/i.test(
                sentence,
              ) &&
              !/\b(?:no\s+mfn|no\s+exclusiv|non-exclusive|without\s+exclusiv)\b/i.test(sentence)
            ) {
              hasMfnOrExclusivity = true;
            }
            if (
              /\b(?:change\s+of\s+control\s+(?:requires?\s+prior\s+written\s+consent|triggers?\s+termination|deemed\s+an?\s+prohibited\s+assignment)|terminates?\s+automatically\s+upon\s+(?:merger|acquisition|change\s+of\s+control))\b/i.test(
                sentence,
              )
            ) {
              hasCocTrap = true;
            }
          }

          bracketCount += scanTextBrackets(f.content, f.sourceRef.uri).count;

          // Per-contract auto-renewal clock verification (never let another contract's clock hide a missing one)
          const factClocks = renewalClocks.filter(c => c.metadata?.['sourceFactId'] === f.id);
          const factHasAutoRenew = /\b(?:auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically)\b/i.test(f.content);
          if (factHasAutoRenew && factClocks.length === 0) {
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

          // Require affirmative material terms (liability cap AND term/expiration clock) before reporting clear
          const hasLiabilityCap =
            /\b(?:limitation\s+of\s+liability|aggregate\s+liability|liability\s+(?:is\s+)?capped|capped\s+at|shall\s+not\s+exceed)\b/i.test(
              f.content,
            );
          const hasTermOrExpiration =
            factClocks.length > 0 ||
            /\b(?:fixed\s+term|terminates?\s+on|no\s+auto[\s-]*renewal|does\s+not\s+automatically\s+renew)\b/i.test(
              f.content,
            );
          if (!hasLiabilityCap || !hasTermOrExpiration) {
            const missingParts: string[] = [];
            if (!hasLiabilityCap) missingParts.push('liability cap');
            if (!hasTermOrExpiration) missingParts.push('term/expiration clock');
            incompleteCommercialFiles.push(`${fileLabel} (missing ${missingParts.join(' & ')})`);
          }
        }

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
            summary: `${redFlags.length} commercial risk(s) under CORP-COM-03: ${redFlags.join('; ')}.${clockSuffix}`,
            factIds: scopedFacts.map(f => f.id),
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              hasUncapped,
              hasMfnOrExclusivity,
              hasCocTrap,
              bracketCount,
              missingRenewalClock,
              missingRenewalClockFiles,
              redFlags,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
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
            summary: `${allWarnings.length} commercial review warning(s) under CORP-COM-03: ${allWarnings.join('; ')}.${clockSuffix}`,
            factIds: scopedFacts.map(f => f.id),
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              renewalClockCount: renewalClockIds.length,
              bracketCount: 0,
              reviewWarnings,
              incompleteCommercialFiles,
              unconfirmedClocks: clockConfirm.unconfirmedClocks,
            },
          };
        }

        // Prose-only evidence in audit.company is capped at WARN ("found, confirm").
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Commercial Contract Terms Found — Confirm Portfolio',
          summary: `Reviewed ${scopedFacts.length} commercial agreement(s) in prose with liability cap language and ${renewalClockIds.length} renewal clock(s) under CORP-COM-03 — confirm complete executed terms at L2 review.${clockSuffix}`,
          factIds: scopedFacts.map(f => f.id),
          normIds,
          clockIds: renewalClockIds,
          evidence: {
            commercialContractCount: scopedFacts.length,
            renewalClockCount: renewalClockIds.length,
            bracketCount: 0,
            proseConfirmOnly: true,
            unconfirmedClocks: clockConfirm.unconfirmedClocks,
          },
        };
      },
    },

    {
      id: 'verify-co-privacy-dpa',
      name: 'Privacy & DPA Baseline Verifier',
      description:
        'Checks data room for executed DPA, subprocessor disclosure, <=72h incident notice window, and unauthorized AI training restrictions.',
      severity: 'high',
      blocking: true,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-co-audit-remediation-plan'],
      run({ facts, norms }) {
        const normIds = normIdsByCitation(norms, ['CORP-PRIV-04']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /privacy|dpa|data\s+processing|subprocessor|gdpr|ccpa|personal\s+data|breach\s+notif|security\s+incident|ai\s+model/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');

        const dpaState = assessDocumentEvidence(
          corpus,
          /\b(?:data\s+processing\s+addendum|data\s+processing\s+agreement|\bdpa\b)\b/i,
          /\b(?:executed|signed|countersigned|on\s+file|in\s+place|in\s+effect|active|entered\s+into)\b/i,
          {
            extraNegationRe:
              /\b(?:no\s+(?:signed\s+|executed\s+)?(?:dpa|data\s+processing)|missing\s+(?:dpa|data\s+processing)|without\s+(?:a\s+|an\s+)?(?:dpa|data\s+processing)|have\s+not\s+entered|has\s+not\s+entered|not\s+entered\s+into)\b/i,
          },
        );
        const subprocessorState = assessDocumentEvidence(
          corpus,
          /\bsub-?processors?\b/i,
          /\b(?:published\s+sub-?processor|sub-?processor\s+(?:list|schedule|register|disclosure|notice|addendum|policy|terms)|authorized\s+sub-?processors?|written\s+(?:consent|notice)\s+(?:for|of|prior\s+to)\s+(?:any\s+)?(?:new\s+)?sub-?processors?)\b/i,
          {
            extraNegationRe:
              /\b(?:have\s+not\s+entered|has\s+not\s+entered|not\s+entered\s+into|no\s+sub-?processor|missing\s+sub-?processor|without\s+sub-?processor)\b/i,
          },
        );

        const sentences = splitSentences(corpus);
        let hasSlowBreachNotice = false;
        let hasAffirmed72hBreach = false;
        let hasAspirational72hBreach = false;
        let hasAiTrainingExposure = false;

        for (const sentence of sentences) {
          if (/\b(?:breach|security\s+incident|unauthorized\s+access)\b/i.test(sentence)) {
            if (
              /\b(?:10\s+days|15\s+days|30\s+days|5\s+days|7\s+days|ten\s+days|thirty\s+days|96\s+hours|120\s+hours)\b/i.test(
                sentence,
              )
            ) {
              hasSlowBreachNotice = true;
            } else if (/\b(?:24|48|72)\s*(?:\(\d+\)\s*)?hours?\b/i.test(sentence)) {
              const isAspirationalOrPrescriptive =
                DEFAULT_RECORD_NEGATION_RE.test(sentence) ||
                DEFAULT_MODAL_OR_PRESCRIPTIVE_RE.test(sentence) ||
                /\b(?:targets?|aims?\s+to|hopes?\s+to|strives?\s+to|aspirational|goal\s+of|best\s+efforts|draft\s+plan|internal\s+target|vendors?\s+must|should\s+report|must\s+report|policy\s+requires?)\b/i.test(
                  sentence,
                );
              if (isAspirationalOrPrescriptive) {
                hasAspirational72hBreach = true;
              } else {
                hasAffirmed72hBreach = true;
              }
            }
          }

          if (
            /\b(?:may\s+use\s+(?:customer|personal)\s+data\s+to\s+train|train(?:ing)?\s+(?:its\s+|our\s+|vendor'?s\s+)?(?:ai|machine\s+learning|foundation)\s+models?\s+on\s+(?:customer|personal)\s+data)\b/i.test(
              sentence,
            ) &&
            !/\b(?:prohibit(?:ion|s|ed)?|shall\s+not|will\s+not|never|not\s+permitted|barred|forbidden)\b/i.test(
              sentence,
            )
          ) {
            hasAiTrainingExposure = true;
          }
        }

        const hasDpa = dpaState === 'affirmed';
        const hasMissingDpaFlag = dpaState === 'negated' || dpaState === 'absent';
        const hasSubprocessorPolicy = subprocessorState === 'affirmed';
        const has72hBreachNotice = hasAffirmed72hBreach;

        const gaps: string[] = [];
        const unconfirmed: string[] = [];

        if (dpaState === 'negated' || dpaState === 'absent') {
          gaps.push('Missing or unexecuted Data Processing Addendum (DPA)');
        } else if (dpaState === 'mentioned_unconfirmed') {
          unconfirmed.push('DPA execution status (mentioned without executed/signed confirmation)');
        }

        if (subprocessorState === 'negated' || subprocessorState === 'absent') {
          gaps.push('No subprocessor disclosure/notice schedule found');
        } else if (subprocessorState === 'mentioned_unconfirmed') {
          unconfirmed.push('subprocessor disclosure/notice schedule');
        }

        if (hasSlowBreachNotice) {
          gaps.push('Security incident notification window exceeds 72-hour baseline');
        } else if (!hasAffirmed72hBreach && hasAspirational72hBreach) {
          unconfirmed.push('contractual <= 72-hour breach notice commitment (only internal target found)');
        } else if (!hasAffirmed72hBreach) {
          gaps.push('Missing explicit <= 72-hour security incident notification commitment');
        }

        if (hasAiTrainingExposure) {
          gaps.push('Permissive AI model training clause on customer/personal data detected');
        }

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
              hasDpa,
              dpaState,
              hasMissingDpaFlag,
              hasSubprocessorPolicy,
              subprocessorState,
              has72hBreachNotice,
              hasAspirational72hBreach,
              hasSlowBreachNotice,
              hasAiTrainingExposure,
              gaps,
              unconfirmed,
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
              hasDpa,
              dpaState,
              hasSubprocessorPolicy,
              subprocessorState,
              has72hBreachNotice,
              hasAspirational72hBreach,
              unconfirmed,
            },
          };
        }

        // Prose-only evidence in audit.company is capped at WARN ("found, confirm").
        return {
          passed: false,
          status: 'warn',
          severity: 'low',
          title: 'Privacy & DPA Terms Found — Confirm Executed Copies',
          summary:
            'DPA, subprocessor schedule, <= 72-hour incident notification, and AI data terms found in prose under CORP-PRIV-04 — confirm executed originals at L2 review.',
          factIds,
          normIds,
          evidence: { hasDpa, hasSubprocessorPolicy, has72hBreachNotice, proseConfirmOnly: true },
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
            v.output.evidence?.['proseConfirmOnly'] !== true,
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
            v.output.evidence?.['proseConfirmOnly'] !== true,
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
            v.output.evidence?.['proseConfirmOnly'] !== true,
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
        'Scans a Company Vault data-room folder for corporate governance hygiene, PIIA/IP chain-of-title, commercial contract red flags & renewals, and baseline privacy/DPA gaps, emitting a cited Proof & Gap Matrix, Kernel Positions/Clocks, and draft Remediation Acts.',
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
    },
  ],
};
