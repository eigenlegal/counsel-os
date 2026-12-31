import type { UpsertClockInput } from '@counsel-os/kernel';
import type { LawPack } from '../lawpack';
import {
  addDaysIso,
  addYearsIso,
  extractLabeledIsoDates,
  extractNoticeWindowDays,
  factFileLabel,
  normIdsByCitation,
  safeSlug,
  selectRelevantFacts,
} from './shared';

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
          const grantDates = extractLabeledIsoDates(
            f.content,
            /(?:grant\s+date|purchase\s+date|early[\s-]exercise\s+date|stock\s+issuance\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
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
              description: `Strict 30-day statutory deadline under IRC § 83(b) from grant/purchase date ${gd} (${f.sourceRef.uri}).`,
              sourceRef: f.sourceRef,
              metadata: { grantDate: gd, sourceFactId: f.id },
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
          const explicitCliffs = extractLabeledIsoDates(
            f.content,
            /(?:cliff\s+date|first\s+vesting\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
          const startDates = extractLabeledIsoDates(
            f.content,
            /(?:vesting\s+commencement\s+date|vesting\s+start\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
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
              description: `Equity cliff vesting milestone derived from ${f.sourceRef.uri}.`,
              sourceRef: f.sourceRef,
              metadata: { cliffDate: cliff, sourceFactId: f.id },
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
          const endDates = extractLabeledIsoDates(
            f.content,
            /(?:lease\s+(?:end|expiration)\s+date|lease\s+expires?\s+on|term\s+ends?\s+on|expiration\s+date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
          if (endDates.length === 0) continue;
          const noticeDays = extractNoticeWindowDays(f.content, 60);
          for (const endDate of endDates) {
            const deadline = addDaysIso(endDate, -noticeDays);
            if (!deadline) continue;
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
              description: `Lease ends ${endDate}; ${noticeDays}-day advance opt-out notice due ${deadline} (${f.sourceRef.uri}).`,
              sourceRef: f.sourceRef,
              metadata: { leaseEndDate: endDate, noticeDays, sourceFactId: f.id },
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
          const dates = extractLabeledIsoDates(
            f.content,
            /(?:policy\s+(?:expiration|end|renewal)\s+date|coverage\s+(?:ends|through)|expires?\s+on)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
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
              description: `Policy expires ${exp}; 30-day coverage review clock derived from ${f.sourceRef.uri}.`,
              sourceRef: f.sourceRef,
              metadata: { expirationDate: exp, sourceFactId: f.id },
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
        const leaseClockIds = clocks
          .filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out')
          .map(c => c.id);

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
          /\b(?:auto(?:matically)?[\s-]*renew|renews?\s+automatically)\b/i.test(corpus) &&
          /\b(?:60|90|sixty|ninety)\s*(?:\(\d+\)\s*)?days?\b/i.test(corpus);

        if (!hasLeaseDoc) gaps.push('No residential lease agreement found in personal folder');
        if (hasLeaseDoc && leaseClockIds.length === 0) {
          gaps.push('No lease expiration / non-renewal opt-out Clock extracted');
        }
        if (hasHabitabilityWaiver) gaps.push('Potential unlawful tenant waiver of habitability / repair rights');
        if (hasPunitiveHoldover) gaps.push('Punitive holdover rent multiplier (>= 200%) detected');
        if (hasLongAutoRenew) gaps.push('Long residential auto-renewal opt-out window (60–90+ days)');

        if (gaps.length > 0) {
          return {
            passed: false,
            status: hasHabitabilityWaiver || !hasLeaseDoc || leaseClockIds.length === 0 ? 'fail' : 'warn',
            severity: hasHabitabilityWaiver ? 'high' : 'medium',
            title: 'Residential Lease Risks & Notice Gaps Detected',
            summary: `${gaps.length} lease issue(s) under PERS-LEASE-01: ${gaps.join('; ')}.`,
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
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Residential Lease & Opt-Out Clock Verified',
          summary: `Residential lease reviewed with ${leaseClockIds.length} opt-out notice clock(s) and zero high-risk clauses under PERS-LEASE-01.`,
          factIds,
          normIds,
          clockIds: leaseClockIds,
          evidence: { hasLeaseDoc, leaseClockCount: leaseClockIds.length },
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
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['PERS-EMP-02']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /offer\s+letter|employment|equity|stock\s+option|restricted\s+stock|83\(b\)|vesting|exercise\s+window|piia|non-compete/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const empClockIds = clocks
          .filter(
            c =>
              c.metadata?.['clockRuleId'] === 'clk-pers-83b-election' ||
              c.metadata?.['clockRuleId'] === 'clk-pers-vesting-cliff',
          )
          .map(c => c.id);

        const gaps: string[] = [];
        const hasEmploymentDoc = /\b(?:offer\s+letter|employment\s+agreement|equity\s+grant|stock\s+option|restricted\s+stock)\b/i.test(
          corpus,
        );
        const has83bMention = /(?:\b83\(b\)(?!\w)|\brestricted\s+stock\b|\bearly[\s-]exercise\b)/i.test(corpus);
        const is83bFiled = corpus
          .split(/\r?\n|(?<=[.!?])\s+/)
          .some(
            sentence =>
              /\b83\(b\)(?!\w)/i.test(sentence) &&
              /\b(?:filed|submitted|timely\s+filed|completed|sent\s+to\s+irs)\b/i.test(sentence) &&
              !/\b(?:not|never|unfiled|unsubmitted|pending|hasn't|haven't|need\s+to\s+file|must\s+file)\b/i.test(
                sentence,
              ),
          );
        const unfiled83b = has83bMention && !is83bFiled;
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
        if (unfiled83b) {
          gaps.push('Unconfirmed IRC § 83(b) election on restricted stock / early-exercised equity (fatal 30-day IRS deadline)');
        }
        if (hasShortPte) gaps.push('Short post-termination option exercise window (<= 90 days)');
        if (hasNonCompete) gaps.push('Post-employment non-compete restriction present');
        if (missingOutsideInventionCarveout) {
          gaps.push('Broad IP assignment missing statutory outside-inventions carve-out (e.g. Cal. Lab. Code § 2870)');
        }

        if (gaps.length > 0) {
          return {
            passed: false,
            status: unfiled83b || hasNonCompete || !hasEmploymentDoc ? 'fail' : 'warn',
            severity: unfiled83b ? 'critical' : hasNonCompete ? 'high' : 'medium',
            title: unfiled83b
              ? 'URGENT: IRC § 83(b) Election Window & Equity Review Required'
              : 'Employment & Equity Terms Require Attention',
            summary: `${gaps.length} employment/equity issue(s) under PERS-EMP-02: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            clockIds: empClockIds,
            evidence: {
              hasEmploymentDoc,
              has83bMention,
              is83bFiled,
              unfiled83b,
              hasShortPte,
              hasNonCompete,
              missingOutsideInventionCarveout,
              gaps,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Employment, Equity & § 83(b) Posture Verified',
          summary: `Employment and equity records verified with ${empClockIds.length} tracked tax/vesting clock(s) under PERS-EMP-02.`,
          factIds,
          normIds,
          clockIds: empClockIds,
          evidence: { hasEmploymentDoc, is83bFiled, empClockCount: empClockIds.length },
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
        const insClockIds = clocks
          .filter(c => c.metadata?.['clockRuleId'] === 'clk-pers-insurance-renewal')
          .map(c => c.id);

        const gaps: string[] = [];
        const hasInsuranceDoc = /\b(?:insurance|declarations?\s+page|policy\s+number|renters\s+policy|homeowners\s+policy|auto\s+policy)\b/i.test(
          corpus,
        );
        const hasLapsed = /\b(?:policy\s+(?:lapsed|expired|cancelled|canceled)|status\s*[:\-]\s*(?:lapsed|expired))\b/i.test(
          corpus,
        );
        const hasUmbrella =
          /\bumbrella\s+(?:policy|coverage|liability)\b/i.test(corpus) &&
          !/\bno\s+umbrella|umbrella\s*(?:[:\-]|\s+coverage\s*[:\-])\s*(?:none|missing|not\s+carried)\b/i.test(corpus);
        const limit = parseDollarLimit(corpus);
        const lowLimit = limit !== null && limit < 300_000;

        if (!hasInsuranceDoc) gaps.push('No personal insurance declarations page found');
        if (hasLapsed) gaps.push('Lapsed or expired insurance policy detected');
        if (!hasUmbrella) gaps.push('No active personal umbrella liability policy documented');
        if (lowLimit) gaps.push(`Primary personal liability limit ($${limit!.toLocaleString('en-US')}) is below $300,000 baseline`);
        if (hasInsuranceDoc && insClockIds.length === 0) gaps.push('No insurance renewal review Clock tracked');

        if (gaps.length > 0) {
          return {
            passed: false,
            status: hasLapsed || !hasInsuranceDoc ? 'fail' : 'warn',
            severity: hasLapsed ? 'high' : 'medium',
            title: 'Personal Insurance Coverage / Renewal Gaps Detected',
            summary: `${gaps.length} insurance finding(s) under PERS-INS-03: ${gaps.join('; ')}.`,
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
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Personal Insurance Coverage & Renewals Verified',
          summary: `Active personal insurance declarations including umbrella coverage and ${insClockIds.length} renewal clock(s) verified under PERS-INS-03.`,
          factIds,
          normIds,
          clockIds: insClockIds,
          evidence: { hasInsuranceDoc, hasUmbrella, liabilityLimit: limit, insClockCount: insClockIds.length },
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
            if (/\b(?:missing|none|not\s+(?:completed|executed|signed|designated)|unsigned|pending|todo|needed|outdated)\b/i.test(line)) {
              return false;
            }
            if (/^\s*-\s*\[\s\]/.test(line)) return false;
            return true;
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

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Personal Estate & Beneficiary Checklist Complete',
          summary:
            'Will/trust, durable financial POA, advance healthcare directive, and beneficiary designations verified under PERS-ESTATE-04.',
          factIds,
          normIds,
          evidence: { hasWillOrTrust, hasPoa, hasHealthcare, hasBeneficiaries },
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
        const gaps = verifierResults.filter(v => v.output.status === 'fail' || v.output.status === 'warn');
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
        if (!emp || emp.output.evidence?.['unfiled83b'] !== true) return null;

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
        requireAllVerifiersPassForAutoExecute: true,
        requireNoCriticalOrHighFindingsForAutoExecute: true,
      },
    },
  ],
};
