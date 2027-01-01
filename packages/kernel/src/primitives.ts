import { createHash } from 'node:crypto';
import { z } from 'zod';
import { InteractionMode, MatterLocality } from '@counsel-os/contracts';

const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Safe identifier for kernel primitives (alphanumeric plus `:`, `_`, `-`, `.`). */
export const KernelEntityId = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(v => !/[/\\\0]/.test(v) && v !== '.' && v !== '..', 'entity id cannot contain path separators');
export type KernelEntityId = z.infer<typeof KernelEntityId>;

/** Safe single-segment matter identifier matching WorkspaceStore matter conventions. */
export const KernelMatterId = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(v => !/[/\\\0]/.test(v) && v !== '.' && v !== '..', 'matterId must be a single safe folder segment');
export type KernelMatterId = z.infer<typeof KernelMatterId>;

export const SourceRefKind = z.enum([
  'workspace_file',
  'url',
  'authority_receipt',
  'provenance_receipt',
  'ledger',
  'docket',
  'manual',
  'external',
]);
export type SourceRefKind = z.infer<typeof SourceRefKind>;

export const SourceRef = z.object({
  kind: SourceRefKind.default('workspace_file'),
  uri: z.string().trim().min(1).max(600),
  label: z.string().trim().max(240).optional(),
  excerpt: z.string().max(1000).optional(),
});
export type SourceRef = z.infer<typeof SourceRef>;

// ── Primitive 1: Actor ──────────────────────────────────────────────────────

export const ActorKind = z.enum([
  'person',
  'organization',
  'entity',
  'trust',
  'agency',
  'court',
  'counsel',
  'witness',
  'notary',
  'system',
  'other',
]);
export type ActorKind = z.infer<typeof ActorKind>;

export const Actor = z.object({
  id: KernelEntityId,
  name: z.string().trim().min(1).max(200),
  kind: ActorKind,
  capacity: z.string().trim().max(160).optional(),
  delegatedAuthority: z.array(z.string().trim().min(1).max(240)).max(64).default([]),
  jurisdiction: z.string().trim().max(120).optional(),
  conflictWalls: z.array(z.string().trim().min(1).max(160)).max(64).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Actor = z.infer<typeof Actor>;

// ── Primitive 2: Fact / Evidence ────────────────────────────────────────────

export const EpistemicStatus = z.enum([
  'verified_record',
  'stipulated',
  'asserted',
  'disputed',
  'superseded',
]);
export type EpistemicStatus = z.infer<typeof EpistemicStatus>;

export const Fact = z.object({
  id: KernelEntityId,
  matterId: KernelMatterId,
  content: z.string().trim().min(1).max(8000),
  data: z.record(z.string(), z.unknown()).optional(),
  sourceRef: SourceRef,
  sha256: z.string().regex(SHA256_RE, 'sha256 must be a 64-char lowercase hex digest'),
  epistemicStatus: EpistemicStatus,
  asOf: z.string().min(1),
  privilegeTags: z.array(z.string().trim().min(1).max(80)).max(32).default([]),
  legalHold: z.boolean().default(false),
  supersededById: KernelEntityId.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Fact = z.infer<typeof Fact>;

// ── Primitive 3: Norm ───────────────────────────────────────────────────────

export const NormHierarchy = z.enum([
  'constitution',
  'statute',
  'regulation',
  'case_law',
  'court_rule',
  'agency_guidance',
  'bylaw',
  'contract',
  'policy',
  'playbook',
  'other',
]);
export type NormHierarchy = z.infer<typeof NormHierarchy>;

export const NormVerificationStatus = z.enum([
  'verified_live',
  'verified_cached',
  'unverified',
  'superseded',
  'repealed',
]);
export type NormVerificationStatus = z.infer<typeof NormVerificationStatus>;

export const Norm = z.object({
  id: KernelEntityId,
  matterId: KernelMatterId.optional(),
  title: z.string().trim().max(240).optional(),
  jurisdiction: z.string().trim().min(1).max(120),
  hierarchy: NormHierarchy,
  citation: z.string().trim().min(1).max(300),
  summary: z.string().max(4000).optional(),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().optional(),
  verificationStatus: NormVerificationStatus.default('unverified'),
  sourceRef: SourceRef,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Norm = z.infer<typeof Norm>;

// ── Primitive 4: Position (Hohfeldian Legal Relation) ───────────────────────

export const PositionRelation = z.enum([
  'right',
  'obligation',
  'power',
  'prohibition',
  'status',
  'exposure',
]);
export type PositionRelation = z.infer<typeof PositionRelation>;

export const PositionStatus = z.enum([
  'active',
  'satisfied',
  'breached',
  'waived',
  'disputed',
  'expired',
  'pending',
]);
export type PositionStatus = z.infer<typeof PositionStatus>;

export const PositionSeverity = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export type PositionSeverity = z.infer<typeof PositionSeverity>;

/** Most facts that one Position can link. A finding can cite more, and it keeps the complete list. */
export const MAX_POSITION_FACT_IDS = 64;

export const Position = z.object({
  id: KernelEntityId,
  matterId: KernelMatterId.optional(),
  relation: PositionRelation,
  subjectActorId: KernelEntityId,
  counterActorId: KernelEntityId.optional(),
  summary: z.string().trim().min(1).max(1000),
  normIds: z.array(KernelEntityId).max(64).default([]),
  factIds: z.array(KernelEntityId).max(MAX_POSITION_FACT_IDS).default([]),
  status: PositionStatus.default('active'),
  severity: PositionSeverity.default('medium'),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Position = z.infer<typeof Position>;

// ── Primitive 5: Clock / Legal Trigger ──────────────────────────────────────

export const ClockConsequenceSeverity = z.enum([
  'fatal',
  'forfeiture',
  'penalty',
  'auto_renew',
  'advisory',
]);
export type ClockConsequenceSeverity = z.infer<typeof ClockConsequenceSeverity>;

export const ClockStatus = z.enum([
  'open',
  'overdue',
  'due_soon',
  'satisfied',
  'waived',
  'expired',
  'superseded',
]);
export type ClockStatus = z.infer<typeof ClockStatus>;

export const Clock = z.object({
  id: KernelEntityId,
  matterId: KernelMatterId.optional(),
  triggerEvent: z.string().trim().min(1).max(400),
  governingNormId: KernelEntityId.optional(),
  jurisdiction: z.string().trim().min(1).max(120).default('general'),
  computedDeadline: z.string().trim().min(1).max(64),
  consequenceSeverity: ClockConsequenceSeverity,
  status: ClockStatus.default('open'),
  description: z.string().max(1000).optional(),
  sourceRef: SourceRef.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Clock = z.infer<typeof Clock>;

// ── Primitive 6: Act / Ceremony ─────────────────────────────────────────────

export const ActStatus = z.enum([
  'draft',
  'pending_approval',
  'ready',
  'executed',
  'rejected',
  'failed',
  'voided',
]);
export type ActStatus = z.infer<typeof ActStatus>;

export const ActPrecondition = z.object({
  id: KernelEntityId,
  description: z.string().trim().min(1).max(400),
  satisfied: z.boolean().default(false),
  verifiedBy: z.string().trim().max(120).optional(),
});
export type ActPrecondition = z.infer<typeof ActPrecondition>;

export const Act = z.object({
  id: KernelEntityId,
  matterId: KernelMatterId.optional(),
  kind: z.string().trim().min(1).max(120),
  title: z.string().trim().max(240).optional(),
  preconditions: z.array(ActPrecondition).max(64).default([]),
  artifactPaths: z.array(z.string().trim().min(1).max(400)).max(64).default([]),
  receiptHash: z.string().regex(SHA256_RE, 'receiptHash must be a 64-char lowercase hex digest').optional(),
  status: ActStatus.default('draft'),
  executedByActorId: KernelEntityId.optional(),
  disengagementRef: KernelEntityId.optional(),
  executedAt: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Act = z.infer<typeof Act>;

// ── Primitive 7: Matter Policy Bridge ───────────────────────────────────────

export const MatterKernelPolicy = z.object({
  matterId: KernelMatterId,
  title: z.string().trim().min(1).max(240),
  stage: z.enum(['intake', 'working', 'closed']).default('working'),
  locality: MatterLocality,
  interactionMode: InteractionMode,
  counterparty: z.string().nullable().default(null),
  privilegeTags: z.array(z.string().trim().min(1).max(80)).default([]),
  conflictWalls: z.array(z.string().trim().min(1).max(160)).default([]),
  legalHold: z.boolean().default(false),
  source: z.enum(['matter_md', 'db', 'merged', 'workspace_default']),
  matterPath: z.string().optional(),
  /** Policy values that were not valid and failed closed. */
  policyWarnings: z.array(z.string()).default([]),
});
export type MatterKernelPolicy = z.infer<typeof MatterKernelPolicy>;

// ── Primitive 8: Judgment & Disengagement Ledger ────────────────────────────

export const VerifierResult = z.object({
  verifier: z.string().trim().min(1).max(120),
  passed: z.boolean(),
  severity: z.enum(['error', 'warning', 'info']).default('info'),
  message: z.string().max(600).optional(),
});
export type VerifierResult = z.infer<typeof VerifierResult>;

export const DisengagementAutonomyLevel = z.enum(['L2', 'L3']);
export type DisengagementAutonomyLevel = z.infer<typeof DisengagementAutonomyLevel>;

export const JudgmentOutcome = z.enum(['accepted_as_is', 'edited', 'rejected']);
export type JudgmentOutcome = z.infer<typeof JudgmentOutcome>;

export const DisengagementCategory = z.enum([
  'substantive_law',
  'commercial_posture',
  'drafting_style',
  'over_redlining',
  'factual_error',
  'missing_context',
  'policy_violation',
  'formatting',
  'other',
]);
export type DisengagementCategory = z.infer<typeof DisengagementCategory>;

export const JudgmentRecord = z.object({
  id: KernelEntityId,
  proposalId: z.string().trim().min(1).max(160),
  /** The process run that made the proposal. One run can receive many judgments. */
  runId: KernelEntityId.optional(),
  matterId: KernelMatterId.optional(),
  taskClass: z.string().trim().min(1).max(120),
  verifierResults: z.array(VerifierResult).max(64).default([]),
  decidedByActorId: KernelEntityId,
  autonomyLevel: DisengagementAutonomyLevel,
  outcome: JudgmentOutcome,
  disengagementCategory: DisengagementCategory.optional(),
  diffSummary: z.string().max(4000).optional(),
  artifactPath: z.string().trim().max(2048).optional(),
  receiptHash: z.string().regex(SHA256_RE).optional(),
  createdAt: z.string().min(1),
});
export type JudgmentRecord = z.infer<typeof JudgmentRecord>;

export interface DisengagementWindow {
  days?: number;
  from?: string;
  to?: string;
  asOf?: string | Date;
}

export interface TaskClassDisengagementBreakdown {
  taskClass: string;
  totalJudgments: number;
  judgedRuns: number;
  acceptedAsIs: number;
  edited: number;
  rejected: number;
  disengagements: number;
  disengagementRate: number;
  per100Runs: number;
}

export interface DisengagementRateSummary {
  taskClass: string;
  window: {
    from: string | null;
    to: string;
    days: number | null;
  };
  totalJudgments: number;
  /** Distinct process runs with a judgment. A judgment without a `runId` is its own run. */
  judgedRuns: number;
  acceptedAsIs: number;
  edited: number;
  rejected: number;
  disengagements: number;
  /** Share of judgments that are disengagements (0..1). */
  disengagementRate: number;
  /**
   * Disengagements for each 100 judged runs. It can be more than 100, because one run can have many
   * disengagements. Approvals do not reduce it: more decisions on one run are not more runs.
   */
  per100Runs: number;
  verifierPassRate: number | null;
  byCategory: Record<string, number>;
  byAutonomyLevel: { L2: number; L3: number };
  byTaskClass: TaskClassDisengagementBreakdown[];
}

/** Deterministic SHA-256 helper for Fact content + structured data + source URI. */
export function computeFactSha256(input: {
  content: string;
  data?: Record<string, unknown>;
  sourceRef: SourceRef;
}): string {
  const canonical = JSON.stringify({
    content: input.content,
    data: input.data ?? null,
    sourceRef: {
      kind: input.sourceRef.kind,
      uri: input.sourceRef.uri,
      label: input.sourceRef.label ?? null,
      excerpt: input.sourceRef.excerpt ?? null,
    },
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function parseWindowBound(raw: string, boundary: 'start' | 'end'): number {
  const trimmed = raw.trim();
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    const suffix = boundary === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
    const ms = Date.parse(`${trimmed}${suffix}`);
    if (!Number.isFinite(ms)) throw new Error(`Invalid window date: "${raw}"`);
    return ms;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`Invalid window timestamp: "${raw}"`);
  return ms;
}

function roundMetric(n: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

/** True when a JudgmentRecord represents a human intervention (edited or rejected). */
export function isDisengagement(record: Pick<JudgmentRecord, 'outcome'>): boolean {
  return record.outcome === 'edited' || record.outcome === 'rejected';
}

/**
 * Deterministic computation of disengagement metrics for a taskClass and time window.
 * Supply `window.asOf` (or `window.from`/`window.to`) for 100% reproducible evaluations.
 */
export function disengagementRate(
  records: readonly JudgmentRecord[],
  taskClass?: string | null,
  window: DisengagementWindow = {},
): DisengagementRateSummary {
  const normalizedTaskClass = taskClass?.trim() || 'all';
  const asOfMs =
    window.asOf instanceof Date
      ? window.asOf.getTime()
      : typeof window.asOf === 'string'
        ? parseWindowBound(window.asOf, 'end')
        : Date.now();

  const toMs = window.to ? parseWindowBound(window.to, 'end') : asOfMs;
  let fromMs: number | null = null;
  let resolvedDays: number | null = null;

  if (window.from) {
    fromMs = parseWindowBound(window.from, 'start');
  } else if (typeof window.days === 'number') {
    if (!Number.isFinite(window.days) || window.days < 0) {
      throw new Error(`Invalid window.days: ${window.days}`);
    }
    resolvedDays = window.days;
    fromMs = toMs - window.days * 86_400_000;
  }

  if (fromMs !== null && fromMs > toMs) {
    throw new Error('Disengagement window "from" cannot be later than "to".');
  }

  const filtered = records.filter(r => {
    if (normalizedTaskClass !== 'all' && r.taskClass !== normalizedTaskClass) return false;
    const ts = Date.parse(r.createdAt);
    if (!Number.isFinite(ts)) return false;
    if (fromMs !== null && ts < fromMs) return false;
    if (ts > toMs) return false;
    return true;
  });

  let acceptedAsIs = 0;
  let edited = 0;
  let rejected = 0;
  let totalVerifierChecks = 0;
  let passedVerifierChecks = 0;
  const byAutonomyLevel = { L2: 0, L3: 0 };
  const rawCategories = new Map<string, number>();
  const judgedRunKeys = new Set<string>();
  const buckets = new Map<
    string,
    { acceptedAsIs: number; edited: number; rejected: number; runKeys: Set<string> }
  >();

  for (const r of filtered) {
    if (r.outcome === 'accepted_as_is') acceptedAsIs += 1;
    else if (r.outcome === 'edited') edited += 1;
    else if (r.outcome === 'rejected') rejected += 1;

    byAutonomyLevel[r.autonomyLevel] += 1;

    if (isDisengagement(r)) {
      const cat = r.disengagementCategory ?? 'uncategorized';
      rawCategories.set(cat, (rawCategories.get(cat) ?? 0) + 1);
    }

    for (const v of r.verifierResults) {
      totalVerifierChecks += 1;
      if (v.passed) passedVerifierChecks += 1;
    }

    let bucket = buckets.get(r.taskClass);
    if (!bucket) {
      bucket = { acceptedAsIs: 0, edited: 0, rejected: 0, runKeys: new Set() };
      buckets.set(r.taskClass, bucket);
    }
    const runKey = r.runId ? `run:${r.runId}` : `judgment:${r.id}`;
    judgedRunKeys.add(runKey);
    bucket.runKeys.add(runKey);
    if (r.outcome === 'accepted_as_is') bucket.acceptedAsIs += 1;
    else if (r.outcome === 'edited') bucket.edited += 1;
    else if (r.outcome === 'rejected') bucket.rejected += 1;
  }

  const totalJudgments = filtered.length;
  const disengagements = edited + rejected;
  const rate = totalJudgments === 0 ? 0 : roundMetric(disengagements / totalJudgments, 6);
  const judgedRuns = judgedRunKeys.size;
  const per100Runs = judgedRuns === 0 ? 0 : roundMetric((disengagements / judgedRuns) * 100, 2);
  const verifierPassRate =
    totalVerifierChecks === 0 ? null : roundMetric(passedVerifierChecks / totalVerifierChecks, 6);

  const byCategory: Record<string, number> = {};
  for (const key of [...rawCategories.keys()].sort((a, b) => a.localeCompare(b))) {
    byCategory[key] = rawCategories.get(key)!;
  }

  const byTaskClass: TaskClassDisengagementBreakdown[] = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tc, b]) => {
      const total = b.acceptedAsIs + b.edited + b.rejected;
      const dis = b.edited + b.rejected;
      return {
        taskClass: tc,
        totalJudgments: total,
        judgedRuns: b.runKeys.size,
        acceptedAsIs: b.acceptedAsIs,
        edited: b.edited,
        rejected: b.rejected,
        disengagements: dis,
        disengagementRate: total === 0 ? 0 : roundMetric(dis / total, 6),
        per100Runs: b.runKeys.size === 0 ? 0 : roundMetric((dis / b.runKeys.size) * 100, 2),
      };
    });

  return {
    taskClass: normalizedTaskClass,
    window: {
      from: fromMs !== null ? new Date(fromMs).toISOString() : null,
      to: new Date(toMs).toISOString(),
      days: resolvedDays,
    },
    totalJudgments,
    judgedRuns,
    acceptedAsIs,
    edited,
    rejected,
    disengagements,
    disengagementRate: rate,
    per100Runs,
    verifierPassRate,
    byCategory,
    byAutonomyLevel,
    byTaskClass,
  };
}
