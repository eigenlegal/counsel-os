import type { UpsertClockInput } from '@counsel-os/kernel';
import type { LawPack } from './lawpack';
import {
  ConnectorManifest,
  type PartnerCitationRecord,
  type PartnerConnectorPlugin,
} from './partner-connector';

/**
 * Deterministic local zero-data-custody PartnerConnector plugin for the synthetic
 * reference LawPack. Works completely offline and on `local_only` matters.
 */
export const SYNTHETIC_LOCAL_PARTNER_MANIFEST: ConnectorManifest = ConnectorManifest.parse({
  id: 'synthetic-standards-local',
  version: '1.0.0',
  name: 'Synthetic Commercial Standards Index (Local)',
  publisher: 'Synthetic Legal Standards Institute',
  domain: 'commercial_compliance',
  description: 'Deterministic local synthetic norm publisher for headless runtime testing and reference execution.',
  authType: 'none',
  docsUrl: 'https://docs.example.invalid/synthetic-standards',
  rateLimit: { requestsPerMinute: 120, burst: 20, concurrency: 4 },
  locality: 'local',
  zeroDataCustody: true,
  enterpriseApproved: true,
});

/**
 * Example cloud PartnerConnector manifest requiring a vault-scoped API key.
 * Used to verify zero-data-custody privacy walls (`local_only` block) and
 * per-vault Keychain key isolation (`vault:<vaultId>:partner:synthetic_cloud_docket`).
 */
export const SYNTHETIC_CLOUD_PARTNER_MANIFEST: ConnectorManifest = ConnectorManifest.parse({
  id: 'synthetic-cloud-docket',
  version: '1.0.0',
  name: 'Synthetic Cloud Regulatory & Docket Feed',
  publisher: 'Synthetic Docket Publisher Corp.',
  domain: 'regulatory_dockets',
  description: 'Direct machine-to-publisher synthetic cloud feed using a vault-scoped API key.',
  authType: 'api_key',
  keychainKey: 'partner:synthetic_cloud_docket',
  signupUrl: 'https://portal.example.invalid/signup',
  docsUrl: 'https://docs.example.invalid/cloud-docket',
  endpointUrl: 'https://api.example.invalid/v1/dockets',
  rateLimit: { requestsPerMinute: 30, burst: 5, concurrency: 2 },
  locality: 'cloud',
  zeroDataCustody: true,
  enterpriseApproved: false,
});

export const syntheticLocalPartnerPlugin: PartnerConnectorPlugin = {
  manifest: SYNTHETIC_LOCAL_PARTNER_MANIFEST,
  query(request, ctx): PartnerCitationRecord[] {
    const retrievedAt = ctx.now.toISOString();
    const catalog: PartnerCitationRecord[] = [
      {
        id: 'norm:syn:101',
        connectorId: SYNTHETIC_LOCAL_PARTNER_MANIFEST.id,
        publisher: SYNTHETIC_LOCAL_PARTNER_MANIFEST.publisher,
        citation: 'SYN-COM-101',
        title: 'Commercial Liability Cap Floor',
        jurisdiction: 'US-SYN',
        hierarchy: 'playbook',
        url: 'https://docs.example.invalid/synthetic-standards/SYN-COM-101',
        versionDate: '2026-01-01',
        retrievedAt,
        bodyText:
          'Standard commercial agreements must cap aggregate direct liability at no less than 12 months of fees paid or payable and avoid uncapped general consequential liability.',
        excerpt: 'Aggregate liability cap must be >= 12 months fees and not uncapped.',
        effectiveFrom: '2026-01-01',
        verificationStatus: 'verified_cached',
      },
      {
        id: 'norm:syn:102',
        connectorId: SYNTHETIC_LOCAL_PARTNER_MANIFEST.id,
        publisher: SYNTHETIC_LOCAL_PARTNER_MANIFEST.publisher,
        citation: 'SYN-COM-102',
        title: 'Renewal & Termination Notice Window',
        jurisdiction: 'US-SYN',
        hierarchy: 'policy',
        url: 'https://docs.example.invalid/synthetic-standards/SYN-COM-102',
        versionDate: '2026-01-01',
        retrievedAt,
        bodyText:
          'Auto-renewing agreements must state an explicit expiration or renewal date and provide at least a 30-day advance opt-out notice window tracked on the matter docket.',
        excerpt: 'Track explicit expiration/renewal date with >= 30-day opt-out clock.',
        effectiveFrom: '2026-01-01',
        verificationStatus: 'verified_cached',
      },
      {
        id: 'norm:syn:103',
        connectorId: SYNTHETIC_LOCAL_PARTNER_MANIFEST.id,
        publisher: SYNTHETIC_LOCAL_PARTNER_MANIFEST.publisher,
        citation: 'SYN-COM-103',
        title: 'Explicit Governing Law Designation',
        jurisdiction: 'US-SYN',
        hierarchy: 'policy',
        url: 'https://docs.example.invalid/synthetic-standards/SYN-COM-103',
        versionDate: '2026-01-01',
        retrievedAt,
        bodyText:
          'Every executed commercial agreement must identify a specific governing law jurisdiction without unresolved drafting brackets.',
        excerpt: 'Identify explicit governing law jurisdiction with zero unresolved brackets.',
        effectiveFrom: '2026-01-01',
        verificationStatus: 'verified_cached',
      },
    ];

    if (request.citations && request.citations.length > 0) {
      const wanted = new Set(request.citations.map(c => c.toUpperCase()));
      return catalog.filter(c => wanted.has(c.citation.toUpperCase()));
    }
    return catalog;
  },
};

function addDaysIso(isoDate: string, deltaDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!Number.isFinite(dt.getTime())) return null;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function extractExpirationDate(text: string): string | null {
  const m = /(?:expiration\s*date|expires?\s*on|renewal\s*date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/i.exec(text);
  return m?.[1] ?? null;
}

/**
 * Deterministic synthetic reference LawPack (`synthetic.reference`).
 *
 * Exercises every primitive and stage of `@counsel-os/processes`:
 * - PartnerConnector norm binding with canonical ProvenanceReceipts
 * - Deterministic Clock computation from matter facts
 * - 3 Deterministic Verifiers (blocking high-severity liability cap check,
 *   medium renewal notice clock check, low governing law/brackets check)
 * - Remediation Memo ArtifactGenerator linked to failed/warned findings
 * - L2 pause/approve/edit/reject gate + L3 automated clearance path
 */
export const SYNTHETIC_REFERENCE_LAWPACK: LawPack = {
  id: 'synthetic.reference',
  version: '1.0.0',
  name: 'Synthetic Commercial Compliance Reference LawPack',
  description:
    'Deterministic synthetic reference LawPack verifying headless ProcessRunner parity, Proof & Gap Matrix generation, L2/L3 gating, and Disengagement capture.',
  domain: 'commercial_compliance',

  normSources: [
    {
      id: 'ns-synthetic-standards',
      name: 'Synthetic Commercial Standards',
      jurisdiction: 'US-SYN',
      hierarchy: 'policy',
      connectorId: SYNTHETIC_LOCAL_PARTNER_MANIFEST.id,
      connectorManifest: SYNTHETIC_LOCAL_PARTNER_MANIFEST,
      queryTemplate: {
        query: 'commercial liability cap renewal notice governing law',
        jurisdiction: 'US-SYN',
        citations: ['SYN-COM-101', 'SYN-COM-102', 'SYN-COM-103'],
      },
    },
  ],

  clockRules: [
    {
      id: 'clk-renewal-opt-out',
      name: 'Renewal Opt-Out Notice Deadline',
      description: 'Computes 30-day advance opt-out notice deadline prior to stated contract expiration date.',
      triggerEvent: 'Contract expiration / auto-renewal date',
      offsetDays: -30,
      jurisdiction: 'US-SYN',
      consequenceSeverity: 'auto_renew',
      governingNormId: 'norm:syn:102',
      evaluate({ matterId, facts }) {
        const clocks: UpsertClockInput[] = [];
        for (const f of facts) {
          const exp = extractExpirationDate(f.content);
          if (!exp) continue;
          const noticeDate = addDaysIso(exp, -30);
          if (!noticeDate) continue;
          clocks.push({
            id: `clk:${matterId}:renewal-opt-out:${exp}`,
            matterId,
            triggerEvent: `Auto-renewal opt-out notice due 30 days before ${exp}`,
            governingNormId: 'norm:syn:102',
            jurisdiction: 'US-SYN',
            computedDeadline: noticeDate,
            consequenceSeverity: 'auto_renew',
            status: 'open',
            description: `Derived from fact ${f.id} (${f.sourceRef.uri}).`,
            sourceRef: f.sourceRef,
          });
        }
        return clocks;
      },
    },
  ],

  deterministicVerifiers: [
    {
      id: 'verify-liability-cap',
      name: 'Liability Cap Adequacy Verifier',
      description: 'Verifies agreement contains a bounded >= 12-month fee liability cap and no uncapped general liability.',
      severity: 'high',
      blocking: true,
      positionRelation: 'exposure',
      remediationGeneratorIds: ['gen-remediation-memo'],
      run({ facts, norms }) {
        const matchingNormIds = norms
          .filter(n => n.citation === 'SYN-COM-101')
          .map(n => n.id);
        const allText = facts.map(f => f.content).join('\n');
        const factIds = facts.map(f => f.id);

        const hasUncapped = /\b(?:unlimited\s+liability|uncapped\s+liability|no\s+cap\s+on\s+liability)\b/i.test(allText);
        const hasAdequateCap = /\b(?:12\s+months?\s+(?:of\s+)?fees|twelve\s+\(12\)\s+months?\s+(?:of\s+)?fees)\b/i.test(allText);

        if (hasUncapped || !hasAdequateCap) {
          return {
            passed: false,
            status: 'fail',
            severity: 'high',
            title: 'Liability Cap Exposure Detected',
            summary: hasUncapped
              ? 'Matter facts indicate unlimited/uncapped liability, violating SYN-COM-101 (>= 12 months fees cap).'
              : 'No explicit >= 12-month fee aggregate liability cap found in matter facts (SYN-COM-101).',
            factIds,
            normIds: matchingNormIds,
            evidence: { hasUncapped, hasAdequateCap },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Liability Cap Compliant',
          summary: 'Aggregate liability is bounded at 12 months of fees per SYN-COM-101.',
          factIds,
          normIds: matchingNormIds,
          evidence: { hasUncapped, hasAdequateCap },
        };
      },
    },
    {
      id: 'verify-renewal-clock',
      name: 'Renewal Notice Clock Verifier',
      description: 'Verifies renewal/expiration deadline is captured with a computed notice Clock.',
      severity: 'medium',
      blocking: false,
      positionRelation: 'obligation',
      remediationGeneratorIds: ['gen-remediation-memo'],
      run({ facts, norms, clocks }) {
        const matchingNormIds = norms
          .filter(n => n.citation === 'SYN-COM-102')
          .map(n => n.id);
        const factIds = facts.map(f => f.id);
        const clockIds = clocks.map(c => c.id);

        if (clocks.length === 0) {
          return {
            passed: false,
            status: 'warn',
            severity: 'medium',
            title: 'Missing Renewal Opt-Out Clock',
            summary: 'No contract expiration or renewal notice date was extracted into a tracked Clock (SYN-COM-102).',
            factIds,
            normIds: matchingNormIds,
            clockIds,
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Renewal Notice Clock Tracked',
          summary: `Tracked ${clocks.length} renewal notice clock(s) per SYN-COM-102.`,
          factIds,
          normIds: matchingNormIds,
          clockIds,
        };
      },
    },
    {
      id: 'verify-governing-law',
      name: 'Governing Law & Bracket Verifier',
      description: 'Verifies explicit governing law jurisdiction is stated with zero unresolved drafting brackets.',
      severity: 'low',
      blocking: false,
      positionRelation: 'status',
      remediationGeneratorIds: ['gen-remediation-memo'],
      run({ facts, norms }) {
        const matchingNormIds = norms
          .filter(n => n.citation === 'SYN-COM-103')
          .map(n => n.id);
        const allText = facts.map(f => f.content).join('\n');
        const factIds = facts.map(f => f.id);

        const hasGoverningLaw = /\bgoverning\s+law\b/i.test(allText);
        const hasOpenBrackets = /\[\s*(?:TBD|INSERT|STATE|JURISDICTION)[^\]]*\]/i.test(allText);

        if (!hasGoverningLaw || hasOpenBrackets) {
          return {
            passed: false,
            status: 'fail',
            severity: 'low',
            title: 'Governing Law Incomplete or Bracketed',
            summary: hasOpenBrackets
              ? 'Unresolved drafting bracket detected in governing law language (SYN-COM-103).'
              : 'No governing law designation detected in matter facts (SYN-COM-103).',
            factIds,
            normIds: matchingNormIds,
            evidence: { hasGoverningLaw, hasOpenBrackets },
          };
        }

        return {
          passed: true,
          status: 'pass',
          severity: 'info',
          title: 'Governing Law Designated',
          summary: 'Explicit governing law designation verified with zero unresolved brackets (SYN-COM-103).',
          factIds,
          normIds: matchingNormIds,
          evidence: { hasGoverningLaw, hasOpenBrackets },
        };
      },
    },
  ],

  artifactGenerators: [
    {
      id: 'gen-remediation-memo',
      name: 'Compliance Remediation Memo Generator',
      description: 'Generates a structured remediation memo with proposed clause fixes for every failed or warned verifier.',
      artifactKind: 'memo',
      actKind: 'remediation_memo',
      generate({ runId, matterId, actor, norms, verifierResults }) {
        const gaps = verifierResults.filter(v => v.output.status === 'fail' || v.output.status === 'warn');
        if (gaps.length === 0) return null;

        const normMap = new Map(norms.map(n => [n.id, n]));
        const lines: string[] = [
          `# Remediation Memo — ${matterId}`,
          '',
          `- **Run ID:** \`${runId}\``,
          `- **Prepared For Actor:** ${actor.name} (\`${actor.id}\`)`,
          `- **Open Gaps:** ${gaps.length}`,
          '',
          '## Proposed Remediations',
          '',
        ];

        for (const g of gaps) {
          const citations = g.output.normIds
            .map(id => normMap.get(id)?.citation ?? id)
            .join(', ');
          lines.push(`### ${g.output.title} [${g.output.status.toUpperCase()} / ${g.output.severity ?? g.verifier.severity}]`);
          lines.push(`- **Verifier:** \`${g.verifier.id}\``);
          lines.push(`- **Governing Norms:** ${citations || 'none'}`);
          lines.push(`- **Linked Facts:** ${g.output.factIds.join(', ') || 'none'}`);
          lines.push(`- **Finding:** ${g.output.summary}`);
          if (g.verifier.id === 'verify-liability-cap') {
            lines.push(
              '- **Proposed Clause:** "Except for indemnification obligations, each party\'s aggregate cumulative liability under this Agreement shall not exceed the fees paid or payable in the twelve (12) months preceding the claim."',
            );
          } else if (g.verifier.id === 'verify-renewal-clock') {
            lines.push(
              '- **Proposed Action:** Add explicit expiration date and calendar a 30-day advance non-renewal notice deadline.',
            );
          } else if (g.verifier.id === 'verify-governing-law') {
            lines.push(
              '- **Proposed Clause:** "This Agreement is governed by the laws of the State of Delaware, without regard to conflict-of-laws principles."',
            );
          }
          lines.push('');
        }

        return {
          fileName: 'remediation-memo.md',
          artifactKind: 'memo',
          title: `Compliance Remediation Memo (${gaps.length} gap${gaps.length === 1 ? '' : 's'})`,
          summary: `Remediation draft addressing ${gaps.map(g => g.verifier.id).join(', ')}.`,
          content: `${lines.join('\n')}\n`,
          findingVerifierIds: gaps.map(g => g.verifier.id),
          clockIds: [],
          preconditions: [
            {
              id: 'pre:actor_signoff',
              description: 'Named Actor approval required at L2 gate before executing remediation package.',
              satisfied: false,
            },
          ],
        };
      },
    },
  ],

  processes: [
    {
      id: 'synthetic.compliance_review',
      name: 'Synthetic Commercial Compliance Review',
      description:
        'Deterministic end-to-end commercial agreement check verifying liability cap, renewal clock, and governing law against synthetic standards.',
      taskClass: 'process.synthetic.compliance_review',
      normSourceIds: ['ns-synthetic-standards'],
      clockRuleIds: ['clk-renewal-opt-out'],
      verifierIds: ['verify-liability-cap', 'verify-renewal-clock', 'verify-governing-law'],
      artifactGeneratorIds: ['gen-remediation-memo'],
      policy: {
        minimumAutonomyForAutoExecute: 'L3',
        requireAllVerifiersPassForAutoExecute: true,
        requireNoCriticalOrHighFindingsForAutoExecute: true,
      },
    },
  ],
};
