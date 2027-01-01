import { z } from 'zod';
import {
  ActStatus,
  EpistemicStatus,
  KernelEntityId,
  KernelMatterId,
  NormHierarchy,
  NormVerificationStatus,
  PositionSeverity,
  type Act,
  type Fact,
  type Norm,
} from '@counsel-os/kernel';
import { VerifierStatus } from './lawpack';

const SHA256_RE = /^[0-9a-f]{64}$/;

export const ProofGapFactLink = z.object({
  id: KernelEntityId,
  content: z.string(),
  epistemicStatus: EpistemicStatus,
  sha256: z.string().regex(SHA256_RE),
  sourceUri: z.string(),
});
export type ProofGapFactLink = z.infer<typeof ProofGapFactLink>;

export const ProofGapNormLink = z.object({
  id: KernelEntityId,
  citation: z.string(),
  title: z.string().optional(),
  jurisdiction: z.string(),
  hierarchy: NormHierarchy,
  verificationStatus: NormVerificationStatus,
});
export type ProofGapNormLink = z.infer<typeof ProofGapNormLink>;

/**
 * A verbatim quote that supports a finding. The runner verified the quote against the source Fact.
 * `before` and `after` are the source text around the quote, for display.
 */
export const ProofGapCitation = z.object({
  factId: KernelEntityId,
  sourceUri: z.string().min(1),
  label: z.string().min(1),
  quote: z.string().min(1),
  before: z.string().default(''),
  after: z.string().default(''),
  location: z.string().optional(),
  /** Path of the extracted claim, such as `governance.filingDeadlines`. */
  claim: z.string().optional(),
});
export type ProofGapCitation = z.infer<typeof ProofGapCitation>;

export const ProofGapRemediationActLink = z.object({
  actId: KernelEntityId,
  kind: z.string(),
  title: z.string().optional(),
  status: ActStatus,
  artifactPaths: z.array(z.string()).default([]),
  receiptHash: z.string().regex(SHA256_RE).optional(),
});
export type ProofGapRemediationActLink = z.infer<typeof ProofGapRemediationActLink>;

/**
 * Canonical Proof & Gap Matrix Finding.
 * Every finding carries linked Fact(s) + Norm(s) + deterministic verifier status +
 * severity + candidate Remediation Act(s) + ProvenanceReceipt hash.
 */
export const ProofGapFinding = z
  .object({
    id: KernelEntityId,
    verifierId: KernelEntityId,
    verifierName: z.string().min(1),
    title: z.string().min(1),
    summary: z.string().min(1),
    status: VerifierStatus,
    passed: z.boolean(),
    severity: PositionSeverity,
    blocking: z.boolean(),
    factIds: z.array(KernelEntityId),
    facts: z.array(ProofGapFactLink),
    normIds: z.array(KernelEntityId),
    norms: z.array(ProofGapNormLink),
    citations: z.array(ProofGapCitation).default([]),
    clockIds: z.array(KernelEntityId).default([]),
    positionId: KernelEntityId.optional(),
    remediationActs: z.array(ProofGapRemediationActLink).default([]),
    provenanceReceiptHash: z.string().regex(SHA256_RE),
    evidence: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    v => !(v.status === 'pass' && !v.passed),
    'ProofGapFinding contradiction: status "pass" requires passed=true.',
  )
  .refine(
    v => !(v.status === 'fail' && v.passed),
    'ProofGapFinding contradiction: status "fail" requires passed=false.',
  );
export type ProofGapFinding = z.infer<typeof ProofGapFinding>;

export const ProofGapMatrixSummary = z.object({
  totalFindings: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  warned: z.number().int().nonnegative(),
  notApplicable: z.number().int().nonnegative(),
  blockingFailures: z.number().int().nonnegative(),
  bySeverity: z.object({
    critical: z.number().int().nonnegative(),
    high: z.number().int().nonnegative(),
    medium: z.number().int().nonnegative(),
    low: z.number().int().nonnegative(),
    info: z.number().int().nonnegative(),
  }),
});
export type ProofGapMatrixSummary = z.infer<typeof ProofGapMatrixSummary>;

export const IngestionIssueKind = z.enum([
  'unreadable_file',
  'empty_file',
  'partial_extraction',
  'unresolved_changes',
  'unresolved_comments',
  'struck_or_hidden_text',
  'truncated_file',
  'unsupported_file',
  'skipped_entry',
  'missing_file',
  'invalid_policy',
]);
export type IngestionIssueKind = z.infer<typeof IngestionIssueKind>;

export const IngestionIssue = z.object({
  path: z.string().min(1),
  kind: IngestionIssueKind,
  message: z.string().min(1),
  extension: z.string().optional(),
  byteLength: z.number().int().nonnegative().optional(),
});
export type IngestionIssue = z.infer<typeof IngestionIssue>;

export const ProofGapMatrix = z.object({
  version: z.literal(1).default(1),
  runId: KernelEntityId,
  processId: z.string().min(1),
  lawPackId: z.string().min(1),
  lawPackVersion: z.string().min(1),
  matterId: KernelMatterId,
  generatedAt: z.string().min(1),
  matrixArtifactPath: z.string().min(1),
  matrixMarkdownPath: z.string().min(1),
  matrixReceiptHash: z.string().regex(SHA256_RE),
  ingestionIssues: z.array(IngestionIssue).default([]),
  summary: ProofGapMatrixSummary,
  findings: z.array(ProofGapFinding),
});
export type ProofGapMatrix = z.infer<typeof ProofGapMatrix>;

export function summarizeFindings(findings: readonly ProofGapFinding[]): ProofGapMatrixSummary {
  const bySeverity = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  let passed = 0;
  let failed = 0;
  let warned = 0;
  let notApplicable = 0;
  let blockingFailures = 0;

  for (const f of findings) {
    bySeverity[f.severity] += 1;
    if (f.status === 'pass') passed += 1;
    else if (f.status === 'fail') {
      failed += 1;
      if (f.blocking) blockingFailures += 1;
    } else if (f.status === 'warn') warned += 1;
    else notApplicable += 1;
  }

  return {
    totalFindings: findings.length,
    passed,
    failed,
    warned,
    notApplicable,
    blockingFailures,
    bySeverity,
  };
}

export function buildFactLinks(factIds: readonly string[], factsById: ReadonlyMap<string, Fact>): ProofGapFactLink[] {
  const out: ProofGapFactLink[] = [];
  for (const id of factIds) {
    const f = factsById.get(id);
    if (!f) continue;
    out.push({
      id: f.id,
      content: f.content,
      epistemicStatus: f.epistemicStatus,
      sha256: f.sha256,
      sourceUri: f.sourceRef.uri,
    });
  }
  return out;
}

export function buildNormLinks(normIds: readonly string[], normsById: ReadonlyMap<string, Norm>): ProofGapNormLink[] {
  const out: ProofGapNormLink[] = [];
  for (const id of normIds) {
    const n = normsById.get(id);
    if (!n) continue;
    out.push({
      id: n.id,
      citation: n.citation,
      ...(n.title ? { title: n.title } : {}),
      jurisdiction: n.jurisdiction,
      hierarchy: n.hierarchy,
      verificationStatus: n.verificationStatus,
    });
  }
  return out;
}

export function actToRemediationLink(act: Act): ProofGapRemediationActLink {
  return {
    actId: act.id,
    kind: act.kind,
    ...(act.title ? { title: act.title } : {}),
    status: act.status,
    artifactPaths: [...act.artifactPaths],
    ...(act.receiptHash ? { receiptHash: act.receiptHash } : {}),
  };
}

function escapeCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderProofGapMatrixMarkdown(input: {
  runId: string;
  processId: string;
  lawPackId: string;
  lawPackVersion: string;
  matterId: string;
  generatedAt: string;
  ingestionIssues?: readonly IngestionIssue[];
  findings: ReadonlyArray<{
    id: string;
    verifierId: string;
    verifierName: string;
    title: string;
    summary: string;
    status: VerifierStatus;
    severity: PositionSeverity;
    blocking: boolean;
    factIds: string[];
    normIds: string[];
    remediationActs: ProofGapRemediationActLink[];
    provenanceReceiptHash?: string;
    citations?: readonly ProofGapCitation[];
    evidence?: Record<string, unknown>;
  }>;
}): string {
  const lines: string[] = [
    `# Proof & Gap Matrix — ${input.processId}`,
    '',
    `- **Run ID:** \`${input.runId}\``,
    `- **LawPack:** \`${input.lawPackId}@${input.lawPackVersion}\``,
    `- **Matter:** \`${input.matterId}\``,
    `- **Generated At:** ${input.generatedAt}`,
    '',
  ];

  if (input.ingestionIssues && input.ingestionIssues.length > 0) {
    lines.push(
      '## Incomplete / Skipped Evidence',
      '',
      '| Path | Issue | Details |',
      '|---|---|---|',
    );
    for (const issue of input.ingestionIssues) {
      lines.push(
        `| ${escapeCell(issue.path)} | ${issue.kind} | ${escapeCell(issue.message)} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '| Finding | Verifier | Status | Severity | Blocking | Facts | Norms | Remediation Acts | Receipt |',
    '|---|---|---|---|---|---|---|---|---|',
  );

  for (const f of input.findings) {
    const acts =
      f.remediationActs.length > 0
        ? f.remediationActs.map(a => `${a.actId} (${a.status})`).join(', ')
        : 'none';
    const receiptShort = f.provenanceReceiptHash ? f.provenanceReceiptHash.slice(0, 12) : 'pending';
    lines.push(
      `| ${escapeCell(f.title)} | ${escapeCell(f.verifierId)} | ${f.status} | ${f.severity} | ${f.blocking ? 'yes' : 'no'} | ${escapeCell(f.factIds.join(', ') || 'none')} | ${escapeCell(f.normIds.join(', ') || 'none')} | ${escapeCell(acts)} | \`${receiptShort}\` |`,
    );
  }

  lines.push('', '## Finding Details', '');
  for (const f of input.findings) {
    lines.push(`### ${f.title} (\`${f.id}\`)`);
    lines.push(`- **Verifier:** ${f.verifierName} (\`${f.verifierId}\`) — **${f.status.toUpperCase()}** (severity: \`${f.severity}\`, blocking: \`${f.blocking}\`)`);
    lines.push(`- **Summary:** ${f.summary}`);
    lines.push(`- **Linked Facts:** ${f.factIds.length > 0 ? f.factIds.map(id => `\`${id}\``).join(', ') : 'none'}`);
    lines.push(`- **Linked Norms:** ${f.normIds.length > 0 ? f.normIds.map(id => `\`${id}\``).join(', ') : 'none'}`);
    for (const c of f.citations ?? []) {
      lines.push(`- **Verbatim Quote (${escapeCell(c.label)}):** "${escapeCell(c.quote)}"`);
    }
    if (f.remediationActs.length > 0) {
      lines.push(
        `- **Candidate Remediation Acts:** ${f.remediationActs.map(a => `\`${a.actId}\` (${a.kind}, ${a.status})`).join(', ')}`,
      );
    }
    const unconfirmedClocks = Array.isArray(f.evidence?.['unconfirmedClocks'])
      ? (f.evidence!['unconfirmedClocks'] as Array<{ deadline?: string; triggerEvent?: string }>)
      : [];
    if (unconfirmedClocks.length > 0) {
      const formatted = unconfirmedClocks
        .map(c => `${c.deadline ?? 'unknown'} (${c.triggerEvent ?? 'clock'})`)
        .join('; ');
      lines.push(`- **Clock Dates to Confirm (confirm this date):** ${formatted}`);
    }
    if (f.provenanceReceiptHash) {
      lines.push(`- **Provenance Receipt:** \`${f.provenanceReceiptHash}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
