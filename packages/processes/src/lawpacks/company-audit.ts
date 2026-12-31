import type { UpsertClockInput } from '@counsel-os/kernel';
import { scanTextBrackets } from '@counsel-os/documents';
import type { LawPack } from '../lawpack';
import {
  addDaysIso,
  extractLabeledIsoDates,
  extractNoticeWindowDays,
  factFileLabel,
  normIdsByCitation,
  safeSlug,
  selectRelevantFacts,
} from './shared';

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
          const dates = extractLabeledIsoDates(
            f.content,
            /(?:expiration\s*date|expires?\s*on|renewal\s*date|initial\s+term\s+ends?|auto[\s-]*renews?\s+on)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
          );
          if (dates.length === 0) continue;
          const noticeDays = extractNoticeWindowDays(f.content, 30);
          const slug = safeSlug(factFileLabel(f), 20);
          for (const exp of dates) {
            const deadline = addDaysIso(exp, -noticeDays);
            if (!deadline) continue;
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
              description: `Advance non-renewal notice due ${noticeDays} days prior to ${exp} (from ${f.sourceRef.uri}).`,
              sourceRef: f.sourceRef,
              metadata: { expirationDate: exp, noticeDays, sourceFactId: f.id },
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
          const dates = extractLabeledIsoDates(
            f.content,
            /(?:annual\s+report\s+due|franchise\s+tax\s+due|state\s+filing\s+due|qualification\s+renewal\s+due|filing\s+deadline)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/gi,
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
              description: `Corporate filing due ${due}; 15-day prep clock derived from ${f.sourceRef.uri}.`,
              sourceRef: f.sourceRef,
              metadata: { dueDate: due, sourceFactId: f.id },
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
      run({ facts, norms, clocks }) {
        const normIds = normIdsByCitation(norms, ['CORP-GOV-01']);
        const { matched, factIds } = selectRelevantFacts(
          facts,
          /governance|charter|incorporation|bylaws?|board|consent|minutes|cap[\s_-]?table|stock\s+ledger|franchise\s+tax|annual\s+report/i,
        );
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');
        const filingClockIds = clocks
          .filter(c => c.metadata?.['clockRuleId'] === 'clk-co-corporate-filing')
          .map(c => c.id);

        const gaps: string[] = [];
        const hasCharter = /\b(?:certificate\s+of\s+incorporation|articles\s+of\s+incorporation|corporate\s+charter)\b/i.test(corpus);
        const hasBylaws = /\bbylaws\b/i.test(corpus);
        const hasBoardConsent = /\b(?:board\s+(?:consent|resolution|minutes)|unanimous\s+written\s+consent|organizational\s+consent)\b/i.test(corpus);
        const hasCapTable = /\b(?:cap(?:italization)?\s+table|stock\s+ledger|shareholder\s+register|equity\s+ledger)\b/i.test(corpus);

        const hasUnsignedConsent =
          /\b(?:unsigned\s+(?:board|stockholder|written)\s+consent|(?:board|written)\s+consent\s*(?:[:\-]|\s+is)\s*(?:unsigned|draft|missing|not\s+executed)|missing\s+board\s+(?:approval|consent|ratification))\b/i.test(
            corpus,
          );
        const hasDelinquentFiling =
          /\b(?:delinquent|past\s+due|lapsed|voided|not\s+in\s+good\s+standing|unpaid\s+franchise\s+tax|missed\s+annual\s+report)\b/i.test(
            corpus,
          );

        if (!hasCharter) gaps.push('Missing charter / certificate of incorporation');
        if (!hasBylaws) gaps.push('Missing adopted corporate bylaws');
        if (!hasBoardConsent) gaps.push('Missing board organizational/ratification consents');
        if (!hasCapTable) gaps.push('Missing capitalization table / stock ledger');
        if (hasUnsignedConsent) gaps.push('Unsigned or unratified board/stockholder consent detected');
        if (hasDelinquentFiling) gaps.push('Delinquent franchise tax or annual report status detected');

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: hasDelinquentFiling || hasUnsignedConsent || !hasCharter ? 'high' : 'medium',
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
              hasUnsignedConsent,
              hasDelinquentFiling,
              gaps,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Corporate Governance Hygiene Verified',
          summary:
            'Charter, bylaws, executed board consents, capitalization records, and filing standing verified under CORP-GOV-01.',
          factIds,
          normIds,
          clockIds: filingClockIds,
          evidence: { hasCharter, hasBylaws, hasBoardConsent, hasCapTable },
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
        const corpus = (matched.length > 0 ? matched : facts).map(f => `${f.sourceRef.uri}\n${f.content}`).join('\n');

        const hasPiiaEvidence =
          /\b(?:piia|ciiaa|proprietary\s+information\s+and\s+inventions?\s+assignment|ip\s+assignment|invention\s+assignment)\b/i.test(
            corpus,
          );
        const hasPresentTenseAssignment = /\bhereby\s+(?:irrevocably\s+)?assigns?\b/i.test(corpus);
        const hasWeakFutureAssignmentOnly =
          !hasPresentTenseAssignment && /\b(?:agrees?\s+to\s+assign|will\s+assign|shall\s+assign\s+in\s+the\s+future)\b/i.test(corpus);
        const hasMissingSignatory =
          /\b(?:missing\s+(?:piia|ip\s+assignment|signature)|no\s+(?:signed\s+)?(?:piia|ip\s+assignment)|(?:piia|ip\s+assignment)\s*(?:[:\-]|\s+(?:is|are))?\s*(?:missing|unsigned|pending|not\s+signed)|unsigned\s+(?:contractor|employee|founder)\s+(?:piia|ip\s+assignment))\b/i.test(
            corpus,
          );
        const hasPriorInventionConflict =
          /\b(?:unresolved\s+prior\s+inventions?|prior\s+inventions?\s+conflict|core\s+product\s+excluded\s+on\s+exhibit)\b/i.test(
            corpus,
          );

        const gaps: string[] = [];
        if (!hasPiiaEvidence) gaps.push('No executed PIIA or IP assignment records located in data room');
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
              hasPresentTenseAssignment,
              hasWeakFutureAssignmentOnly,
              hasMissingSignatory,
              hasPriorInventionConflict,
              gaps,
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

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'PIIA & IP Chain-of-Title Verified',
          summary:
            'Executed PIIA/IP assignments with present-tense assignment language and no missing-signatory flags verified under CORP-IP-02.',
          factIds,
          normIds,
          evidence: { hasPiiaEvidence, hasPresentTenseAssignment },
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
        const scopedFacts = matched.length > 0 ? matched : facts;
        const corpus = scopedFacts.map(f => f.content).join('\n');
        const renewalClockIds = clocks
          .filter(c => c.metadata?.['clockRuleId'] === 'clk-co-contract-renewal')
          .map(c => c.id);

        const redFlags: string[] = [];
        const hasUncapped =
          /\b(?:unlimited\s+liability|uncapped\s+liability|no\s+cap\s+on\s+liability|liability\s+shall\s+be\s+(?:unlimited|uncapped))\b/i.test(
            corpus,
          );
        const hasMfnOrExclusivity =
          /\b(?:most[\s-]favored[\s-](?:nation|customer|pricing)|mfn\s+pricing|exclusive\s+(?:supplier|provider|vendor)|exclusivity\s+obligation)\b/i.test(
            corpus,
          );
        const hasCocTrap =
          /\b(?:change\s+of\s+control\s+(?:requires?\s+prior\s+written\s+consent|triggers?\s+termination|deemed\s+an?\s+prohibited\s+assignment)|terminates?\s+automatically\s+upon\s+(?:merger|acquisition|change\s+of\s+control))\b/i.test(
            corpus,
          );
        const bracketCount = scopedFacts.reduce(
          (sum, f) => sum + scanTextBrackets(f.content, f.sourceRef.uri).count,
          0,
        );
        const hasAutoRenew = /\b(?:auto(?:matically)?[\s-]*renew|renews?\s+automatically)\b/i.test(corpus);
        const missingRenewalClock = hasAutoRenew && renewalClockIds.length === 0;

        if (hasUncapped) redFlags.push('Uncapped / unlimited general liability detected');
        if (hasMfnOrExclusivity) redFlags.push('MFN pricing or exclusivity restriction detected');
        if (hasCocTrap) redFlags.push('Change-of-control consent/termination blocker detected');
        if (bracketCount > 0) redFlags.push(`${bracketCount} unresolved drafting [bracket(s)] detected`);
        if (missingRenewalClock) redFlags.push('Auto-renewal clause found without explicit expiration/opt-out Clock');

        if (redFlags.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: hasUncapped || hasMfnOrExclusivity || hasCocTrap ? 'high' : 'medium',
            title: 'Commercial Contract Red Flags Identified',
            summary: `${redFlags.length} commercial risk(s) under CORP-COM-03: ${redFlags.join('; ')}.`,
            factIds,
            normIds,
            clockIds: renewalClockIds,
            evidence: {
              hasUncapped,
              hasMfnOrExclusivity,
              hasCocTrap,
              bracketCount,
              missingRenewalClock,
              redFlags,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Commercial Contract Portfolio Clear',
          summary: `No uncapped liability, MFN/exclusivity, change-of-control traps, or open brackets found (${renewalClockIds.length} renewal clock(s) tracked) under CORP-COM-03.`,
          factIds,
          normIds,
          clockIds: renewalClockIds,
          evidence: { renewalClockCount: renewalClockIds.length, bracketCount: 0 },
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

        const gaps: string[] = [];
        const hasDpa = /\b(?:data\s+processing\s+addendum|data\s+processing\s+agreement|\bdpa\b)\b/i.test(corpus);
        const hasMissingDpaFlag = /\b(?:no\s+(?:signed\s+|executed\s+)?dpa|missing\s+dpa|dpa\s*(?:[:\-]|\s+is)\s*(?:missing|not\s+executed|none))\b/i.test(
          corpus,
        );
        const hasSubprocessorPolicy = /\bsub-?processors?\b/i.test(corpus);
        const hasSlowBreachNotice =
          /\b(?:breach|security\s+incident)[^\n.]{0,90}\b(?:10\s+days|15\s+days|30\s+days|ten\s+days|thirty\s+days|96\s+hours|120\s+hours)\b/i.test(
            corpus,
          );
        const has72hBreachNotice =
          /\b(?:24|48|72)\s*(?:\(\d+\)\s*)?hours?\b/i.test(corpus) && /\b(?:breach|incident|unauthorized\s+access)\b/i.test(corpus);
        const hasAiTrainingExposure =
          /\b(?:may\s+use\s+(?:customer|personal)\s+data\s+to\s+train|train(?:ing)?\s+(?:its\s+|our\s+|vendor'?s\s+)?(?:ai|machine\s+learning|foundation)\s+models?\s+on\s+(?:customer|personal)\s+data)\b/i.test(
            corpus,
          );

        if (!hasDpa || hasMissingDpaFlag) gaps.push('Missing executed Data Processing Addendum (DPA)');
        if (!hasSubprocessorPolicy) gaps.push('No subprocessor disclosure/notice schedule found');
        if (hasSlowBreachNotice) {
          gaps.push('Security incident notification window exceeds 72-hour baseline');
        } else if (!has72hBreachNotice) {
          gaps.push('Missing explicit <= 72-hour security incident notification commitment');
        }
        if (hasAiTrainingExposure) {
          gaps.push('Permissive AI model training clause on customer/personal data detected');
        }

        if (gaps.length > 0) {
          return {
            passed: false,
            status: 'fail',
            severity: hasMissingDpaFlag || !hasDpa || hasAiTrainingExposure ? 'high' : 'medium',
            title: 'Privacy & DPA Compliance Gaps Detected',
            summary: `${gaps.length} privacy/DPA gap(s) under CORP-PRIV-04: ${gaps.join('; ')}.`,
            factIds,
            normIds,
            evidence: {
              hasDpa,
              hasMissingDpaFlag,
              hasSubprocessorPolicy,
              has72hBreachNotice,
              hasSlowBreachNotice,
              hasAiTrainingExposure,
              gaps,
            },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Privacy & DPA Baseline Verified',
          summary:
            'Executed DPA, subprocessor schedule, <= 72-hour incident notification, and AI data governance verified under CORP-PRIV-04.',
          factIds,
          normIds,
          evidence: { hasDpa, hasSubprocessorPolicy, has72hBreachNotice },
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
        const gaps = verifierResults.filter(v => v.output.status === 'fail' || v.output.status === 'warn');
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
          v => v.verifier.id === 'verify-co-piia-ip-chain' && (v.output.status === 'fail' || v.output.status === 'warn'),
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
            (v.output.status === 'fail' || v.output.status === 'warn'),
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
        requireAllVerifiersPassForAutoExecute: true,
        requireNoCriticalOrHighFindingsForAutoExecute: true,
      },
    },
  ],
};
