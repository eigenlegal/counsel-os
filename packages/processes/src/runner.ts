import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import {
  AutonomyCeiling,
  findingCoverage,
  MatterLocality,
  PrivacyViolationError,
  type VaultManifest,
} from '@counsel-os/contracts';
import {
  extractDocxForVerification,
  extractPdfForVerification,
  stripInvisibleFormatCharsForVerification,
} from '@counsel-os/documents';
import {
  actorRefFromVaultManifest,
  assertActorCanAccessMatter,
  computeFactSha256,
  DisengagementCategory,
  KernelEntityId,
  KernelMatterId,
  JudgmentOutcome,
  KernelStore,
  MAX_POSITION_FACT_IDS,
  type Act,
  type Actor,
  type Clock,
  type Fact,
  type JudgmentRecord,
  type MatterKernelPolicy,
  type Norm,
  type Position,
  type UpsertClockInput,
  type UpsertFactInput,
  type VerifierResult,
} from '@counsel-os/kernel';
import { loadVaultManifest, type SecretStore } from '@counsel-os/platform';
import {
  DirectDriver,
  isProviderAllowedByLocality,
  refreshOllamaDriversLocality,
  verifyDriverLocality,
  type ProviderDriver,
  type ProviderRouter,
} from '@counsel-os/providers';
import {
  clipText,
  PolicyGuardedExtractor,
  ProviderSemanticExtractor,
  type SemanticExtractor,
} from './semantic-extractor';
import {
  MatterLedgerFile,
  MatterProvenanceFile,
  recordProvenanceReceipt,
  sha256Bytes,
  stricterLocality,
  verifyMatterProvenance,
  WorkspaceStore,
  type ProvenanceActorRef,
  type StateDb,
  type WorkspaceEntry,
} from '@counsel-os/storage';
import {
  LawPackRegistry,
  VerifierCheckOutputSchema,
  type DeterministicVerifierManifest,
  type LawPack,
  type ProcessDefinition,
  type VerifierCheckOutput,
} from './lawpack';
import {
  PartnerConnectorRegistry,
  type PartnerConnectorPlugin,
} from './partner-connector';
import { collectFindingCitations } from './finding-citations';
import { computeProcessPreflight, type ProcessPreflight } from './preflight';
import { parseDateWithAmbiguity } from './lawpacks/shared';
import {
  actToRemediationLink,
  buildFactLinks,
  buildNormLinks,
  IngestionIssue,
  ProofGapCitation,
  ProofGapFinding,
  ProofGapMatrix,
  renderProofGapMatrixMarkdown,
  summarizeFindings,
} from './proof-gap-matrix';

export const PROCESS_STAGES = [
  'ingest_facts',
  'bind_norms',
  'run_verifiers',
  'emit_proof_gap_matrix',
  'draft_remediations',
  'gate_or_execute',
] as const;
export const ProcessStage = z.enum(PROCESS_STAGES);
export type ProcessStage = z.infer<typeof ProcessStage>;

export const ProcessRunStatus = z.enum([
  'pending',
  'running',
  'awaiting_approval',
  'completed',
  'rejected',
  'failed',
]);
export type ProcessRunStatus = z.infer<typeof ProcessRunStatus>;

export const GatePauseReason = z.enum([
  'autonomy_ceiling_below_L3',
  'process_requires_human_review',
  'verifier_policy_failed',
  'matter_interaction_mode',
  'evidence_drifted',
  'incomplete_evidence',
  'draft_integrity_failed',
  'draft_dates_changed',
  'forced_gate',
]);
export type GatePauseReason = z.infer<typeof GatePauseReason>;

/** A deadline in a pending draft that is no longer the deadline of its Clock. */
export interface StaleDraftDate {
  actId: string;
  clockId: string;
  triggerEvent: string;
  draftedDeadline: string;
  /** Null when an Actor rejected the date, or when a later run replaced the Clock. */
  currentDeadline: string | null;
}

export interface EvidenceCompletenessReport {
  complete: boolean;
  ingestionIssues: IngestionIssue[];
  driftedEvidence: string[];
  tamperedDrafts: string[];
  staleDraftDates: StaleDraftDate[];
  invalidNorms: string[];
  verifierPolicyPassed: boolean;
}

export const ProcessGateState = z.object({
  status: z.enum(['pending', 'auto_executed', 'approved', 'edited', 'partially_approved', 'rejected']),
  reason: GatePauseReason.optional(),
  vaultAutonomyCeiling: AutonomyCeiling,
  verifierPolicyPassed: z.boolean(),
  matterInteractionMode: z.enum(['working', 'supervised', 'advisory']),
  pendingActIds: z.array(KernelEntityId).default([]),
  decidedByActorId: KernelEntityId.optional(),
  decision: z.enum(['approve', 'edit', 'reject', 'auto_execute']).optional(),
  judgmentIds: z.array(KernelEntityId).default([]),
  decidedAt: z.string().optional(),
  rationale: z.string().optional(),
});
export type ProcessGateState = z.infer<typeof ProcessGateState>;

export const ProcessEventType = z.enum([
  'run.created',
  'stage.started',
  'stage.completed',
  'gate.paused',
  'gate.decided',
  'item.decided',
  'run.auto_executed',
  'run.completed',
  'run.rejected',
  'run.failed',
]);
export type ProcessEventType = z.infer<typeof ProcessEventType>;

export const ProcessEvent = z.object({
  seq: z.number().int().positive(),
  runId: KernelEntityId,
  type: ProcessEventType,
  stage: ProcessStage.optional(),
  timestamp: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type ProcessEvent = z.infer<typeof ProcessEvent>;

export const StoredVerifierOutcome = z
  .object({
    verifierId: KernelEntityId,
    verifierName: z.string(),
    severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
    blocking: z.boolean(),
    passed: z.boolean(),
    status: z.enum(['pass', 'fail', 'warn', 'not_applicable']),
    title: z.string(),
    summary: z.string(),
    factIds: z.array(KernelEntityId),
    normIds: z.array(KernelEntityId),
    clockIds: z.array(KernelEntityId).default([]),
    citations: z.array(ProofGapCitation).default([]),
    positionId: KernelEntityId.optional(),
    evidence: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    v => !(v.status === 'pass' && !v.passed),
    'Verifier outcome contradiction: status "pass" requires passed=true.',
  )
  .refine(
    v => !(v.status === 'fail' && v.passed),
    'Verifier outcome contradiction: status "fail" requires passed=false.',
  );
export type StoredVerifierOutcome = z.infer<typeof StoredVerifierOutcome>;

/** One Actor decision on a finding or a Clock. A later decision on the same item replaces it. */
export const ProcessItemDecision = z.object({
  targetKind: z.enum(['finding', 'clock']),
  targetId: KernelEntityId,
  decision: z.enum(['approve', 'edit', 'reject']),
  outcome: JudgmentOutcome,
  judgmentId: KernelEntityId,
  actorId: KernelEntityId,
  decidedAt: z.string().min(1),
  disengagementCategory: DisengagementCategory.optional(),
  rationale: z.string().optional(),
  editedSummary: z.string().optional(),
  correctedDeadline: z.string().optional(),
});
export type ProcessItemDecision = z.infer<typeof ProcessItemDecision>;

/** The model that read the documents of a run, and the result of that read. */
export const ProcessSemanticExtraction = z.object({
  status: z.enum(['ok', 'not_run', 'error']),
  providerId: z.string().optional(),
  modelLocality: z.enum(['local', 'cloud']).optional(),
  reason: z.string().optional(),
  groundingIssueCount: z.number().int().nonnegative().default(0),
});
export type ProcessSemanticExtraction = z.infer<typeof ProcessSemanticExtraction>;

export const ProcessRunRecord = z.object({
  version: z.literal(1).default(1),
  runId: KernelEntityId,
  processId: z.string().min(1),
  lawPackId: z.string().min(1),
  lawPackVersion: z.string().min(1),
  taskClass: z.string().min(1),
  vaultId: z.string().min(1),
  matterId: KernelMatterId,
  status: ProcessRunStatus,
  currentStage: ProcessStage.nullable().default(null),
  completedStages: z.array(ProcessStage).default([]),
  actorId: KernelEntityId.optional(),
  factIds: z.array(KernelEntityId).default([]),
  sourceFileDigests: z.record(z.string(), z.string()).default({}),
  /** Non-matter knowledge files (e.g. practice/practice.md) actually sent to a model during this run. */
  sourcePaths: z.array(z.string()).optional(),
  /** Strictest effective locality observed during this run (including any stricter practice rules sent). */
  effectiveLocality: MatterLocality.optional(),
  factDigests: z.record(z.string(), z.string()).default({}),
  normDigests: z.record(z.string(), z.string()).default({}),
  ingestionIssues: z.array(IngestionIssue).default([]),
  clockIds: z.array(KernelEntityId).default([]),
  normIds: z.array(KernelEntityId).default([]),
  normIdAliases: z.record(z.string(), KernelEntityId).default({}),
  positionIds: z.array(KernelEntityId).default([]),
  remediationActIds: z.array(KernelEntityId).default([]),
  /** Deadline of each Clock when the run drafted its Acts. These are the dates that the run proposed. */
  draftedDeadlines: z.record(z.string(), z.string()).default({}),
  /** Clocks whose dates are in each drafted Act. */
  actClockIds: z.record(z.string(), z.array(KernelEntityId)).default({}),
  partnerReceiptHashes: z.array(z.string()).default([]),
  verifierOutcomes: z.array(StoredVerifierOutcome).default([]),
  verifierPolicyPassed: z.boolean().nullable().default(null),
  matrix: ProofGapMatrix.nullable().default(null),
  gate: ProcessGateState.nullable().default(null),
  judgmentIds: z.array(KernelEntityId).default([]),
  itemDecisions: z.array(ProcessItemDecision).default([]),
  requestedProviderId: z.string().min(1).optional(),
  semanticExtraction: ProcessSemanticExtraction.nullable().default(null),
  error: z.string().nullable().default(null),
  inputs: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable().default(null),
});
export type ProcessRunRecord = z.infer<typeof ProcessRunRecord>;

export const PersistedProcessRunFile = z.object({
  version: z.literal(1).default(1),
  run: ProcessRunRecord,
  events: z.array(ProcessEvent).default([]),
});
export type PersistedProcessRunFile = z.infer<typeof PersistedProcessRunFile>;

export interface ProcessRunnerOptions {
  workspace: WorkspaceStore;
  kernel: KernelStore;
  lawPacks: LawPackRegistry;
  partnerConnectors?: PartnerConnectorRegistry;
  vaultManifest?: VaultManifest | (() => VaultManifest);
  vaultSecrets?: SecretStore;
  db?: StateDb;
  provider?: ProviderDriver;
  providerRouter?: ProviderRouter;
  semanticExtractor?: SemanticExtractor;
  onEvent?: (event: ProcessEvent, run: ProcessRunRecord) => void;
  now?: () => Date;
}

export interface RunProcessInput {
  processId: string;
  matterId: string;
  /** Supply an existing runId to resume a paused or partially completed run. */
  runId?: string;
  /** Force pausing at the L2 gate even in an L3 vault. */
  forceGate?: boolean;
  /** Optional stage boundary for staged/resumable execution. */
  stopAfterStage?: ProcessStage;
  /** Model that must read the documents. The run stops before dispatch when privacy policy blocks it. */
  providerId?: string;
  /** Optional structured inputs passed to fact ingestion, verifiers, and generators. */
  inputs?: Record<string, unknown>;
}

export interface ApproveGateInput {
  runId: string;
  matterId?: string;
  decision: 'approve' | 'edit' | 'reject';
  actId?: string;
  editedContent?: string;
  disengagementCategory?: DisengagementCategory;
  rationale?: string;
  diffSummary?: string;
  /** Must be explicitly true to approve or edit when matter source evidence changed after ingestion. */
  acknowledgeDrift?: boolean;
  /**
   * Optional check of who decides. The approver is always the authenticated vault operator, so a value
   * that names a different person is refused and never recorded.
   */
  actor?: {
    id?: string;
    name: string;
    kind?: Actor['kind'];
    capacity?: string;
    jurisdiction?: string;
  };
}

export interface ApproveGateResult {
  run: ProcessRunRecord;
  events: ProcessEvent[];
  outcome: JudgmentOutcome;
  actor: Actor;
  judgments: JudgmentRecord[];
  executedActs: Act[];
  rejectedActs: Act[];
}

export interface DecideItemInput {
  runId: string;
  matterId?: string;
  targetKind: 'finding' | 'clock';
  targetId: string;
  decision: 'approve' | 'edit' | 'reject';
  /** The Actor's own assessment. Required to edit a finding. */
  editedSummary?: string;
  /** The correct date. Required to edit a Clock. */
  correctedDeadline?: string;
  disengagementCategory?: DisengagementCategory;
  rationale?: string;
  acknowledgeDrift?: boolean;
  actor?: ApproveGateInput['actor'];
}

export interface DecideItemResult {
  run: ProcessRunRecord;
  decision: ProcessItemDecision;
  judgment: JudgmentRecord;
  clock?: Clock;
}

export interface ProcessRunView {
  run: ProcessRunRecord;
  events: ProcessEvent[];
  acts: Act[];
  /** Live Kernel Clocks. The matrix is a snapshot, but a Clock can be confirmed after it. */
  clocks: Clock[];
  judgments: JudgmentRecord[];
  /** Out-of-date deadlines in pending Acts. The gate refuses to approve these Acts. */
  staleDrafts: StaleDraftDate[];
}

function safeFileSegment(raw: string, fallback = 'artifact.md'): string {
  const base = raw.split(/[/\\]/).pop()?.trim() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/~/g, '-')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 120);
}

function withEditedSuffix(relPath: string): string {
  const ext = extname(relPath);
  if (!ext) return `${relPath}-edited`;
  return `${relPath.slice(0, -ext.length)}-edited${ext}`;
}

function withRevisionSuffix(relPath: string, revision: number): string {
  const ext = extname(relPath);
  if (!ext) return `${relPath}-r${revision}`;
  return `${relPath.slice(0, -ext.length)}-r${revision}${ext}`;
}

const INGESTABLE_TEXT_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.csv']);
const INGESTABLE_DOC_EXTS = new Set(['.docx', '.pdf']);
const MAX_FACT_CHUNK_CHARS = 7000;
const MAX_CHUNKS_PER_FILE = 100;

function isIngestableWorkspaceExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return INGESTABLE_TEXT_EXTS.has(lower) || INGESTABLE_DOC_EXTS.has(lower);
}

/**
 * Deterministically scopes a LawPack or PartnerConnector norm ID to a specific matter
 * so binding the same LawPack norm in matter B never overwrites or removes matter A's norm.
 */
export function scopeNormIdForMatter(rawNormId: string, matterId: string): string {
  const safeMatter = KernelMatterId.parse(matterId);
  const safeRaw = KernelEntityId.parse(rawNormId);
  const prefix = `norm:m:${safeMatter}:`;
  if (safeRaw.startsWith(prefix)) return safeRaw;
  const body = safeRaw.startsWith('norm:') ? safeRaw.slice('norm:'.length) : safeRaw;
  const candidate = `${prefix}${body}`;
  if (candidate.length <= 160) return candidate;
  const digest = createHash('sha256').update(safeRaw, 'utf8').digest('hex').slice(0, 16);
  const maxBody = Math.max(1, 160 - prefix.length - 17);
  return `${prefix}${body.slice(0, maxBody)}:${digest}`;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseNormBoundMs(raw: string, boundary: 'start' | 'end'): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    const suffix = boundary === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
    const ms = Date.parse(`${trimmed}${suffix}`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Checks whether a bound Norm is verified and currently effective at `now`.
 * Returns `null` when valid, or an explanatory reason string blocking L3 auto-execution.
 */
function checkNormValidity(norm: Norm, now: Date): string | null {
  if (norm.verificationStatus !== 'verified_live' && norm.verificationStatus !== 'verified_cached') {
    return `verificationStatus is "${norm.verificationStatus}" (must be verified_live or verified_cached)`;
  }
  const nowMs = now.getTime();
  let fromMs: number | null = null;
  let toMs: number | null = null;
  if (norm.effectiveFrom !== undefined && norm.effectiveFrom.trim() !== '') {
    fromMs = parseNormBoundMs(norm.effectiveFrom, 'start');
    if (fromMs === null) {
      return `malformed effectiveFrom "${norm.effectiveFrom}"`;
    }
    if (nowMs < fromMs) {
      return `not yet effective (effectiveFrom ${norm.effectiveFrom})`;
    }
  }
  if (norm.effectiveTo !== undefined && norm.effectiveTo.trim() !== '') {
    toMs = parseNormBoundMs(norm.effectiveTo, 'end');
    if (toMs === null) {
      return `malformed effectiveTo "${norm.effectiveTo}"`;
    }
    if (nowMs > toMs) {
      return `expired (effectiveTo ${norm.effectiveTo})`;
    }
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    return `invalid effective window (${norm.effectiveFrom} > ${norm.effectiveTo})`;
  }
  return null;
}

function computeNormSha256(norm: Norm): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        id: norm.id,
        matterId: norm.matterId ?? null,
        title: norm.title ?? null,
        jurisdiction: norm.jurisdiction,
        hierarchy: norm.hierarchy,
        citation: norm.citation,
        summary: norm.summary ?? null,
        effectiveFrom: norm.effectiveFrom ?? null,
        effectiveTo: norm.effectiveTo ?? null,
        verificationStatus: norm.verificationStatus,
        sourceRef: {
          kind: norm.sourceRef.kind,
          uri: norm.sourceRef.uri,
          label: norm.sourceRef.label ?? null,
          excerpt: norm.sourceRef.excerpt ?? null,
        },
      }),
      'utf8',
    )
    .digest('hex');
}

function isDecisionCompatibleWithOutcome(
  decision: ApproveGateInput['decision'],
  hasEditedContent: boolean,
  existingOutcome: JudgmentOutcome,
): boolean {
  if (existingOutcome === 'rejected') return decision === 'reject';
  if (existingOutcome === 'accepted_as_is') return decision === 'approve' && !hasEditedContent;
  return decision === 'edit' || (decision === 'approve' && hasEditedContent);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function describeStaleDraftDate(s: StaleDraftDate): string {
  return s.currentDeadline
    ? `${s.draftedDeadline} is now ${s.currentDeadline}: ${s.triggerEvent}`
    : `${s.draftedDeadline} was rejected or replaced: ${s.triggerEvent}`;
}

/** Clock metadata that records an Actor's decision on a date. */
const CLOCK_CONFIRMATION_KEYS = [
  'dateConfirmed',
  'requiresDateConfirmation',
  'dateConfirmedByActorId',
  'dateConfirmedAt',
  'dateRejected',
  'dateAmbiguityResolved',
  'extractedDeadline',
  'confirmedSourceSha256',
] as const;

/** Reads the extraction result that a LawPack stored in its `fact:semantic:*` Fact. */
function summarizeSemanticExtraction(facts: readonly Fact[]): ProcessSemanticExtraction | null {
  const stored = facts.find(f => f.id.startsWith('fact:semantic:') && f.data?.['semanticExtraction'])?.data?.[
    'semanticExtraction'
  ] as (Omit<ProcessSemanticExtraction, 'groundingIssueCount'> & { groundingIssues?: unknown[] }) | undefined;
  if (!stored) return null;
  return ProcessSemanticExtraction.parse({
    status: stored.status,
    providerId: stored.providerId,
    modelLocality: stored.modelLocality,
    reason: stored.reason,
    groundingIssueCount: stored.groundingIssues?.length ?? 0,
  });
}

const MAX_FINDING_TITLE_CHARS = 240;
const MAX_FINDING_SUMMARY_CHARS = 2000;
const CONFIRM_DATE_RE = /confirm\s+this\s+date/i;

/** Clips `text`, but never loses the "confirm this date" guidance of an unconfirmed Clock. */
function clipKeepingDateGuidance(text: string, max: number): string {
  const clipped = clipText(text, max);
  if (!CONFIRM_DATE_RE.test(text) || CONFIRM_DATE_RE.test(clipped)) return clipped;
  const guidance = ' Clock dates come from document text — confirm this date before relying on it.';
  return `${clipText(text, max - guidance.length)}${guidance}`;
}

function splitTextIntoChunks(
  text: string,
  maxChars = MAX_FACT_CHUNK_CHARS,
  maxChunks = MAX_CHUNKS_PER_FILE,
): { chunks: Array<{ text: string; charStart: number; charEnd: number }>; truncated: boolean } {
  if (text.length <= maxChars) {
    return {
      chunks: [{ text, charStart: 0, charEnd: text.length }],
      truncated: false,
    };
  }
  const chunks: Array<{ text: string; charStart: number; charEnd: number }> = [];
  let start = 0;
  let truncated = false;

  while (start < text.length) {
    if (chunks.length >= maxChunks) {
      truncated = true;
      break;
    }
    const hardEnd = Math.min(text.length, start + maxChars);
    let end = hardEnd;
    if (hardEnd < text.length) {
      const minBreak = start + Math.floor(maxChars * 0.6);
      const paraIdx = text.lastIndexOf('\n\n', hardEnd);
      if (paraIdx >= minBreak) {
        end = paraIdx + 2;
      } else {
        const nlIdx = text.lastIndexOf('\n', hardEnd);
        if (nlIdx >= minBreak) {
          end = nlIdx + 1;
        } else {
          const spIdx = text.lastIndexOf(' ', hardEnd);
          if (spIdx >= minBreak) {
            end = spIdx + 1;
          }
          // Do not cut a drafting placeholder such as "[INSERT FEE]": neither part is a bracket pair.
          const openIdx = text.lastIndexOf('[', end - 1);
          const closeIdx = openIdx >= minBreak ? text.indexOf(']', openIdx) : -1;
          if (closeIdx >= end && !text.slice(openIdx, closeIdx).includes('\n')) {
            end = openIdx;
          }
        }
      }
    }
    const rawSlice = text.slice(start, end);
    const trimmed = rawSlice.trim();
    if (trimmed.length > 0) {
      chunks.push({ text: trimmed, charStart: start, charEnd: end });
    }
    start = end;
  }

  return { chunks, truncated };
}

interface CrossProcessLockPayload {
  pid: number;
  token: string;
  runId: string;
  holder: 'run' | 'approveGate';
  acquiredAt: number;
}

interface CrossProcessLockHandle {
  lockPath: string;
  token: string;
}

const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function runLockFilePath(workspaceRoot: string, runId: string): string {
  const hash = createHash('sha256').update(runId, 'utf8').digest('hex').slice(0, 24);
  return join(workspaceRoot, '.counsel', 'locks', `process-${hash}.lock`);
}

function readLockPayload(lockPath: string): CrossProcessLockPayload | null {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<CrossProcessLockPayload>;
    if (typeof parsed.pid === 'number' && typeof parsed.token === 'string') {
      return {
        pid: parsed.pid,
        token: parsed.token,
        runId: String(parsed.runId ?? ''),
        holder: parsed.holder === 'run' ? 'run' : 'approveGate',
        acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function maybeCleanStaleLock(lockPath: string): boolean {
  const owner = readLockPayload(lockPath);
  if (owner) {
    if (!isPidAlive(owner.pid)) {
      try {
        unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs > 1000) {
      unlinkSync(lockPath);
      return true;
    }
  } catch {
    /* file disappeared */
  }
  return false;
}

function tryAcquireCrossProcessLock(
  lockPath: string,
  runId: string,
  holder: 'run' | 'approveGate',
): CrossProcessLockHandle | null {
  const locksDir = join(lockPath, '..');
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    runId,
    holder,
    acquiredAt: Date.now(),
  } satisfies CrossProcessLockPayload);

  const tmpPath = `${lockPath}.${process.pid}.${token.slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    try {
      linkSync(tmpPath, lockPath);
      return { lockPath, token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') return null;
      // Fallback for filesystems that disallow hard links
      if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'ENOSYS') {
        try {
          const fd = openSync(lockPath, 'wx', 0o600);
          try {
            writeSync(fd, payload);
          } finally {
            closeSync(fd);
          }
          return { lockPath, token };
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
          throw wxErr;
        }
      }
      throw err;
    }
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
  }
}

function releaseCrossProcessLock(handle: CrossProcessLockHandle): void {
  const current = readLockPayload(handle.lockPath);
  if (current && current.token !== handle.token) return;
  try {
    unlinkSync(handle.lockPath);
  } catch {
    /* ignore */
  }
}

async function acquireCrossProcessLockAsync(
  workspaceRoot: string,
  runId: string,
  holder: 'run' | 'approveGate',
  timeoutMs = 5000,
): Promise<CrossProcessLockHandle> {
  const lockPath = runLockFilePath(workspaceRoot, runId);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const acquired = tryAcquireCrossProcessLock(lockPath, runId, holder);
    if (acquired) return acquired;
    if (maybeCleanStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      const owner = readLockPayload(lockPath);
      throw new Error(
        `Process run "${runId}" is locked by another active process (pid=${owner?.pid ?? 'unknown'}, holder=${owner?.holder ?? 'unknown'}); retry shortly.`,
      );
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

function acquireCrossProcessLockSync(
  workspaceRoot: string,
  runId: string,
  holder: 'run' | 'approveGate',
  timeoutMs = 4000,
): CrossProcessLockHandle {
  const lockPath = runLockFilePath(workspaceRoot, runId);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const acquired = tryAcquireCrossProcessLock(lockPath, runId, holder);
    if (acquired) return acquired;
    const owner = readLockPayload(lockPath);
    if (holder === 'approveGate' && owner?.holder === 'run') {
      throw new Error(`Process run "${runId}" is currently executing; retry once paused.`);
    }
    if (maybeCleanStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(
        `Process run "${runId}" is locked by another active process (pid=${owner?.pid ?? 'unknown'}, holder=${owner?.holder ?? 'unknown'}); retry shortly.`,
      );
    }
    sleepSyncMs(15);
  }
}

const RUN_LOCKS = new Map<string, Promise<void>>();
const ACTIVE_RUN_KEYS = new Set<string>();

async function withRunLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = RUN_LOCKS.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  RUN_LOCKS.set(lockKey, chained);

  await prev;
  ACTIVE_RUN_KEYS.add(lockKey);
  try {
    return await fn();
  } finally {
    ACTIVE_RUN_KEYS.delete(lockKey);
    release();
    if (RUN_LOCKS.get(lockKey) === chained) {
      RUN_LOCKS.delete(lockKey);
    }
  }
}

function assertVaultKindSupported(processDef: ProcessDefinition, vaultManifest: VaultManifest): void {
  const supportedVaultKinds = processDef.supportedVaultKinds ?? ['company', 'client', 'personal'];
  if (supportedVaultKinds.includes(vaultManifest.kind)) return;
  throw new Error(
    `Process "${processDef.id}" is not supported in "${vaultManifest.kind}" vault "${vaultManifest.id}" (supported vault kinds: ${supportedVaultKinds.join(', ')}).`,
  );
}

interface ActiveRun {
  runId: string;
  /** The canonical request, or null for a resumed run, whose inputs are in its own record. */
  request: string | null;
  view: Promise<ProcessRunView>;
  workspaceRoot: string;
  matterId: string;
  controller: AbortController;
  /** Strictest locality that this run has seen. */
  locality: MatterLocality;
}

/** Runs in progress in this OS process, by workspace, process, and matter. */
const ACTIVE_RUNS = new Map<string, ActiveRun>();

function summarizeTextDiff(original: string, edited: string): string {
  const origLines = original.replace(/\r\n/g, '\n').split('\n');
  const editLines = edited.replace(/\r\n/g, '\n').split('\n');
  let added = 0;
  let removed = 0;
  const origSet = new Set(origLines);
  const editSet = new Set(editLines);
  for (const l of editLines) if (!origSet.has(l)) added += 1;
  for (const l of origLines) if (!editSet.has(l)) removed += 1;
  return `Actor edited drafted remediation (+${added}/-${removed} lines; ${original.length} -> ${edited.length} chars).`;
}

export function processRunDir(matterId: string, runId: string): string {
  const safeMatter = KernelMatterId.parse(matterId);
  const safeRun = KernelEntityId.parse(runId);
  return `matters/${safeMatter}/processes/${safeRun}`;
}

export function processRunFilePath(matterId: string, runId: string): string {
  return `${processRunDir(matterId, runId)}/run.json`;
}

/**
 * Deterministically reconstructs high-level run progression fields from an append-only
 * `ProcessEvent[]` log to verify event-sourced state integrity.
 */
export function replayProcessEvents(events: readonly ProcessEvent[]): {
  status: ProcessRunStatus;
  completedStages: ProcessStage[];
  currentStage: ProcessStage | null;
  lastSeq: number;
} {
  let status: ProcessRunStatus = 'pending';
  const completed: ProcessStage[] = [];
  let currentStage: ProcessStage | null = null;
  let lastSeq = 0;

  for (const ev of events) {
    lastSeq = Math.max(lastSeq, ev.seq);
    switch (ev.type) {
      case 'run.created':
        status = 'running';
        break;
      case 'stage.started':
        status = 'running';
        currentStage = ev.stage ?? currentStage;
        break;
      case 'stage.completed':
        if (ev.stage && !completed.includes(ev.stage)) {
          completed.push(ev.stage);
        }
        currentStage = ev.stage ?? currentStage;
        break;
      case 'gate.paused':
        status = 'awaiting_approval';
        currentStage = 'gate_or_execute';
        break;
      case 'run.completed':
        status = 'completed';
        break;
      case 'run.rejected':
        status = 'rejected';
        break;
      case 'run.failed':
        status = 'failed';
        break;
      default:
        break;
    }
  }

  return { status, completedStages: completed, currentStage, lastSeq };
}

const PRODUCT_KERNEL_FILES = new Set([
  'actors.json',
  'facts.json',
  'norms.json',
  'positions.json',
  'clocks.json',
  'acts.json',
  'judgments.json',
  'actors.md',
  'disengagements.md',
]);

const PARTNER_AUTHORITY_FILE_RE = /^partner-[a-z0-9._-]+-[0-9a-f]{12}\.json$/;

function isStrictJsonObjectWithKeys(raw: unknown, allowedKeys: ReadonlySet<string>): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

const VALID_LEDGER_KEYS = new Set(['version', 'contracts']);
const VALID_PROVENANCE_KEYS = new Set(['version', 'receipts', 'prunedCount']);
const VALID_KERNEL_COLLECTION_KEYS = new Set(['version', 'items']);

function isValidProductLedgerFile(workspace: WorkspaceStore, relPath: string): boolean {
  try {
    if (!workspace.exists(relPath)) return false;
    const raw = JSON.parse(workspace.readText(relPath)) as unknown;
    if (!isStrictJsonObjectWithKeys(raw, VALID_LEDGER_KEYS)) return false;
    if (raw['version'] !== 1 || !Array.isArray(raw['contracts'])) return false;
    return MatterLedgerFile.safeParse(raw).success;
  } catch {
    return false;
  }
}

function isValidProductProvenanceFile(workspace: WorkspaceStore, relPath: string): boolean {
  try {
    if (!workspace.exists(relPath)) return false;
    const raw = JSON.parse(workspace.readText(relPath)) as unknown;
    if (!isStrictJsonObjectWithKeys(raw, VALID_PROVENANCE_KEYS)) return false;
    if (raw['version'] !== 1 || !Array.isArray(raw['receipts'])) return false;
    return MatterProvenanceFile.safeParse(raw).success;
  } catch {
    return false;
  }
}

function isValidProductKernelJson(workspace: WorkspaceStore, relPath: string): boolean {
  try {
    if (!workspace.exists(relPath)) return false;
    const raw = JSON.parse(workspace.readText(relPath)) as unknown;
    if (!isStrictJsonObjectWithKeys(raw, VALID_KERNEL_COLLECTION_KEYS)) return false;
    return raw['version'] === 1 && Array.isArray(raw['items']);
  } catch {
    return false;
  }
}

interface TextMarkupVerificationSanitization {
  cleanText: string;
  criticDeletions: string[];
  criticInsertions: string[];
  criticSubstitutions: Array<{ deleted: string; inserted: string }>;
  comments: string[];
  struckSegments: string[];
  rawHtmlTags: string[];
  invisibleUnicodeCount: number;
}

const BENIGN_HTML_VOID_TAGS = new Set(['br', 'hr']);
const HTML_STRIKE_TAGS = new Set(['del', 's', 'strike']);
const HTML_NONCONTENT_TAGS = new Set(['style', 'script', 'template']);
const AUTOLINK_EMAIL_RE = /^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/;
const HIDDEN_ATTR_RE =
  /(?:^|[\s;])hidden(?=$|[\s=/>])|display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?=$|[\s;"])|font-size\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?(?=$|[\s;"])|text-decoration[^;"]*line-through/i;
const UNICODE_WS_CHAR_RE = /^\s$/;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160;
}

function isWhitespaceAt(s: string, idx: number): boolean {
  const code = s.charCodeAt(idx);
  if (isWhitespaceCode(code)) return true;
  if (code < 0x80) return false;
  return UNICODE_WS_CHAR_RE.test(s[idx]!);
}

/**
 * Strictly O(N) linear-time fenced code block masking for Markdown (no backtracking regexes,
 * no quadratic rescans on unclosed or mixed-length fences).
 * Precomputes each line's closing-fence run length and suffix maximums in two linear passes
 * so any opener without a valid later closing fence is rejected in O(1).
 */
function maskMarkdownFencesLinear(raw: string): { masked: string; fences: string[] } {
  const lines = raw.split(/\r?\n/);
  const lineCount = lines.length;
  const openChar = new Uint8Array(lineCount); // 0 = none, 96 = '`', 126 = '~'
  const openRun = new Int32Array(lineCount);
  const backtickCloseRun = new Int32Array(lineCount);
  const tildeCloseRun = new Int32Array(lineCount);

  for (let idx = 0; idx < lineCount; idx++) {
    const line = lines[idx]!;
    let indent = 0;
    while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) indent++;
    if (indent > 3 || indent >= line.length) continue;
    const ch = line.charCodeAt(indent);
    if (ch !== 96 /* '`' */ && ch !== 126 /* '~' */) continue;
    let run = 0;
    while (indent + run < line.length && line.charCodeAt(indent + run) === ch) run++;
    if (run < 3) continue;

    let restOnlyWs = true;
    let restHasBacktick = false;
    for (let k = indent + run; k < line.length; k++) {
      const kc = line.charCodeAt(k);
      if (kc === 96) restHasBacktick = true;
      if (!isWhitespaceAt(line, k)) restOnlyWs = false;
    }

    if (restOnlyWs) {
      if (ch === 96) backtickCloseRun[idx] = run;
      else tildeCloseRun[idx] = run;
    }
    // Backtick info strings cannot contain backticks in CommonMark
    if (ch === 126 || !restHasBacktick) {
      openChar[idx] = ch;
      openRun[idx] = run;
    }
  }

  const maxBacktickCloseAfter = new Int32Array(lineCount);
  const maxTildeCloseAfter = new Int32Array(lineCount);
  for (let idx = lineCount - 2; idx >= 0; idx--) {
    maxBacktickCloseAfter[idx] = Math.max(backtickCloseRun[idx + 1]!, maxBacktickCloseAfter[idx + 1]!);
    maxTildeCloseAfter[idx] = Math.max(tildeCloseRun[idx + 1]!, maxTildeCloseAfter[idx + 1]!);
  }

  const fences: string[] = [];
  const out: string[] = [];
  let i = 0;
  while (i < lineCount) {
    const ch = openChar[i]!;
    const run = openRun[i]!;
    if (ch !== 0) {
      const maxAfter = ch === 96 ? maxBacktickCloseAfter[i]! : maxTildeCloseAfter[i]!;
      if (maxAfter >= run) {
        const closeRuns = ch === 96 ? backtickCloseRun : tildeCloseRun;
        let closeIdx = -1;
        for (let j = i + 1; j < lineCount; j++) {
          if (closeRuns[j]! >= run) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          const idx = fences.length;
          fences.push(lines.slice(i, closeIdx + 1).join('\n'));
          out.push(`\u0000COUNSEL_FENCE_${idx}\u0000`);
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out.push(lines[i]!);
    i++;
  }
  return { masked: out.join('\n'), fences };
}

/**
 * Strictly O(N) linear-time markup & hidden-text sanitizer for `.md` and `.txt` files.
 * Strips and records:
 * - Invisible Unicode characters (`U+00AD`, `U+200B..U+200D`, `U+2060`, `U+FEFF`, bidi overrides/isolates,
 *   and Unicode Tag characters), flagging bidi/tag chars and in-word zero-width/BOM chars,
 * - CriticMarkup deletions (`{--...--}`), comments (`{>>...<<}`), substitutions (`{~~old~>new~~}`), insertions (`{++...++}`),
 * - HTML comments (`<!-- ... -->`, including unclosed `<!--` to EOF),
 * - HTML strikethrough/deletion tags (`<del>`, `<s>`, `<strike>`), non-content tags (`<style>`, `<script>`, `<template>`),
 *   hidden-styled HTML elements, and any other raw HTML tags (allow-list: benign `<br>`, `<hr>`, and autolinks only),
 * - GFM strikethrough (`~~...~~` and single-tilde `~...~`) using CommonMark/GFM flanking rules with monotonic fail-fast cursors.
 */
export function sanitizeTextMarkupForVerification(
  raw: string,
  ext: string,
): TextMarkupVerificationSanitization {
  const criticDeletions: string[] = [];
  const criticInsertions: string[] = [];
  const criticSubstitutions: Array<{ deleted: string; inserted: string }> = [];
  const comments: string[] = [];
  const struckSegments: string[] = [];
  const rawHtmlTags: string[] = [];

  const inv = stripInvisibleFormatCharsForVerification(raw);
  const invisibleUnicodeCount = inv.suspiciousCount;

  const { masked: s, fences } =
    ext === '.md' ? maskMarkdownFencesLinear(inv.cleanText) : { masked: inv.cleanText, fences: [] as string[] };
  const lower = s.toLowerCase();
  const len = s.length;
  const out: string[] = [];
  let segStart = 0;

  const flushTo = (end: number) => {
    if (end > segStart) out.push(s.slice(segStart, end));
  };

  let nextSubstClose = -1;
  let nextSubstSep = -1;
  let noMoreDelClose = false;
  let noMoreCommentClose = false;
  let noMoreInsClose = false;
  let closingTagIndex: Map<string, number[]> | null = null;
  let closingTagCursor: Map<string, number> | null = null;
  let noDoubleTildeCloseUntil = -1;
  let noSingleTildeCloseUntil = -1;

  // Lazily indexes all `</tagName>` positions once in O(N) so arbitrary unclosed hidden-styled tags
  // never trigger quadratic rescans regardless of distinct tag name count.
  const findNextClosingHtmlTag = (tagName: string, fromIdx: number): number => {
    if (!closingTagIndex) {
      closingTagIndex = new Map<string, number[]>();
      closingTagCursor = new Map<string, number>();
      let p = lower.indexOf('</');
      while (p !== -1) {
        const startName = p + 2;
        if (startName < len && isAsciiLetter(lower.charCodeAt(startName))) {
          let endName = startName + 1;
          while (endName < len && isTagNameChar(lower.charCodeAt(endName))) endName++;
          if (endName < len && lower.charCodeAt(endName) === 62 /* '>' */) {
            const name = lower.slice(startName, endName);
            let list = closingTagIndex.get(name);
            if (!list) {
              list = [];
              closingTagIndex.set(name, list);
            }
            list.push(p);
          }
        }
        p = lower.indexOf('</', p + 2);
      }
    }
    const list = closingTagIndex.get(tagName);
    if (!list) return -1;
    let cursor = closingTagCursor!.get(tagName) ?? 0;
    while (cursor < list.length && list[cursor]! < fromIdx) cursor++;
    closingTagCursor!.set(tagName, cursor);
    return cursor < list.length ? list[cursor]! : -1;
  };

  let i = 0;
  while (i < len) {
    const ch = s.charCodeAt(i);

    // 1. CriticMarkup: {~~old~>new~~}, {--del--}, {>>comment<<}, {++ins++}
    if (ch === 123 /* '{' */ && i + 2 < len) {
      const c1 = s.charCodeAt(i + 1);
      const c2 = s.charCodeAt(i + 2);
      if (c1 === 126 && c2 === 126 && nextSubstClose < len && nextSubstSep < len) {
        if (nextSubstClose < i + 3) {
          const found = s.indexOf('~~}', i + 3);
          nextSubstClose = found === -1 ? len : found;
        }
        if (nextSubstClose < len) {
          if (nextSubstSep < i + 3) {
            const found = s.indexOf('~>', i + 3);
            nextSubstSep = found === -1 ? len : found;
          }
          if (nextSubstSep < nextSubstClose) {
            flushTo(i);
            const del = s.slice(i + 3, nextSubstSep);
            const ins = s.slice(nextSubstSep + 2, nextSubstClose);
            criticSubstitutions.push({ deleted: del.trim().slice(0, 400), inserted: ins.trim().slice(0, 400) });
            out.push(ins);
            i = nextSubstClose + 3;
            segStart = i;
            continue;
          }
        }
      } else if (c1 === 45 && c2 === 45 && !noMoreDelClose) {
        const close = s.indexOf('--}', i + 3);
        if (close === -1) {
          noMoreDelClose = true;
        } else {
          flushTo(i);
          const del = s.slice(i + 3, close).trim();
          if (del.length > 0) criticDeletions.push(del.slice(0, 400));
          i = close + 3;
          segStart = i;
          continue;
        }
      } else if (c1 === 62 && c2 === 62 && !noMoreCommentClose) {
        const close = s.indexOf('<<}', i + 3);
        if (close === -1) {
          noMoreCommentClose = true;
        } else {
          flushTo(i);
          const cmt = s.slice(i + 3, close).trim();
          if (cmt.length > 0) comments.push(cmt.slice(0, 400));
          i = close + 3;
          segStart = i;
          continue;
        }
      } else if (c1 === 43 && c2 === 43 && !noMoreInsClose) {
        const close = s.indexOf('++}', i + 3);
        if (close === -1) {
          noMoreInsClose = true;
        } else {
          flushTo(i);
          const ins = s.slice(i + 3, close);
          if (ins.trim().length > 0) criticInsertions.push(ins.trim().slice(0, 400));
          out.push(ins);
          i = close + 3;
          segStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // 2. HTML comments (<!-- ... -->, or unclosed <!-- to EOF) and HTML tags (<del>, <s>, <strike>, raw HTML allow-list)
    if (ch === 60 /* '<' */ && i + 1 < len) {
      // 2a. HTML comment: <!-- ... --> (unclosed <!-- hides all remaining text to EOF in Markdown/HTML viewers)
      if (
        i + 3 < len &&
        s.charCodeAt(i + 1) === 33 &&
        s.charCodeAt(i + 2) === 45 &&
        s.charCodeAt(i + 3) === 45
      ) {
        const close = s.indexOf('-->', i + 4);
        flushTo(i);
        if (close === -1) {
          const cmt = s.slice(i + 4).trim();
          comments.push((cmt || '(unclosed HTML comment)').slice(0, 400));
          i = len;
          segStart = len;
          break;
        }
        const cmt = s.slice(i + 4, close).trim();
        comments.push((cmt || '(empty HTML comment)').slice(0, 400));
        i = close + 3;
        segStart = i;
        continue;
      }

      // 2b. Autolink check: <https://...>, <http://...>, <mailto:...>, <user@domain.tld>
      const maxTagScan = Math.min(len, i + 512);
      let tagEnd = -1;
      for (let k = i + 1; k < maxTagScan; k++) {
        const kc = s.charCodeAt(k);
        if (kc === 62 /* '>' */) {
          tagEnd = k;
          break;
        }
        if (kc === 60 /* '<' */ || kc === 10 || kc === 13) break;
      }

      if (tagEnd !== -1) {
        const inside = s.slice(i + 1, tagEnd);
        const insideLower = inside.toLowerCase();
        if (
          !/\s/.test(inside) &&
          (insideLower.startsWith('http://') ||
            insideLower.startsWith('https://') ||
            insideLower.startsWith('mailto:') ||
            AUTOLINK_EMAIL_RE.test(inside))
        ) {
          i = tagEnd + 1;
          continue;
        }

        // Parse opening/closing tag name
        const isClosing = inside.startsWith('/');
        const nameStart = isClosing ? 1 : 0;
        if (nameStart < inside.length && isAsciiLetter(inside.charCodeAt(nameStart))) {
          let nameEnd = nameStart + 1;
          while (nameEnd < inside.length && isTagNameChar(inside.charCodeAt(nameEnd))) nameEnd++;
          const boundaryOk =
            nameEnd === inside.length ||
            isWhitespaceCode(inside.charCodeAt(nameEnd)) ||
            inside.charCodeAt(nameEnd) === 47 /* '/' */;

          if (boundaryOk) {
            const tagName = inside.slice(nameStart, nameEnd).toLowerCase();
            if (BENIGN_HTML_VOID_TAGS.has(tagName)) {
              i = tagEnd + 1;
              continue;
            }

            const attrs = inside.slice(nameEnd);
            const selfClosing = inside.trimEnd().endsWith('/');

            if (!isClosing && !selfClosing && (HTML_STRIKE_TAGS.has(tagName) || HTML_NONCONTENT_TAGS.has(tagName))) {
              const closeIdx = findNextClosingHtmlTag(tagName, tagEnd + 1);
              if (closeIdx !== -1) {
                flushTo(i);
                const inner = s.slice(tagEnd + 1, closeIdx).trim();
                if (inner.length > 0) struckSegments.push(inner.slice(0, 400));
                if (HTML_NONCONTENT_TAGS.has(tagName)) rawHtmlTags.push(tagName);
                i = closeIdx + tagName.length + 3;
                segStart = i;
                continue;
              }
            }

            // Hidden-styled raw HTML tag (e.g., <span style="display:none">...</span> or <div hidden>...</div>)
            if (!isClosing && !selfClosing && HIDDEN_ATTR_RE.test(attrs)) {
              const closeIdx = findNextClosingHtmlTag(tagName, tagEnd + 1);
              if (closeIdx !== -1) {
                flushTo(i);
                const inner = s.slice(tagEnd + 1, closeIdx).trim();
                if (inner.length > 0) struckSegments.push(inner.slice(0, 400));
                rawHtmlTags.push(tagName);
                i = closeIdx + tagName.length + 3;
                segStart = i;
                continue;
              }
            }

            // Any other raw HTML tag is recorded under the allow-list (forces L2 review)
            if (!isClosing) {
              rawHtmlTags.push(tagName);
            }
            i = tagEnd + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // 3. GFM strikethrough: ~~...~~ and single-tilde ~...~ (strict O(N) with per-paragraph fail-fast cursors)
    if (ch === 126 /* '~' */) {
      let runLen = 1;
      while (i + runLen < len && s.charCodeAt(i + runLen) === 126) runLen++;
      if (runLen >= 3) {
        i += runLen;
        continue;
      }
      const nextIdx = i + runLen;
      const leftFlanking = nextIdx < len && !isWhitespaceAt(s, nextIdx);
      const noCloseUntil = runLen === 2 ? noDoubleTildeCloseUntil : noSingleTildeCloseUntil;
      if (leftFlanking && i >= noCloseUntil) {
        let j = nextIdx;
        let matchedClose = -1;
        let paraEnd = len;
        while (j < len) {
          const jc = s.charCodeAt(j);
          if (jc === 10 /* '\n' */) {
            if (j + 1 < len && (s.charCodeAt(j + 1) === 10 || (s.charCodeAt(j + 1) === 13 && j + 2 < len && s.charCodeAt(j + 2) === 10))) {
              paraEnd = j;
              break;
            }
          } else if (jc === 126 /* '~' */) {
            let cRun = 1;
            while (j + cRun < len && s.charCodeAt(j + cRun) === 126) cRun++;
            if (cRun === runLen && j > nextIdx && !isWhitespaceAt(s, j - 1)) {
              matchedClose = j;
              break;
            }
            j += cRun;
            continue;
          }
          j++;
        }

        if (matchedClose !== -1) {
          const inner = s.slice(nextIdx, matchedClose);
          if (inner.trim().length > 0) {
            flushTo(i);
            struckSegments.push(inner.trim().slice(0, 400));
            i = matchedClose + runLen;
            segStart = i;
            continue;
          }
        } else {
          if (runLen === 2) noDoubleTildeCloseUntil = paraEnd;
          else noSingleTildeCloseUntil = paraEnd;
        }
      }
      i += runLen;
      continue;
    }

    i++;
  }

  flushTo(len);
  const assembled = out.join('');
  const cleanText =
    fences.length === 0
      ? assembled
      : assembled.replace(/\u0000COUNSEL_FENCE_(\d+)\u0000/g, (_m, idx: string) => fences[Number(idx)] ?? '');

  return {
    cleanText,
    criticDeletions,
    criticInsertions,
    criticSubstitutions,
    comments,
    struckSegments,
    rawHtmlTags: [...new Set(rawHtmlTags)],
    invisibleUnicodeCount,
  };
}

/**
 * Per-walk cached filter for product-written matter paths (`provenance.json`, `obligations.json`,
 * `kernel/*.json`, stored partner authority snapshots, and named artifacts of valid process runs).
 * Parses `provenance.json` and each `processes/<runId>/run.json` AT MOST ONCE per walk so
 * runtime stays O(1) w.r.t. the number of historical runs in a matter.
 */
class MatterProductPathFilter {
  private readonly matterPrefix: string;
  private readonly lowerPrefix: string;
  private readonly matterLower: string;
  private readonly flatMatterLower: string;
  private readonly processesPrefixLower: string;
  private receiptsLoaded = false;
  private readonly receiptPathsByRunFolder = new Map<string, Set<string>>();
  private readonly namedPathsByRunFolder = new Map<string, Set<string> | null>();
  private readonly validLedgerCache = new Map<string, boolean>();
  private readonly validProvCache = new Map<string, boolean>();
  private readonly validKernelCache = new Map<string, boolean>();

  constructor(
    private readonly workspace: WorkspaceStore,
    private readonly matterId: string,
    private readonly activeRunId?: string,
  ) {
    this.matterPrefix = `matters/${matterId}/`;
    this.lowerPrefix = this.matterPrefix.toLowerCase();
    this.matterLower = `matters/${matterId}`.toLowerCase();
    this.flatMatterLower = `matters/${matterId}.md`.toLowerCase();
    this.processesPrefixLower = `matters/${matterId}/processes/`.normalize('NFKC').toLowerCase();
  }

  private ensureReceiptsLoaded(): void {
    if (this.receiptsLoaded) return;
    this.receiptsLoaded = true;
    const provPath = `matters/${this.matterId}/provenance.json`;
    try {
      if (!this.workspace.exists(provPath)) return;
      const raw = JSON.parse(this.workspace.readText(provPath)) as unknown;
      const parsed = MatterProvenanceFile.safeParse(raw);
      if (!parsed.success) return;
      for (const r of parsed.data.receipts) {
        const norm = r.artifactPath.normalize('NFKC').toLowerCase();
        if (!norm.startsWith(this.processesPrefixLower)) continue;
        const rest = norm.slice(this.processesPrefixLower.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) continue;
        const folderKey = rest.slice(0, slash);
        let set = this.receiptPathsByRunFolder.get(folderKey);
        if (!set) {
          set = new Set<string>();
          this.receiptPathsByRunFolder.set(folderKey, set);
        }
        set.add(norm);
      }
    } catch {
      /* ignore malformed provenance */
    }
  }

  private getNamedPathsForRunFolder(processesDirSegment: string, runFolderName: string): Set<string> | null {
    const folderKey = runFolderName.normalize('NFKC').toLowerCase();
    if (this.namedPathsByRunFolder.has(folderKey)) {
      return this.namedPathsByRunFolder.get(folderKey) ?? null;
    }

    const runJsonPath = `${this.matterPrefix}${processesDirSegment}/${runFolderName}/run.json`;
    let named: Set<string> | null = null;
    try {
      if (this.workspace.exists(runJsonPath)) {
        const parsed = PersistedProcessRunFile.safeParse(JSON.parse(this.workspace.readText(runJsonPath)));
        if (parsed.success && parsed.data.run.runId === runFolderName) {
          named = new Set<string>();
          const addPath = (p: string | undefined) => {
            if (p) named!.add(p.normalize('NFKC').toLowerCase());
          };
          addPath(runJsonPath);
          if (parsed.data.run.matrix) {
            addPath(parsed.data.run.matrix.matrixArtifactPath);
            addPath(parsed.data.run.matrix.matrixMarkdownPath);
            for (const f of parsed.data.run.matrix.findings) {
              for (const a of f.remediationActs) {
                for (const ap of a.artifactPaths) addPath(ap);
              }
            }
          }
          this.ensureReceiptsLoaded();
          const folderReceipts = this.receiptPathsByRunFolder.get(folderKey);
          if (folderReceipts) {
            for (const rp of folderReceipts) named.add(rp);
          }
        }
      }
    } catch {
      named = null;
    }

    this.namedPathsByRunFolder.set(folderKey, named);
    return named;
  }

  isProductWritten(relPath: string): boolean {
    const lower = relPath.toLowerCase();
    if (lower === this.matterLower || lower === this.flatMatterLower) return false;
    if (!lower.startsWith(this.lowerPrefix)) return true;

    const sub = relPath.slice(this.matterPrefix.length);
    const parts = sub.split('/');

    // 1. Exact top-level product ledgers — ONLY skip when content strictly matches the product schema.
    if (parts.length === 1 && sub === 'provenance.json') {
      let cached = this.validProvCache.get(relPath);
      if (cached === undefined) {
        cached = isValidProductProvenanceFile(this.workspace, relPath);
        this.validProvCache.set(relPath, cached);
      }
      return cached;
    }
    if (parts.length === 1 && sub === 'obligations.json') {
      let cached = this.validLedgerCache.get(relPath);
      if (cached === undefined) {
        cached = isValidProductLedgerFile(this.workspace, relPath);
        this.validLedgerCache.set(relPath, cached);
      }
      return cached;
    }

    // 2. Exact product kernel collections (`matters/<id>/kernel/<collection>.json|md`)
    if (parts.length === 2 && parts[0]!.toLowerCase() === 'kernel' && PRODUCT_KERNEL_FILES.has(parts[1]!)) {
      if (parts[1]!.endsWith('.json')) {
        let cached = this.validKernelCache.get(relPath);
        if (cached === undefined) {
          cached = isValidProductKernelJson(this.workspace, relPath);
          this.validKernelCache.set(relPath, cached);
        }
        return cached;
      }
      return true;
    }

    // 3. Stored partner authority snapshots (`matters/<id>/authorities/partner-<slug>-<12hex>.json`)
    if (
      parts.length === 2 &&
      parts[0]!.toLowerCase() === 'authorities' &&
      PARTNER_AUTHORITY_FILE_RE.test(parts[1]!)
    ) {
      return true;
    }

    // 4. Product-written compiled process run files (`matters/<id>/processes/<runId>/<named-product-file>`)
    //    Skip ONLY `run.json` and paths explicitly named in that run's `run.json` or `provenance.json` receipts.
    if (parts.length >= 2 && parts[0]!.toLowerCase() === 'processes') {
      const processesSeg = parts[0]!;
      const runFolderName = parts[1]!;
      if (parts.length === 2) {
        return this.getNamedPathsForRunFolder(processesSeg, runFolderName) !== null;
      }

      const normalizedRel = relPath.normalize('NFKC').toLowerCase();
      const normalizedRunJson = `${this.matterPrefix}${processesSeg}/${runFolderName}/run.json`
        .normalize('NFKC')
        .toLowerCase();
      if (this.activeRunId && runFolderName === this.activeRunId && normalizedRel === normalizedRunJson) {
        return true;
      }

      const named = this.getNamedPathsForRunFolder(processesSeg, runFolderName);
      if (named === null) return false;
      return named.has(normalizedRel);
    }

    return false;
  }
}

/**
 * Headless, resumable, event-sourced Compiled ProcessRunner.
 *
 * Executes any declarative `LawPack` process through the 6 canonical stages:
 *   ingest_facts -> bind_norms -> run_verifiers -> emit_proof_gap_matrix
 *   -> draft_remediations -> gate_or_execute
 *
 * Identical execution across CLI, Daemon RPC, and Desktop UI.
 */
export class ProcessRunner {
  readonly workspace: WorkspaceStore;
  readonly kernel: KernelStore;
  readonly lawPacks: LawPackRegistry;
  readonly partnerConnectors: PartnerConnectorRegistry;
  private readonly providedManifest?: VaultManifest | (() => VaultManifest);
  private readonly vaultSecrets?: SecretStore;
  private readonly db?: StateDb;
  private readonly provider?: ProviderDriver;
  private readonly providerRouter?: ProviderRouter;
  private readonly explicitSemanticExtractor?: SemanticExtractor;
  private readonly onEvent?: (event: ProcessEvent, run: ProcessRunRecord) => void;
  private readonly clockNow: () => Date;

  constructor(opts: ProcessRunnerOptions) {
    this.workspace = opts.workspace;
    this.kernel = opts.kernel;
    this.lawPacks = opts.lawPacks;
    this.partnerConnectors = opts.partnerConnectors ?? new PartnerConnectorRegistry();
    this.providedManifest = opts.vaultManifest;
    this.vaultSecrets = opts.vaultSecrets;
    this.db = opts.db;
    this.provider = opts.provider;
    this.providerRouter = opts.providerRouter;
    this.explicitSemanticExtractor = opts.semanticExtractor;
    this.onEvent = opts.onEvent;
    this.clockNow = opts.now ?? (() => new Date());
  }

  private resolveVaultManifest(): VaultManifest {
    if (typeof this.providedManifest === 'function') return this.providedManifest();
    if (this.providedManifest) return this.providedManifest;
    return loadVaultManifest(this.workspace.root).manifest;
  }

  private nowIso(): string {
    return this.clockNow().toISOString();
  }

  private persistRunFile(run: ProcessRunRecord, events: ProcessEvent[]): void {
    const filePath = processRunFilePath(run.matterId, run.runId);
    const payload = PersistedProcessRunFile.parse({
      version: 1,
      run,
      events,
    });
    this.workspace.writeText(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private appendEvent(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    type: ProcessEvent['type'],
    stage: ProcessStage | undefined,
    payload: Record<string, unknown> = {},
  ): ProcessEvent {
    const now = this.nowIso();
    const ev = ProcessEvent.parse({
      seq: events.length + 1,
      runId: run.runId,
      type,
      ...(stage ? { stage } : {}),
      timestamp: now,
      payload,
    });
    events.push(ev);
    run.updatedAt = now;
    this.persistRunFile(run, events);
    try {
      this.onEvent?.(ev, run);
    } catch {
      /* Observer listener errors must never corrupt or fail a persisted process run. */
    }
    return ev;
  }

  private resolveMatterId(matterId: string): string {
    const parsed = KernelMatterId.parse(matterId);
    const canonical = this.workspace.resolveCanonicalMatterId(parsed);
    return KernelMatterId.parse(canonical);
  }

  /** Loads a persisted event-sourced process run by `runId` (and optional `matterId`). */
  loadRun(runId: string, matterId?: string): PersistedProcessRunFile | null {
    const safeRunId = KernelEntityId.parse(runId);
    if (matterId) {
      const canonicalMatterId = this.resolveMatterId(matterId);
      const p = processRunFilePath(canonicalMatterId, safeRunId);
      if (!this.workspace.exists(p)) return null;
      return PersistedProcessRunFile.parse(JSON.parse(this.workspace.readText(p)));
    }
    if (!this.workspace.exists('matters')) return null;
    for (const entry of this.workspace.list('matters')) {
      if (entry.kind !== 'dir') continue;
      const candidateMatter = entry.path.slice('matters/'.length);
      const p = `matters/${candidateMatter}/processes/${safeRunId}/run.json`;
      if (this.workspace.exists(p)) {
        return PersistedProcessRunFile.parse(JSON.parse(this.workspace.readText(p)));
      }
    }
    return null;
  }

  /** Returns full status view (run record, event log, linked kernel Acts, and JudgmentRecords). */
  getRunStatus(runId: string, matterId?: string): ProcessRunView | null {
    const loaded = this.loadRun(runId, matterId);
    if (!loaded) return null;
    const acts: Act[] = [];
    for (const actId of loaded.run.remediationActIds) {
      const act = this.kernel.getAct(actId);
      if (act) acts.push(act);
    }
    const clocks = loaded.run.clockIds
      .map(id => this.kernel.getClock(id))
      .filter((c): c is Clock => c !== null);
    const judgments: JudgmentRecord[] = [];
    for (const jId of loaded.run.judgmentIds) {
      const j = this.kernel.getJudgment(jId);
      if (j) judgments.push(j);
    }
    return {
      run: loaded.run,
      events: loaded.events,
      acts,
      clocks,
      judgments,
      staleDrafts: this.findStaleDraftDates(loaded.run, acts),
    };
  }

  /** Lists persisted process runs, optionally filtered by matterId, processId, or status. */
  listRuns(filter: { matterId?: string; processId?: string; status?: ProcessRunStatus } = {}): ProcessRunRecord[] {
    if (!this.workspace.exists('matters')) return [];
    const mattersToScan: string[] = [];
    if (filter.matterId) {
      mattersToScan.push(this.resolveMatterId(filter.matterId));
    } else {
      for (const entry of this.workspace.list('matters')) {
        if (entry.kind === 'dir') {
          mattersToScan.push(entry.path.slice('matters/'.length));
        }
      }
    }

    const runs: ProcessRunRecord[] = [];
    for (const mId of mattersToScan) {
      const procDir = `matters/${mId}/processes`;
      if (!this.workspace.exists(procDir)) continue;
      for (const runEntry of this.workspace.list(procDir)) {
        if (runEntry.kind !== 'dir') continue;
        const runJson = `${runEntry.path}/run.json`;
        if (!this.workspace.exists(runJson)) continue;
        try {
          const parsed = PersistedProcessRunFile.parse(JSON.parse(this.workspace.readText(runJson)));
          if (filter.processId && parsed.run.processId !== filter.processId) continue;
          if (filter.status && parsed.run.status !== filter.status) continue;
          runs.push(parsed.run);
        } catch {
          /* skip malformed run file without crashing listings */
        }
      }
    }
    return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));
  }

  private resolveMatterPolicy(matterId: string, vaultManifest: VaultManifest): MatterKernelPolicy {
    return this.kernel.matterPolicy(matterId, {
      db: this.db,
      workspaceLocality: vaultManifest.defaultLocality,
    });
  }

  /** Shows which model a run on this matter will use. It does not send data to a model. */
  preflight(input: { matterId: string; providerId?: string }): ProcessPreflight {
    const matterId = this.resolveMatterId(input.matterId);
    const vaultManifest = this.resolveVaultManifest();
    const policy = this.resolveMatterPolicy(matterId, vaultManifest);
    const effectiveLocality = stricterLocality(policy.locality, vaultManifest.defaultLocality);
    try {
      this.authorizeMatter(matterId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { matterId, effectiveLocality, code: 'matter_not_permitted', reason, providers: [] };
    }
    return computeProcessPreflight({
      matterId,
      effectiveLocality,
      requestedProviderId: input.providerId,
      router: this.providerRouter,
      provider: this.provider,
      explicitExtractor: this.explicitSemanticExtractor,
    });
  }

  private resolveAllowedProvider(
    effectiveLocality: MatterLocality,
    requestedId?: string,
  ): ProviderDriver | undefined {
    if (this.provider) {
      const caps = (this.provider as Partial<ProviderDriver>).capabilities;
      if (!caps || (caps.locality !== 'local' && caps.locality !== 'cloud')) {
        return undefined;
      }
      return isProviderAllowedByLocality(this.provider, effectiveLocality)
        ? this.provider
        : undefined;
    }
    if (this.providerRouter && this.providerRouter.list().length > 0) {
      try {
        return this.providerRouter.route({ requestedId, locality: effectiveLocality }).driver;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private resolveSemanticExtractor(
    matterId: string,
    guard: Pick<ActiveRun, 'controller' | 'locality'>,
    requestedProviderId?: string,
  ): SemanticExtractor | undefined {
    const extractor =
      this.explicitSemanticExtractor ??
      (this.providerRouter
        ? new ProviderSemanticExtractor({ router: this.providerRouter, requestedProviderId })
        : this.provider
          ? new ProviderSemanticExtractor({ provider: this.provider })
          : undefined);
    if (!extractor) return undefined;
    return new PolicyGuardedExtractor(extractor, guard.controller.signal, () => {
      guard.locality = stricterLocality(guard.locality, this.authorizeMatter(matterId).effectiveLocality);
      return guard.locality;
    });
  }

  /**
   * Writes an artifact without ever mutating an existing file that holds different content
   * (preserving all prior ProvenanceReceipts) and without failing with EEXIST on binary retries.
   */
  private writeImmutableArtifact(
    baseRelPath: string,
    content: string | Uint8Array,
  ): { artifactPath: string; bytes: Uint8Array; reused: boolean } {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const targetHash = sha256Bytes(bytes);

    for (let rev = 1; rev < 1000; rev++) {
      const candidate = rev === 1 ? baseRelPath : withRevisionSuffix(baseRelPath, rev);
      if (!this.workspace.exists(candidate)) {
        if (typeof content === 'string') {
          this.workspace.writeText(candidate, content);
        } else {
          this.workspace.writeBytesExclusive(candidate, bytes);
        }
        return { artifactPath: candidate, bytes, reused: false };
      }
      if (this.workspace.version(candidate) === targetHash) {
        return { artifactPath: candidate, bytes, reused: true };
      }
    }
    throw new Error(`Could not allocate an immutable revision path for "${baseRelPath}".`);
  }

  private syncKernelSafely(): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        this.kernel.syncFromWorkspace();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/SQLITE_BUSY|database is locked/i.test(msg) && attempt < 4) {
          sleepSyncMs(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  }

  private findJudgmentByProposalId(proposalId: string, matterId: string): JudgmentRecord | null {
    return this.kernel.listJudgments({ matterId }).find(j => j.proposalId === proposalId) ?? null;
  }

  private listMatterSourceEntries(
    matterId: string,
    onSkipped: (badPath: string, reason: string) => void,
  ): WorkspaceEntry[] {
    const files: WorkspaceEntry[] = [];
    const seen = new Set<string>();
    const matterDir = `matters/${matterId}`;
    if (this.workspace.exists(matterDir)) {
      for (const f of this.workspace.walkFiles(matterDir, onSkipped)) {
        seen.add(f.path.normalize('NFKC').toLowerCase());
        files.push(f);
      }
    }
    // Also include any flat sibling matter file (`matters/<id>.md`) beside `matters/<id>/`.
    if (this.workspace.exists('matters')) {
      const targetFlatLower = `matters/${matterId}.md`.normalize('NFKC').toLowerCase();
      const topEntries = this.workspace.list('matters', (badPath, reason) => {
        if (badPath.normalize('NFKC').toLowerCase() === targetFlatLower) {
          onSkipped(badPath, reason);
        }
      });
      for (const entry of topEntries) {
        if (entry.kind !== 'file') continue;
        const norm = entry.path.normalize('NFKC').toLowerCase();
        if (norm === targetFlatLower && !seen.has(norm)) {
          seen.add(norm);
          files.push(entry);
        }
      }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  private detectEvidenceDrift(run: ProcessRunRecord): string[] {
    const drifted: string[] = [];
    const expectedFiles = run.sourceFileDigests ?? {};
    const recordedIssuePaths = new Set((run.ingestionIssues ?? []).map(i => i.path));
    const currentFiles = new Map<string, string>();
    const productFilter = new MatterProductPathFilter(this.workspace, run.matterId, run.runId);
    const walked = this.listMatterSourceEntries(run.matterId, (badPath) => {
      if (productFilter.isProductWritten(badPath)) return;
      if (!recordedIssuePaths.has(badPath)) {
        drifted.push(`entry_skipped:${badPath}`);
      }
    });
    for (const f of walked) {
      if (productFilter.isProductWritten(f.path)) continue;
      try {
        const hash = this.workspace.version(f.path);
        if (hash) currentFiles.set(f.path, hash);
        else drifted.push(`file_unreadable:${f.path}`);
      } catch {
        drifted.push(`file_unreadable:${f.path}`);
      }
    }

    for (const [path, expectedHash] of Object.entries(expectedFiles)) {
      if (!SHA256_HEX_RE.test(expectedHash)) {
        drifted.push(`file:${path}`);
        continue;
      }
      let actualHash: string | null = null;
      try {
        actualHash = this.workspace.exists(path) ? this.workspace.version(path) : null;
      } catch {
        actualHash = null;
      }
      if (!actualHash || actualHash !== expectedHash) {
        drifted.push(`file:${path}`);
      }
    }
    for (const path of currentFiles.keys()) {
      if (!(path in expectedFiles)) {
        drifted.push(`file_added:${path}`);
      }
    }

    const expectedFacts = run.factDigests ?? {};
    for (const [factId, expectedSha] of Object.entries(expectedFacts)) {
      const currentFact = this.kernel.getFact(factId);
      if (!currentFact || currentFact.epistemicStatus === 'superseded' || currentFact.sha256 !== expectedSha) {
        drifted.push(`fact:${factId}`);
      }
    }

    const expectedNorms = run.normDigests ?? {};
    for (const [normId, expectedSha] of Object.entries(expectedNorms)) {
      const currentNorm = this.kernel.getNorm(normId);
      if (!currentNorm || computeNormSha256(currentNorm) !== expectedSha) {
        drifted.push(`norm:${normId}`);
      }
    }

    return [...new Set(drifted)].sort();
  }

  private verifyDraftArtifactIntegrity(run: ProcessRunRecord, targetActs: readonly Act[]): string[] {
    const tampered: string[] = [];
    const targetPaths = new Set<string>();
    const addTargetPath = (p: string | undefined) => {
      if (!p) return;
      try {
        targetPaths.add(this.workspace.resolveSafe(p).normalized);
      } catch {
        targetPaths.add(p);
      }
    };
    if (run.matrix) {
      addTargetPath(run.matrix.matrixMarkdownPath);
      addTargetPath(run.matrix.matrixArtifactPath);
    }
    let needsFullScan = false;
    for (const act of targetActs) {
      if (act.receiptHash && act.artifactPaths.length === 0) {
        needsFullScan = true;
      }
      for (const artPath of act.artifactPaths) {
        addTargetPath(artPath);
      }
    }

    const byReceiptHash = new Map<string, ReturnType<typeof verifyMatterProvenance>['receipts'][number]>();
    const latestByPath = new Map<string, ReturnType<typeof verifyMatterProvenance>['receipts'][number]>();

    const collectFromResult = (prov: ReturnType<typeof verifyMatterProvenance>): boolean => {
      if (prov.parseError) {
        tampered.push(`provenance_corrupt:${prov.parseError}`);
        return false;
      }
      for (const r of prov.receipts) {
        if (!byReceiptHash.has(r.receipt.receiptHash)) {
          byReceiptHash.set(r.receipt.receiptHash, r);
        }
        const norm = r.receipt.artifactPath.normalize('NFKC').toLowerCase();
        if (!latestByPath.has(norm)) {
          latestByPath.set(norm, r);
        }
      }
      return true;
    };

    if (needsFullScan || targetPaths.size === 0) {
      if (!collectFromResult(verifyMatterProvenance(this.workspace, run.matterId))) {
        return tampered;
      }
    } else {
      for (const tp of targetPaths) {
        if (!collectFromResult(verifyMatterProvenance(this.workspace, run.matterId, tp))) {
          return tampered;
        }
      }
    }

    const checkReceiptHash = (label: string, receiptHash: string | undefined, artifactPath?: string): void => {
      if (!receiptHash) return;
      const verified = byReceiptHash.get(receiptHash);
      if (!verified) {
        tampered.push(`receipt_missing:${label}:${artifactPath ?? receiptHash.slice(0, 12)}`);
      } else if (verified.receiptTampered) {
        tampered.push(`receipt_tampered:${label}:${verified.receipt.artifactPath}`);
      } else if (verified.artifactIntegrity !== 'verified') {
        tampered.push(`artifact_${verified.artifactIntegrity}:${label}:${verified.receipt.artifactPath}`);
      }
    };

    if (run.matrix) {
      checkReceiptHash('matrix_md', run.matrix.matrixReceiptHash, run.matrix.matrixMarkdownPath);
      const normMatrixJson = run.matrix.matrixArtifactPath.normalize('NFKC').toLowerCase();
      const jsonRec = latestByPath.get(normMatrixJson);
      if (jsonRec && (jsonRec.receiptTampered || jsonRec.artifactIntegrity !== 'verified')) {
        tampered.push(
          `artifact_${jsonRec.receiptTampered ? 'receipt_tampered' : jsonRec.artifactIntegrity}:matrix_json:${run.matrix.matrixArtifactPath}`,
        );
      }
    }

    for (const act of targetActs) {
      checkReceiptHash(act.id, act.receiptHash, act.artifactPaths[0]);
      for (const artPath of act.artifactPaths) {
        if (!this.workspace.exists(artPath)) {
          tampered.push(`artifact_missing:${act.id}:${artPath}`);
          continue;
        }
        const normPath = this.workspace.resolveSafe(artPath).normalized.normalize('NFKC').toLowerCase();
        const latest = latestByPath.get(normPath);
        if (!latest) {
          tampered.push(`receipt_missing:${act.id}:${artPath}`);
        } else if (latest.receiptTampered) {
          tampered.push(`receipt_tampered:${act.id}:${artPath}`);
        } else if (latest.artifactIntegrity !== 'verified') {
          tampered.push(`artifact_${latest.artifactIntegrity}:${act.id}:${artPath}`);
        }
      }
    }

    return [...new Set(tampered)].sort();
  }

  /**
   * Unified evidence-completeness check shared by both the L3 auto-execution gate
   * and L2 `approveGate`: verifies all sources were fully ingested, source digests
   * still match, verifiers bound required Facts & Norms, and drafted artifacts match
   * their hash-chained ProvenanceReceipts.
   */
  assessEvidenceCompleteness(run: ProcessRunRecord, targetActs: readonly Act[]): EvidenceCompletenessReport {
    const ingestionIssues = [...(run.ingestionIssues ?? [])];
    const driftedEvidence = this.detectEvidenceDrift(run);
    const tamperedDrafts = this.verifyDraftArtifactIntegrity(run, targetActs);
    const now = this.clockNow();
    const invalidNorms: string[] = [];
    for (const normId of run.normIds) {
      const norm = this.kernel.getNorm(normId);
      if (!norm) {
        invalidNorms.push(`${normId}:missing`);
        continue;
      }
      const reason = checkNormValidity(norm, now);
      if (reason) {
        invalidNorms.push(`${norm.citation}(${norm.id}):${reason}`);
      }
    }
    const staleDraftDates = this.findStaleDraftDates(run, targetActs);
    const verifierPolicyPassed = run.verifierPolicyPassed === true && invalidNorms.length === 0;
    const complete =
      ingestionIssues.length === 0 &&
      driftedEvidence.length === 0 &&
      tamperedDrafts.length === 0 &&
      staleDraftDates.length === 0 &&
      invalidNorms.length === 0 &&
      verifierPolicyPassed;
    return {
      complete,
      ingestionIssues,
      driftedEvidence,
      tamperedDrafts,
      staleDraftDates,
      invalidNorms,
      verifierPolicyPassed,
    };
  }

  /** The date that this run proposed for a Clock. An Actor can change the Clock after that. */
  private proposedDeadline(run: ProcessRunRecord, clock: Clock): string {
    const extracted = clock.metadata?.['extractedDeadline'];
    return run.draftedDeadlines[clock.id] ?? (typeof extracted === 'string' ? extracted : clock.computedDeadline);
  }

  /** Finds the deadlines in pending drafts that an Actor or a later run changed after the draft. */
  private findStaleDraftDates(run: ProcessRunRecord, acts: readonly Act[]): StaleDraftDate[] {
    const stale: StaleDraftDate[] = [];
    for (const act of acts) {
      if (act.status !== 'pending_approval') continue;
      for (const clockId of run.actClockIds[act.id] ?? run.clockIds) {
        const clock = this.kernel.getClock(clockId);
        if (!clock) continue;
        const draftedDeadline = this.proposedDeadline(run, clock);
        // A later run opens a rejected Clock again, but this run keeps its own decision.
        const decided = run.itemDecisions.find(d => d.targetKind === 'clock' && d.targetId === clockId);
        const removed = clock.status === 'superseded' || decided?.decision === 'reject';
        const currentDeadline = removed
          ? null
          : clock.computedDeadline !== draftedDeadline
            ? clock.computedDeadline
            : (decided?.correctedDeadline ?? draftedDeadline);
        if (currentDeadline === draftedDeadline) continue;
        stale.push({ actId: act.id, clockId, triggerEvent: clock.triggerEvent, draftedDeadline, currentDeadline });
      }
    }
    return stale;
  }

  private async defaultIngestWorkspaceFacts(
    matterId: string,
    matterPolicy: MatterKernelPolicy,
    activeRunId: string,
  ): Promise<{
    facts: UpsertFactInput[];
    sourceFileDigests: Record<string, string>;
    issues: IngestionIssue[];
    ingestedFilePrefixes: string[];
  }> {
    const facts: UpsertFactInput[] = [];
    const sourceFileDigests: Record<string, string> = {};
    const issues: IngestionIssue[] = [];
    const ingestedFilePrefixes: string[] = [];
    const productFilter = new MatterProductPathFilter(this.workspace, matterId, activeRunId);
    const files = this.listMatterSourceEntries(matterId, (badPath, reason) => {
      if (productFilter.isProductWritten(badPath)) return;
      const badExt = extname(badPath).toLowerCase();
      const kind = /EACCES|EPERM|permission denied/i.test(reason) ? 'unreadable_file' : 'skipped_entry';
      issues.push(
        IngestionIssue.parse({
          path: badPath,
          kind,
          message: `Skipped workspace entry during ingestion: ${reason}`,
          ...(badExt ? { extension: badExt } : {}),
        }),
      );
    });
    if (files.length === 0 && issues.length === 0) {
      return { facts, sourceFileDigests, issues, ingestedFilePrefixes };
    }
    const now = this.nowIso();
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

    for (const f of files) {
      if (productFilter.isProductWritten(f.path)) continue;

      const ext = extname(f.path).toLowerCase();
      let rawBytes: Uint8Array;
      try {
        rawBytes = this.workspace.readBytes(f.path);
      } catch (err) {
        issues.push(
          IngestionIssue.parse({
            path: f.path,
            kind: 'unreadable_file',
            message: `Failed to read source file: ${err instanceof Error ? err.message : String(err)}`,
            ...(ext ? { extension: ext } : {}),
          }),
        );
        continue;
      }

      // Hash the exact bytes being ingested (eliminates TOCTOU drift during async hooks).
      const rawByteLength = rawBytes.byteLength;
      const rawFileSha256 = sha256Bytes(rawBytes);
      sourceFileDigests[f.path] = rawFileSha256;

      let text = '';
      let extraFactData: Record<string, unknown> = {};
      if (INGESTABLE_TEXT_EXTS.has(ext)) {
        try {
          text = utf8Decoder.decode(rawBytes).trim();
        } catch (err) {
          issues.push(
            IngestionIssue.parse({
              path: f.path,
              kind: 'unreadable_file',
              message: `File could not be decoded as UTF-8 text: ${err instanceof Error ? err.message : String(err)}`,
              extension: ext,
              byteLength: rawByteLength,
            }),
          );
          continue;
        }
        if ((ext === '.md' || ext === '.txt') && text) {
          const sanitized = sanitizeTextMarkupForVerification(text, ext);
          const hasCriticChanges =
            sanitized.criticDeletions.length > 0 ||
            sanitized.criticInsertions.length > 0 ||
            sanitized.criticSubstitutions.length > 0;
          if (hasCriticChanges) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'unresolved_changes',
                message: `Text/Markdown file contains unresolved CriticMarkup tracked changes (${sanitized.criticDeletions.length} deletion(s), ${sanitized.criticInsertions.length} insertion(s), ${sanitized.criticSubstitutions.length} substitution(s)); deleted text was removed from the clean verification view and requires Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }
          if (sanitized.struckSegments.length > 0 || sanitized.invisibleUnicodeCount > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'struck_or_hidden_text',
                message: `Text/Markdown file contains ${sanitized.struckSegments.length} struck/hidden text segment(s) (~~...~~, ~...~, <del>/<s>/<strike>, or hidden HTML) and ${sanitized.invisibleUnicodeCount} invisible Unicode control/tag character(s); struck/hidden text was excluded from the clean verification view and requires Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }
          if (sanitized.comments.length > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'unresolved_comments',
                message: `Text/Markdown file contains ${sanitized.comments.length} comment(s) (CriticMarkup or HTML <!-- -->); comments were excluded from contract body text and require Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }
          if (sanitized.rawHtmlTags.length > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'partial_extraction',
                message: `Text/Markdown file contains raw HTML markup (${sanitized.rawHtmlTags.slice(0, 10).map(t => `<${t}>`).join(', ')}) outside the plain-text verification allow-list; requires Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }
          if (
            hasCriticChanges ||
            sanitized.struckSegments.length > 0 ||
            sanitized.comments.length > 0 ||
            sanitized.rawHtmlTags.length > 0 ||
            sanitized.invisibleUnicodeCount > 0
          ) {
            extraFactData = {
              markdownView: 'clean_no_struck_or_deleted',
              ...(sanitized.criticDeletions.length > 0 ? { markdownCriticDeletions: sanitized.criticDeletions.slice(0, 50) } : {}),
              ...(sanitized.criticInsertions.length > 0 ? { markdownCriticInsertions: sanitized.criticInsertions.slice(0, 50) } : {}),
              ...(sanitized.criticSubstitutions.length > 0 ? { markdownCriticSubstitutions: sanitized.criticSubstitutions.slice(0, 50) } : {}),
              ...(sanitized.struckSegments.length > 0 ? { markdownStruckSegments: sanitized.struckSegments.slice(0, 50) } : {}),
              ...(sanitized.comments.length > 0 ? { markdownCriticComments: sanitized.comments.slice(0, 50) } : {}),
              ...(sanitized.rawHtmlTags.length > 0 ? { rawHtmlTags: sanitized.rawHtmlTags.slice(0, 50) } : {}),
              ...(sanitized.invisibleUnicodeCount > 0 ? { invisibleUnicodeCount: sanitized.invisibleUnicodeCount } : {}),
            };
          }
          // Always use sanitized.cleanText so stripped soft hyphens (U+00AD) and leading BOMs (U+FEFF)
          // are removed from verification text even when no L2 issue is raised.
          text = sanitized.cleanText.trim();
        } else if (text) {
          const inv = stripInvisibleFormatCharsForVerification(text);
          text = inv.cleanText.trim();
          if (inv.suspiciousCount > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'struck_or_hidden_text',
                message: `Text file contains ${inv.suspiciousCount} suspicious invisible Unicode character(s) (in-word zero-width/BOM or bidi/tag control); characters were stripped from the clean verification view and require Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
            extraFactData = {
              invisibleUnicodeCount: inv.suspiciousCount,
            };
          }
        }
        if (!text) {
          issues.push(
            IngestionIssue.parse({
              path: f.path,
              kind: 'empty_file',
              message: 'Source text file is empty and yielded zero extractable facts.',
              extension: ext,
              byteLength: rawByteLength,
            }),
          );
          continue;
        }
      } else if (ext === '.docx') {
        try {
          const verified = await extractDocxForVerification(rawBytes.slice(), f.path);
          const extracted = verified.document;
          const inv = stripInvisibleFormatCharsForVerification(verified.cleanText ?? '');
          text = inv.cleanText.trim();

          if (verified.hasUnresolvedChanges) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'unresolved_changes',
                message: `Word document contains ${verified.unresolvedChangeElementCount} unresolved tracked change element(s) (${verified.redlines.summary.changed_paragraphs} changed paragraph(s), ${verified.redlines.summary.inserted_fragments} insertion(s), ${verified.redlines.summary.deleted_fragments} deletion(s), ${verified.cellChanges.length} tracked cell change(s), ${verified.redlines.summary.non_body_insertions + verified.redlines.summary.non_body_deletions} non-body change(s)); manual Actor review required at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          if (verified.struckRunCount > 0 || verified.hiddenRunCount > 0 || inv.suspiciousCount > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'struck_or_hidden_text',
                message: `Word document contains ${verified.struckRunCount} manually struck run(s) (w:strike/w:dstrike), ${verified.hiddenRunCount} hidden run(s) (w:vanish/w:webHidden/w:specVanish/white/micro text), and ${inv.suspiciousCount} suspicious invisible Unicode character(s); struck/hidden text was excluded from the clean verification view and requires Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          if (verified.commentCount > 0) {
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'unresolved_comments',
                message: `Word document contains ${verified.commentCount} review comment(s); comments are excluded from contract body text and require Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          if (extracted.textStatus === 'unavailable' || !text) {
            const detail =
              extracted.extraction.notes.join(' ').trim() ||
              'Word document yielded zero readable body text in accept-all view.';
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'empty_file',
                message: detail.slice(0, 600),
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
            continue;
          }
          if (extracted.textStatus === 'partial') {
            const detail =
              extracted.extraction.notes.join(' ').trim() ||
              'Word document extraction was partial; some sections or containers could not be read.';
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'partial_extraction',
                message: detail.slice(0, 600),
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          extraFactData = {
            docxView: 'accept_clean_no_comments_no_struck_or_hidden',
            hasUnresolvedChanges: verified.hasUnresolvedChanges,
            unresolvedChangeElementCount: verified.unresolvedChangeElementCount,
            commentCount: verified.commentCount,
            struckRunCount: verified.struckRunCount,
            hiddenRunCount: verified.hiddenRunCount,
            ...(inv.suspiciousCount > 0 ? { invisibleUnicodeCount: inv.suspiciousCount } : {}),
            ...(verified.redlines.changes.length > 0
              ? {
                  docxTrackedChanges: verified.redlines.changes.slice(0, 50).map(c => ({
                    location: c.location,
                    paragraphIndex: c.paragraph_index,
                    kind: c.kind,
                    inserted: c.inserted,
                    deleted: c.deleted,
                    authors: c.authors,
                  })),
                }
              : {}),
            ...(verified.cellChanges.length > 0
              ? {
                  docxCellChanges: verified.cellChanges.slice(0, 50),
                }
              : {}),
            ...(verified.struckRuns.length > 0
              ? {
                  docxStruckRuns: verified.struckRuns.slice(0, 50),
                }
              : {}),
            ...(verified.hiddenRuns.length > 0
              ? {
                  docxHiddenRuns: verified.hiddenRuns.slice(0, 50),
                }
              : {}),
            ...(verified.redlines.comments.length > 0
              ? {
                  docxComments: verified.redlines.comments.slice(0, 50),
                }
              : {}),
          };
        } catch (err) {
          issues.push(
            IngestionIssue.parse({
              path: f.path,
              kind: 'unreadable_file',
              message: `Document extraction failed: ${err instanceof Error ? err.message : String(err)}`,
              extension: ext,
              byteLength: rawByteLength,
            }),
          );
          continue;
        }
      } else if (ext === '.pdf') {
        try {
          const verified = await extractPdfForVerification(rawBytes.slice());
          const extracted = verified.document;
          const inv = stripInvisibleFormatCharsForVerification(verified.cleanText ?? '');
          text = inv.cleanText.trim();

          if (verified.struckOrRedactedItems.length > 0 || inv.suspiciousCount > 0) {
            const kinds = [
              ...new Set([
                ...verified.struckOrRedactedItems.map(item => item.subtype),
                ...(inv.suspiciousCount > 0 ? ['InvisibleUnicode'] : []),
              ]),
            ].join(', ');
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'struck_or_hidden_text',
                message: `PDF contains ${verified.struckOrRedactedItems.length} struck/redacted/hidden segment(s) and ${inv.suspiciousCount} suspicious invisible Unicode character(s) (${kinds}); affected text was excluded or normalized in the clean verification view and requires Actor review at L2 gate.`,
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          if (extracted.textStatus === 'partial') {
            const specificNotes = extracted.extraction.notes.slice(1).join(' ').trim();
            const detail =
              specificNotes ||
              extracted.extraction.notes.join(' ').trim() ||
              'Document extraction was partial; some pages, annotations, signatures, or form fields could not be read.';
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'partial_extraction',
                message: detail.slice(0, 600),
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
          }

          if (extracted.textStatus === 'unavailable' || !text) {
            const detail =
              extracted.extraction.notes.join(' ').trim() ||
              'Document yielded zero extractable text (possibly scanned without OCR or completely struck/redacted).';
            issues.push(
              IngestionIssue.parse({
                path: f.path,
                kind: 'empty_file',
                message: detail.slice(0, 600),
                extension: ext,
                byteLength: rawByteLength,
              }),
            );
            continue;
          }

          if (
            verified.struckOrRedactedItems.length > 0 ||
            verified.annotationSubtypes.length > 0 ||
            inv.suspiciousCount > 0
          ) {
            extraFactData = {
              pdfView: 'clean_no_strikeout_or_redact',
              ...(verified.annotationSubtypes.length > 0 ? { pdfAnnotationSubtypes: verified.annotationSubtypes } : {}),
              ...(verified.hasSignatureFields ? { pdfHasSignatureFields: true } : {}),
              ...(inv.suspiciousCount > 0 ? { invisibleUnicodeCount: inv.suspiciousCount } : {}),
              ...(verified.struckOrRedactedItems.length > 0
                ? { pdfStruckOrRedactedItems: verified.struckOrRedactedItems.slice(0, 50) }
                : {}),
            };
          }
        } catch (err) {
          issues.push(
            IngestionIssue.parse({
              path: f.path,
              kind: 'unreadable_file',
              message: `Document extraction failed: ${err instanceof Error ? err.message : String(err)}`,
              extension: ext,
              byteLength: rawByteLength,
            }),
          );
          continue;
        }
      } else {
        issues.push(
          IngestionIssue.parse({
            path: f.path,
            kind: 'unsupported_file',
            message: `Unsupported source file extension "${ext || '(none)'}" cannot be verified automatically.`,
            ...(ext ? { extension: ext } : {}),
            byteLength: rawByteLength,
          }),
        );
        continue;
      }

      const pathHash = createHash('sha256').update(f.path, 'utf8').digest('hex').slice(0, 12);
      const baseFactId = `fact:doc:${pathHash}`;
      ingestedFilePrefixes.push(baseFactId);

      const { chunks, truncated } = splitTextIntoChunks(text);
      if (truncated) {
        issues.push(
          IngestionIssue.parse({
            path: f.path,
            kind: 'truncated_file',
            message: `Source document exceeded maximum ingestion limit (${text.length} chars > ${MAX_CHUNKS_PER_FILE} chunks of ${MAX_FACT_CHUNK_CHARS} chars); tail text was not ingested.`,
            extension: ext,
            byteLength: rawByteLength,
          }),
        );
      }

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const factId =
          chunks.length === 1
            ? baseFactId
            : `${baseFactId}:p${String(i + 1).padStart(4, '0')}`;
        const label =
          chunks.length === 1
            ? (f.path.split('/').pop() ?? f.path)
            : `${f.path.split('/').pop() ?? f.path} (part ${i + 1}/${chunks.length})`;
        const sourceRef = {
          kind: 'workspace_file' as const,
          uri: f.path,
          label,
          excerpt: chunk.text.slice(0, 400),
        };
        const data = {
          sourcePath: f.path,
          __sourceFileSha256: rawFileSha256,
          byteLength: rawByteLength,
          extension: ext,
          chunkIndex: i,
          chunkCount: chunks.length,
          totalCharLength: text.length,
          charStart: chunk.charStart,
          charEnd: chunk.charEnd,
          truncated,
          ...extraFactData,
        };
        facts.push({
          id: factId,
          matterId,
          content: chunk.text,
          data,
          sourceRef,
          sha256: computeFactSha256({ content: chunk.text, data, sourceRef }),
          epistemicStatus: 'verified_record',
          asOf: now,
          privilegeTags: matterPolicy.privilegeTags,
          legalHold: matterPolicy.legalHold,
        });
      }
    }

    return { facts, sourceFileDigests, issues, ingestedFilePrefixes };
  }

  /**
   * Starts a new compiled process run OR resumes an existing run from its event-sourced log.
   *
   * One process has at most one run in progress for each matter. An identical request joins the run
   * in progress, so a client that lost its connection can ask again without a second model call.
   */
  async run(input: RunProcessInput): Promise<ProcessRunView> {
    const resolved = this.lawPacks.getProcess(input.processId);
    if (!resolved) {
      throw new Error(`Unknown compiled process "${input.processId}".`);
    }
    const { pack, process: processDef } = resolved;
    const matterId = this.resolveMatterId(input.matterId);
    const runId = input.runId ? KernelEntityId.parse(input.runId) : `proc-${randomUUID().slice(0, 12)}`;
    const activeKey = JSON.stringify([this.workspace.root, processDef.id, matterId]);
    const request = input.runId
      ? null
      : canonicalJson({
          inputs: input.inputs ?? {},
          forceGate: input.forceGate === true,
          stopAfterStage: input.stopAfterStage ?? null,
          providerId: input.providerId ?? null,
        });
    assertVaultKindSupported(processDef, this.resolveVaultManifest());
    // Check before a request can join a run in progress and read its result.
    const { effectiveLocality } = this.authorizeMatter(matterId);
    const active = ACTIVE_RUNS.get(activeKey);
    if (active && active.runId !== runId) {
      if (request !== null && request === active.request) return active.view;
      throw new Error(
        `Process "${processDef.id}" is already running for matter "${matterId}" (run "${active.runId}"). Wait for that run to stop, then try again.`,
      );
    }

    const guard = { controller: new AbortController(), locality: effectiveLocality };
    const entry: ActiveRun = Object.assign(guard, {
      runId,
      request,
      workspaceRoot: this.workspace.root,
      matterId,
      view: this.executeRun(input, pack, processDef, matterId, runId, guard),
    });
    ACTIVE_RUNS.set(activeKey, entry);
    try {
      return await entry.view;
    } finally {
      if (ACTIVE_RUNS.get(activeKey) === entry) ACTIVE_RUNS.delete(activeKey);
    }
  }

  /**
   * Loads the live vault and matter policy, and checks that the vault operator can work on the matter.
   * Throws for an operator behind a conflict wall and for a read-only (`advisory`) matter (M1).
   */
  private authorizeMatter(matterId: string): {
    vaultManifest: VaultManifest;
    matterPolicy: MatterKernelPolicy;
    actor: Actor;
    effectiveLocality: MatterLocality;
  } {
    const vaultManifest = this.resolveVaultManifest();
    const matterPolicy = this.resolveMatterPolicy(matterId, vaultManifest);
    const actor = this.kernel.ensureVaultActor(vaultManifest);
    assertActorCanAccessMatter(actor, matterPolicy);
    if (matterPolicy.interactionMode === 'advisory') {
      throw new PrivacyViolationError(
        `Matter "${matterPolicy.matterId}" is in read-only advisory mode. Change its interaction mode before you run a process or decide a gate.`,
      );
    }
    return {
      vaultManifest,
      matterPolicy,
      actor,
      effectiveLocality: stricterLocality(matterPolicy.locality, vaultManifest.defaultLocality),
    };
  }

  /**
   * Authorizes a decision on a run. The decider is always the authenticated vault operator, so a request
   * that names a different person is refused.
   */
  private authorizeDecision(
    matterId: string,
    claimed: ApproveGateInput['actor'],
  ): { actor: Actor; effectiveLocality: MatterLocality } {
    const { actor, effectiveLocality } = this.authorizeMatter(matterId);
    if (claimed && ((claimed.id !== undefined && claimed.id !== actor.id) || claimed.name !== actor.name)) {
      throw new PrivacyViolationError(
        `Only the vault operator "${actor.name}" can decide this run. The request names "${claimed.name}".`,
      );
    }
    return { actor, effectiveLocality };
  }

  /**
   * Stops the runs in progress in this workspace, or only those of one matter. Returns a promise that
   * settles when the runs recorded their failure. A stopped run can resume under the new policy.
   */
  abortRuns(opts: { reason: string; matterId?: string }): Promise<void> {
    return this.abortActiveRuns(run =>
      opts.matterId === undefined || run.matterId === opts.matterId ? opts.reason : null,
    );
  }

  /** Stops each run whose live policy is now stricter than the policy it works under (M3). */
  abortRunsWithStalePolicy(): Promise<void> {
    return this.abortActiveRuns(run => {
      try {
        const { effectiveLocality } = this.authorizeMatter(run.matterId);
        return stricterLocality(effectiveLocality, run.locality) === run.locality
          ? null
          : `matter privacy tightened to ${effectiveLocality}`;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
  }

  private async abortActiveRuns(reasonFor: (run: ActiveRun) => string | null): Promise<void> {
    const stopped: Array<Promise<unknown>> = [];
    for (const run of ACTIVE_RUNS.values()) {
      if (run.workspaceRoot !== this.workspace.root) continue;
      const reason = reasonFor(run);
      if (reason === null) continue;
      run.controller.abort(new Error(`Process run stopped: ${reason}.`));
      stopped.push(run.view.catch(() => {}));
    }
    await Promise.all(stopped);
  }

  private async executeRun(
    input: RunProcessInput,
    pack: LawPack,
    processDef: ProcessDefinition,
    matterId: string,
    runId: string,
    guard: Pick<ActiveRun, 'controller' | 'locality'>,
  ): Promise<ProcessRunView> {
    const lockKey = `${this.workspace.root}:${runId}`;

    return withRunLock(lockKey, async () => {
      const crossLock = await acquireCrossProcessLockAsync(this.workspace.root, runId, 'run');
      let matterLock: CrossProcessLockHandle | undefined;
      try {
        // Another OS process, such as the CLI, can also run this process on this matter.
        matterLock = await acquireCrossProcessLockAsync(
          this.workspace.root,
          `${processDef.id}@${matterId}`,
          'run',
          0,
        );
        if (input.runId) {
          this.syncKernelSafely();
        }
        // The policy can change while this run waits for its lock.
        let { vaultManifest, matterPolicy, actor } = this.authorizeMatter(matterId);
        assertVaultKindSupported(processDef, vaultManifest);
        const actorRef: ProvenanceActorRef = actorRefFromVaultManifest(vaultManifest);

        if (input.providerId) {
          // Stop before any run file or model call when the selected model is not permitted.
          // M2/late-start Ollama: refresh Ollama / custom loopback driver localities before refusing.
          let check = this.preflight({ matterId, providerId: input.providerId });
          if (check.code === 'requested_provider_blocked' && this.providerRouter) {
            const hasRefreshable = this.providerRouter
              .list()
              .some(
                d =>
                  d instanceof DirectDriver &&
                  (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
              );
            if (hasRefreshable) {
              const changed = await refreshOllamaDriversLocality(this.providerRouter).catch(() => false);
              if (changed) {
                check = this.preflight({ matterId, providerId: input.providerId });
              }
            }
          }
          if (check.code === 'requested_provider_blocked') {
            throw new PrivacyViolationError(`Model "${input.providerId}" cannot be used. ${check.reason}`);
          }
          if (check.code === 'matter_not_permitted') throw new PrivacyViolationError(check.reason ?? check.code);
          if (check.code === 'requested_provider_unknown') throw new Error(check.reason);
          if (check.code === 'ready' && check.selected && this.providerRouter && check.effectiveLocality !== 'standard') {
            const selectedDriver = this.providerRouter.get(check.selected.id);
            if (selectedDriver instanceof DirectDriver && selectedDriver.capabilities.locality === 'local') {
              try {
                await verifyDriverLocality(selectedDriver, check.effectiveLocality);
              } catch (verifyErr) {
                if (verifyErr instanceof PrivacyViolationError) {
                  this.providerRouter.register(selectedDriver.withVerifiedLocality('cloud'));
                }
                throw verifyErr;
              }
            }
          }
        }

        let run: ProcessRunRecord;
        let events: ProcessEvent[];

        if (input.runId) {
          const existing = this.loadRun(runId, matterId);
          if (!existing) {
            throw new Error(`Process run "${runId}" not found in matter "${matterId}".`);
          }
          if (existing.run.processId !== processDef.id) {
            throw new Error(
              `Process run "${runId}" belongs to process "${existing.run.processId}", not "${processDef.id}".`,
            );
          }
          if (existing.run.lawPackId !== pack.id || existing.run.lawPackVersion !== pack.version) {
            throw new Error(
              `Cannot resume process run "${runId}": run was created with LawPack "${existing.run.lawPackId}@${existing.run.lawPackVersion}", but active LawPack is "${pack.id}@${pack.version}". Start a new run under the updated LawPack.`,
            );
          }
          run = existing.run;
          events = existing.events;
          const replayed = replayProcessEvents(events);
          run.completedStages = replayed.completedStages;

          if (input.inputs !== undefined) {
            if (run.completedStages.includes('ingest_facts')) {
              if (canonicalJson(input.inputs) !== canonicalJson(run.inputs ?? {})) {
                throw new Error(
                  `Cannot change process inputs when resuming run "${run.runId}" after ingest_facts has completed. Start a new run with the updated inputs.`,
                );
              }
            } else {
              run.inputs = { ...(run.inputs ?? {}), ...input.inputs };
            }
          }

          if (run.status === 'awaiting_approval' || run.status === 'completed' || run.status === 'rejected') {
            return this.getRunStatus(run.runId, matterId)!;
          }
          run.error = null;
          if (input.providerId && !run.completedStages.includes('ingest_facts')) {
            run.requestedProviderId = input.providerId;
          }
        } else {
          const now = this.nowIso();
          run = ProcessRunRecord.parse({
            version: 1,
            runId,
            processId: processDef.id,
            lawPackId: pack.id,
            lawPackVersion: pack.version,
            taskClass: processDef.taskClass,
            vaultId: vaultManifest.id,
            matterId,
            status: 'running',
            currentStage: null,
            completedStages: [],
            actorId: actor.id,
            ...(input.inputs ? { inputs: input.inputs } : {}),
            ...(input.providerId ? { requestedProviderId: input.providerId } : {}),
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          });
          events = [];
          this.appendEvent(run, events, 'run.created', undefined, {
            processId: processDef.id,
            lawPackId: pack.id,
            lawPackVersion: pack.version,
            vaultId: vaultManifest.id,
            matterId,
            actorId: actor.id,
          });
        }

        try {
          for (const stage of PROCESS_STAGES) {
            if (run.completedStages.includes(stage)) {
              if (input.stopAfterStage === stage) break;
              continue;
            }

            run.status = 'running';
            run.error = null;
            run.currentStage = stage;
            this.appendEvent(run, events, 'stage.started', stage, {});

            // Each stage works under the policy that is in force when it starts (M3).
            guard.controller.signal.throwIfAborted();
            const live = this.authorizeMatter(matterId);
            ({ vaultManifest, matterPolicy, actor } = live);
            guard.locality = stricterLocality(guard.locality, live.effectiveLocality);
            const semanticExtractor = this.resolveSemanticExtractor(matterId, guard, run.requestedProviderId);

            if (stage === 'ingest_facts') {
              await this.executeIngestFacts(
                run,
                events,
                pack,
                processDef,
                vaultManifest,
                matterPolicy,
                semanticExtractor,
              );
            } else if (stage === 'bind_norms') {
              await this.executeBindNorms(run, events, pack, processDef, vaultManifest, matterPolicy, actorRef);
            } else if (stage === 'run_verifiers') {
              await this.executeRunVerifiers(
                run,
                events,
                pack,
                processDef,
                vaultManifest,
                actor,
                matterPolicy,
                semanticExtractor,
              );
            } else if (stage === 'emit_proof_gap_matrix') {
              this.executeEmitProofGapMatrix(run, events, pack, processDef, matterPolicy, actorRef);
            } else if (stage === 'draft_remediations') {
              await this.executeDraftRemediations(
                run,
                events,
                pack,
                processDef,
                vaultManifest,
                actor,
                actorRef,
                matterPolicy,
                semanticExtractor,
              );
            } else if (stage === 'gate_or_execute') {
              const paused = this.executeGateOrAutoExecute(
                run,
                events,
                processDef,
                vaultManifest,
                matterPolicy,
                actor,
                input.forceGate === true,
              );
              if (paused) break;
            }

            guard.controller.signal.throwIfAborted();
            if (input.stopAfterStage === stage) {
              break;
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          run.status = 'failed';
          run.error = message;
          this.appendEvent(run, events, 'run.failed', run.currentStage ?? undefined, { error: message });
          throw err;
        }

        return this.getRunStatus(run.runId, matterId)!;
      } finally {
        if (matterLock) releaseCrossProcessLock(matterLock);
        releaseCrossProcessLock(crossLock);
      }
    });
  }

  private async executeIngestFacts(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    vaultManifest: VaultManifest,
    matterPolicy: MatterKernelPolicy,
    semanticExtractor: SemanticExtractor | undefined,
  ): Promise<void> {
    const effectiveLocality: MatterLocality = stricterLocality(
      matterPolicy.locality,
      vaultManifest.defaultLocality,
    );
    const existingFacts = this.kernel.listFacts({ matterId: run.matterId });
    const discovered = await this.defaultIngestWorkspaceFacts(run.matterId, matterPolicy, run.runId);
    const freshDocFactIds = new Set(discovered.facts.map(f => f.id));
    const retiredFactIds: string[] = [];
    const activeExistingFacts: Fact[] = [];
    const staleCustomFacts: Fact[] = [];
    const factMap = new Map<string, Fact>();

    const lookupWorkspaceFileSha = (uri: string): string | null => {
      try {
        const normalized = this.workspace.resolveSafe(uri).normalized;
        if (normalized in discovered.sourceFileDigests) {
          return discovered.sourceFileDigests[normalized]!;
        }
        return this.workspace.exists(normalized) ? this.workspace.version(normalized) : null;
      } catch {
        return null;
      }
    };

    for (const f of existingFacts) {
      if (f.epistemicStatus === 'superseded') continue;

      if (f.id.startsWith('fact:doc:')) {
        if (!freshDocFactIds.has(f.id)) {
          // Source file was deleted, renamed, skipped, or re-chunked; retire stale doc fact in kernel.
          this.kernel.upsertFact({
            ...f,
            epistemicStatus: 'superseded',
          });
          retiredFactIds.push(f.id);
        }
        continue;
      }

      if (f.id.startsWith('fact:semantic:')) {
        // Prior-run semantic extraction facts are regenerated fresh each run; retire if not re-emitted.
        staleCustomFacts.push(f);
        continue;
      }

      if (f.sourceRef.kind === 'workspace_file') {
        const currentSha = lookupWorkspaceFileSha(f.sourceRef.uri);
        if (!currentSha) {
          this.kernel.upsertFact({
            ...f,
            epistemicStatus: 'superseded',
          });
          retiredFactIds.push(f.id);
          continue;
        }
        const recordedSha =
          typeof f.data?.['__sourceFileSha256'] === 'string' ? f.data['__sourceFileSha256'] : null;
        if (recordedSha !== null && recordedSha !== currentSha) {
          // Source file content changed since this custom fact was emitted; hold out of active facts
          // and retire unless the LawPack's ingestFacts hook re-emits it on the updated file.
          staleCustomFacts.push(f);
          continue;
        }
      }

      activeExistingFacts.push(f);
      factMap.set(f.id, f);
    }

    const custom = processDef.ingestFacts
      ? await processDef.ingestFacts({
          runId: run.runId,
          matterId: run.matterId,
          workspace: this.workspace,
          matterPolicy,
          effectiveLocality,
          existingFacts: activeExistingFacts,
          discoveredFacts: discovered.facts,
          semanticExtractor,
          inputs: run.inputs,
          now: this.clockNow(),
        })
      : [];

    const reEmittedCustomIds = new Set(custom.map(c => c.id).filter((id): id is string => typeof id === 'string'));
    for (const stale of staleCustomFacts) {
      if (!reEmittedCustomIds.has(stale.id)) {
        this.kernel.upsertFact({
          ...stale,
          epistemicStatus: 'superseded',
        });
        retiredFactIds.push(stale.id);
      }
    }

    const ingestionIssues: IngestionIssue[] = [
      ...discovered.issues,
      ...matterPolicy.policyWarnings.map(
        (message): IngestionIssue => ({
          path: matterPolicy.matterPath ?? `matters/${run.matterId}/matter.md`,
          kind: 'invalid_policy',
          message,
        }),
      ),
    ];
    for (const item of [...discovered.facts, ...custom]) {
      let enrichedData = item.data;
      let recomputedSha = item.sha256;
      if (item.sourceRef.kind === 'workspace_file') {
        const currentSha = lookupWorkspaceFileSha(item.sourceRef.uri);
        if (currentSha && item.data?.['__sourceFileSha256'] !== currentSha) {
          enrichedData = { ...(item.data ?? {}), __sourceFileSha256: currentSha };
          if (!item.sha256) {
            recomputedSha = computeFactSha256({
              content: item.content,
              data: enrichedData,
              sourceRef: item.sourceRef,
            });
          }
        }
      }
      const upserted = this.kernel.upsertFact({
        ...item,
        ...(enrichedData !== undefined ? { data: enrichedData } : {}),
        ...(recomputedSha ? { sha256: recomputedSha } : {}),
        matterId: run.matterId,
        privilegeTags: [...new Set([...(item.privilegeTags ?? []), ...matterPolicy.privilegeTags])],
        legalHold: Boolean(item.legalHold || matterPolicy.legalHold),
      });
      factMap.set(upserted.id, upserted);
    }

    // Stamp source file SHA-256 onto any manually pre-seeded workspace_file facts so future edits retire them too.
    for (const existing of activeExistingFacts) {
      if (existing.sourceRef.kind !== 'workspace_file') continue;
      if (typeof existing.data?.['__sourceFileSha256'] === 'string') continue;
      if (reEmittedCustomIds.has(existing.id)) continue;
      const currentSha = lookupWorkspaceFileSha(existing.sourceRef.uri);
      if (!currentSha) continue;
      const enrichedData = { ...(existing.data ?? {}), __sourceFileSha256: currentSha };
      const stamped = this.kernel.upsertFact({
        ...existing,
        data: enrichedData,
        sha256: computeFactSha256({
          content: existing.content,
          data: enrichedData,
          sourceRef: existing.sourceRef,
        }),
      });
      factMap.set(stamped.id, stamped);
    }

    for (const item of custom) {
      if (item.data && item.data['truncated'] === true) {
        ingestionIssues.push(
          IngestionIssue.parse({
            path: item.sourceRef.uri,
            kind: 'truncated_file',
            message: 'Custom fact ingestion reported truncated evidence content.',
          }),
        );
      }
    }

    const facts = [...factMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const existingNorms = this.kernel.listNorms({ matterId: run.matterId });
    const existingClocks = this.kernel.listClocks({ matterId: run.matterId });

    // Evaluate LawPack clock rules deterministically on ingested facts and supersede stale clocks
    const clockIds = new Set<string>();
    const retiredClockIds: string[] = [];
    for (const ruleId of processDef.clockRuleIds) {
      const rule = pack.clockRules.find(r => r.id === ruleId);
      if (!rule) continue;
      const produced = rule.evaluate({
        matterId: run.matterId,
        facts,
        norms: existingNorms,
        matterPolicy,
        now: this.clockNow(),
      });
      const ruleProducedIds = new Set<string>();
      for (const clkInput of produced) {
        const rawGoverningNormId = clkInput.governingNormId ?? rule.governingNormId;
        let scopedGoverningNormId: string | undefined;
        if (rawGoverningNormId) {
          const existingVaultNorm = this.kernel.getNorm(rawGoverningNormId);
          scopedGoverningNormId =
            existingVaultNorm && !existingVaultNorm.matterId
              ? rawGoverningNormId
              : scopeNormIdForMatter(rawGoverningNormId, run.matterId);
        }
        const confirmed = this.confirmedClockDate(clkInput, discovered.sourceFileDigests);
        const clk = this.kernel.upsertClock({
          ...clkInput,
          ...(confirmed ? { computedDeadline: confirmed.computedDeadline } : {}),
          matterId: run.matterId,
          jurisdiction: clkInput.jurisdiction ?? rule.jurisdiction,
          consequenceSeverity: clkInput.consequenceSeverity ?? rule.consequenceSeverity,
          ...(scopedGoverningNormId ? { governingNormId: scopedGoverningNormId } : {}),
          metadata: {
            ...(clkInput.metadata ?? {}),
            ...(confirmed?.metadata ?? {}),
            clockRuleId: rule.id,
            lawPackId: pack.id,
            processId: processDef.id,
          },
        });
        ruleProducedIds.add(clk.id);
        clockIds.add(clk.id);
      }

      // Supersede any previously active clock produced by this rule that was NOT produced in this run.
      for (const prior of existingClocks) {
        if (ruleProducedIds.has(prior.id)) continue;
        if (prior.status !== 'open' && prior.status !== 'overdue' && prior.status !== 'due_soon') continue;
        const producedByRule =
          prior.metadata?.['clockRuleId'] === rule.id &&
          prior.metadata?.['lawPackId'] === pack.id;
        if (!producedByRule) continue;
        this.kernel.upsertClock({
          ...prior,
          status: 'superseded',
        });
        retiredClockIds.push(prior.id);
      }
    }

    // Preserve exact-byte digests captured during defaultIngestWorkspaceFacts (no TOCTOU overwrite).
    // Never store a sentinel like 'MISSING' as an expected digest; missing files must be an IngestionIssue.
    const sourceFileDigests: Record<string, string> = { ...discovered.sourceFileDigests };
    const factDigests: Record<string, string> = {};
    for (const fact of facts) {
      factDigests[fact.id] = fact.sha256;
      if (fact.sourceRef.kind === 'workspace_file' && !(fact.sourceRef.uri in sourceFileDigests)) {
        const uri = fact.sourceRef.uri;
        let isMatterFile = false;
        let digest: string | null = null;
        try {
          const info = this.workspace.classifyPath(uri);
          isMatterFile = info.kind === 'matter' && info.matterId === run.matterId.normalize('NFKC').toLowerCase();
          if (isMatterFile && this.workspace.exists(uri)) {
            digest = this.workspace.version(uri);
          }
        } catch {
          digest = null;
        }
        if (isMatterFile) {
          if (digest && SHA256_HEX_RE.test(digest)) {
            sourceFileDigests[uri] = digest;
          } else if (!ingestionIssues.some(i => i.path === uri)) {
            ingestionIssues.push(
              IngestionIssue.parse({
                path: uri,
                kind: 'missing_file',
                message: `Fact "${fact.id}" references missing or unreadable matter file "${uri}".`,
              }),
            );
          }
        }
      }
    }

    let runEffectiveLocality: MatterLocality = stricterLocality(
      run.effectiveLocality ?? effectiveLocality,
      effectiveLocality,
    );
    const runSourcePaths = new Set<string>(run.sourcePaths ?? []);
    for (const fact of facts) {
      const reqLoc = fact.data?.['requestLocality'];
      if (reqLoc !== undefined) {
        const parsedLoc = MatterLocality.safeParse(reqLoc);
        runEffectiveLocality = stricterLocality(
          runEffectiveLocality,
          parsedLoc.success ? parsedLoc.data : 'local_only',
        );
      }
      const sp = fact.data?.['sourcePaths'];
      if (Array.isArray(sp)) {
        for (const p of sp) {
          if (typeof p === 'string' && p.trim()) runSourcePaths.add(p.trim());
        }
      }
    }

    run.semanticExtraction = summarizeSemanticExtraction(facts);
    run.factIds = facts.map(f => f.id);
    run.sourceFileDigests = sourceFileDigests;
    run.sourcePaths = [...runSourcePaths];
    run.effectiveLocality = runEffectiveLocality;
    run.factDigests = factDigests;
    run.ingestionIssues = ingestionIssues;
    run.clockIds = [...clockIds].sort();
    run.completedStages.push('ingest_facts');
    this.appendEvent(run, events, 'stage.completed', 'ingest_facts', {
      factCount: run.factIds.length,
      factIds: run.factIds,
      ...(retiredFactIds.length > 0 ? { retiredFactIds } : {}),
      clockCount: run.clockIds.length,
      clockIds: run.clockIds,
      ...(run.semanticExtraction ? { semanticExtraction: run.semanticExtraction } : {}),
      ...(retiredClockIds.length > 0 ? { retiredClockIds } : {}),
      skippedFileCount: ingestionIssues.length,
      ...(ingestionIssues.length > 0 ? { ingestionIssues } : {}),
    });
  }

  private async executeBindNorms(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    vaultManifest: VaultManifest,
    matterPolicy: MatterKernelPolicy,
    actorRef: ProvenanceActorRef,
  ): Promise<void> {
    const facts = run.factIds
      .map(id => this.kernel.getFact(id))
      .filter((f): f is Fact => f !== null);
    const effectiveLocality: MatterLocality = stricterLocality(
      matterPolicy.locality,
      vaultManifest.defaultLocality,
    );

    const boundNormIds = new Set<string>(run.normIds);
    const normIdAliases: Record<string, string> = { ...(run.normIdAliases ?? {}) };
    const partnerReceiptHashes = new Set<string>(run.partnerReceiptHashes);

    const upsertScopedNorm = (normInput: Omit<Parameters<KernelStore['upsertNorm']>[0], 'matterId'>) => {
      const rawId =
        normInput.id?.trim() ||
        `norm:${createHash('sha256').update(`${normInput.jurisdiction}:${normInput.citation}`, 'utf8').digest('hex').slice(0, 16)}`;
      const scopedId = scopeNormIdForMatter(rawId, run.matterId);
      const saved = this.kernel.upsertNorm({
        ...normInput,
        id: scopedId,
        matterId: run.matterId,
      });
      normIdAliases[rawId] = saved.id;
      boundNormIds.add(saved.id);
    };

    for (const sourceId of processDef.normSourceIds) {
      const source = pack.normSources.find(s => s.id === sourceId);
      if (!source) continue;

      // 1. Bind deterministic bundled static norms (matter-scoped IDs prevent cross-matter overwrite)
      for (const staticNorm of source.staticNorms ?? []) {
        upsertScopedNorm(staticNorm);
      }

      // 2. Execute registered zero-data-custody PartnerConnectorPlugin if declared (fail closed if missing)
      if (source.connectorId) {
        const plugin = this.partnerConnectors.getPlugin(source.connectorId);
        if (!plugin) {
          throw new Error(
            `Partner connector plugin "${source.connectorId}" required by norm source "${source.id}" is not registered.`,
          );
        }
        if (!source.buildQuery && !source.queryTemplate) {
          throw new Error(
            `Norm source "${source.id}" declares connectorId "${source.connectorId}" without a queryTemplate or buildQuery.`,
          );
        }
        const query = source.buildQuery
          ? source.buildQuery({
              matterId: run.matterId,
              facts,
              matterPolicy,
              inputs: run.inputs,
            })
          : source.queryTemplate
            ? {
                query: source.queryTemplate.query,
                jurisdiction: source.queryTemplate.jurisdiction ?? source.jurisdiction,
                citations: source.queryTemplate.citations,
                limit: source.queryTemplate.limit,
              }
            : null;

        if (query) {
          const result = await this.partnerConnectors.executeQuery({
            connectorId: source.connectorId,
            query,
            vaultId: vaultManifest.id,
            matterId: run.matterId,
            matterLocality: effectiveLocality,
            vaultSecrets: this.vaultSecrets,
            workspace: this.workspace,
            actor: actorRef,
            now: this.clockNow(),
          });
          for (const normInput of result.norms) {
            upsertScopedNorm(normInput);
          }
          for (const rcpt of result.receipts) {
            partnerReceiptHashes.add(rcpt.receipt.receiptHash);
          }
        }
      }
    }

    run.normIds = [...boundNormIds].sort();
    const normDigests: Record<string, string> = {};
    for (const normId of run.normIds) {
      const norm = this.kernel.getNorm(normId);
      if (norm) {
        normDigests[normId] = computeNormSha256(norm);
      }
    }
    run.normDigests = normDigests;
    run.normIdAliases = normIdAliases;
    run.partnerReceiptHashes = [...partnerReceiptHashes].sort();
    run.completedStages.push('bind_norms');
    this.appendEvent(run, events, 'stage.completed', 'bind_norms', {
      normCount: run.normIds.length,
      normIds: run.normIds,
      partnerReceiptCount: run.partnerReceiptHashes.length,
    });
  }

  private async executeRunVerifiers(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    vaultManifest: VaultManifest,
    actor: Actor,
    matterPolicy: MatterKernelPolicy,
    semanticExtractor: SemanticExtractor | undefined,
  ): Promise<void> {
    const effectiveLocality: MatterLocality = stricterLocality(
      matterPolicy.locality,
      vaultManifest.defaultLocality,
    );
    const facts = run.factIds
      .map(id => this.kernel.getFact(id))
      .filter((f): f is Fact => f !== null);
    const norms = run.normIds
      .map(id => this.kernel.getNorm(id))
      .filter((n): n is Norm => n !== null);
    const clocks = run.clockIds
      .map(id => this.kernel.getClock(id))
      .filter((c): c is Clock => c !== null);

    const knownFactIds = new Set(facts.map(f => f.id));
    const knownNormIds = new Set(norms.map(n => n.id));
    const knownClockIds = new Set(clocks.map(c => c.id));
    const clocksById = new Map<string, Clock>(clocks.map(c => [c.id, c]));
    const factsById = new Map<string, Fact>(facts.map(f => [f.id, f]));
    const normAliases = run.normIdAliases ?? {};

    const outcomes: StoredVerifierOutcome[] = [];
    const positionIds: string[] = [];

    for (const verifierId of processDef.verifierIds) {
      const verifier = pack.deterministicVerifiers.find(v => v.id === verifierId);
      if (!verifier) continue;
      const rawCheck = await verifier.run({
        runId: run.runId,
        matterId: run.matterId,
        actor,
        matterPolicy,
        effectiveLocality,
        facts,
        norms,
        clocks,
        workspace: this.workspace,
        semanticExtractor,
        inputs: run.inputs,
        now: this.clockNow(),
      });
      // Titles and summaries can include model text of any length. Bound them: a long finding must
      // not stop the run. The structured detail stays complete in `evidence`.
      const check: VerifierCheckOutput = VerifierCheckOutputSchema.parse({
        ...rawCheck,
        ...(typeof rawCheck.title === 'string'
          ? { title: clipText(rawCheck.title, MAX_FINDING_TITLE_CHARS) }
          : {}),
        ...(typeof rawCheck.summary === 'string'
          ? { summary: clipText(rawCheck.summary, MAX_FINDING_SUMMARY_CHARS) }
          : {}),
      });

      // Map LawPack-local norm IDs to this matter's scoped kernel norm IDs when applicable.
      const resolvedNormIds = check.normIds.map(id => (knownNormIds.has(id) ? id : (normAliases[id] ?? id)));
      const resolvedClockIds = check.clockIds ?? [];

      const unknownFactIds = check.factIds.filter(id => !knownFactIds.has(id));
      if (unknownFactIds.length > 0) {
        throw new Error(
          `Verifier "${verifier.id}" referenced unknown factId(s): ${unknownFactIds.join(', ')}.`,
        );
      }
      const unknownNormIds = resolvedNormIds.filter(id => !knownNormIds.has(id));
      if (unknownNormIds.length > 0) {
        throw new Error(
          `Verifier "${verifier.id}" referenced unknown normId(s): ${unknownNormIds.join(', ')}.`,
        );
      }
      const unknownClockIds = resolvedClockIds.filter(id => !knownClockIds.has(id));
      if (unknownClockIds.length > 0) {
        throw new Error(
          `Verifier "${verifier.id}" referenced unknown clockId(s): ${unknownClockIds.join(', ')}.`,
        );
      }

      // Central Runner Invariant: EVERY finding citing an unconfirmed Clock MUST carry
      // `evidence.unconfirmedClocks` metadata AND explicit "confirm this date" guidance
      // in `summary` so no LawPack branch can ever drop date confirmation or slash-date
      // ambiguity warnings (M8).
      const citedUnconfirmedClocks = resolvedClockIds
        .map(id => clocksById.get(id))
        .filter(
          (c): c is Clock =>
            c !== undefined &&
            c.metadata?.['dateConfirmed'] !== true &&
            (c.metadata?.['dateConfirmed'] === false ||
              c.metadata?.['dateSource'] === 'document_text' ||
              c.metadata?.['requiresDateConfirmation'] === true ||
              c.metadata?.['dateAmbiguous'] === true),
        )
        .map(c => {
          const ambiguous = c.metadata?.['dateAmbiguous'] === true;
          const ambiguousRawDate =
            typeof c.metadata?.['ambiguousRawDate'] === 'string' ? c.metadata['ambiguousRawDate'] : undefined;
          const ambiguousDateCandidates = Array.isArray(c.metadata?.['ambiguousDateCandidates'])
            ? c.metadata['ambiguousDateCandidates'].filter((v): v is string => typeof v === 'string')
            : undefined;
          const ambiguityWarning =
            typeof c.metadata?.['dateAmbiguityWarning'] === 'string'
              ? c.metadata['dateAmbiguityWarning']
              : undefined;
          return {
            id: c.id,
            deadline: c.computedDeadline,
            triggerEvent: c.triggerEvent,
            severity: c.consequenceSeverity,
            confirmationPrompt: 'Confirm this date',
            ...(ambiguous ? { ambiguous: true } : {}),
            ...(ambiguousRawDate ? { ambiguousRawDate } : {}),
            ...(ambiguousDateCandidates?.length ? { ambiguousDateCandidates } : {}),
            ...(ambiguityWarning ? { ambiguityWarning } : {}),
          };
        });

      const ambiguousCited = citedUnconfirmedClocks.filter(c => c.ambiguous === true);
      let finalStatus = check.status;
      let finalPassed = check.passed;
      let finalSummary = check.summary;
      let finalEvidence = check.evidence ? { ...check.evidence } : undefined;
      const existingAmbiguous = Array.isArray(finalEvidence?.['ambiguousDates'])
        ? (finalEvidence['ambiguousDates'] as unknown[])
        : [];
      if (existingAmbiguous.length > 0 && finalStatus === 'pass') {
        finalStatus = 'warn';
        finalPassed = false;
      }
      if (citedUnconfirmedClocks.length > 0) {
        const mergedAmbiguous =
          existingAmbiguous.length > 0 || ambiguousCited.length > 0
            ? [...existingAmbiguous, ...ambiguousCited]
            : [];
        finalEvidence = {
          ...(finalEvidence ?? {}),
          unconfirmedClocks: citedUnconfirmedClocks,
          ...(mergedAmbiguous.length > 0 ? { ambiguousDates: mergedAmbiguous } : {}),
        };
        if (ambiguousCited.length > 0) {
          // Never emit a clean PASS when a cited clock relies on an unconfirmed ambiguous slash date (M8).
          if (finalStatus === 'pass') {
            finalStatus = 'warn';
            finalPassed = false;
          }
          const missingWarnings = ambiguousCited
            .map(c => c.ambiguityWarning ?? `Ambiguous numeric slash date (${c.ambiguousRawDate ?? c.deadline}) — confirm this date manually.`)
            .filter(w => !finalSummary.includes(w));
          if (missingWarnings.length > 0) {
            finalSummary = `${finalSummary.trim()} ${missingWarnings.join(' ')}`;
          }
        }
        if (!CONFIRM_DATE_RE.test(finalSummary)) {
          const datesList = citedUnconfirmedClocks.map(c => c.deadline).join(', ');
          const suffix =
            citedUnconfirmedClocks.length === 1
              ? `Clock date ${datesList} was derived from document text — confirm this date before relying on it.`
              : `Clock dates (${datesList}) were derived from document text — confirm this date for each clock before relying on it.`;
          finalSummary = `${finalSummary.trim()} ${suffix}`;
        }
      }

      const cited = collectFindingCitations(verifier.citedEvidence?.(facts), factsById);
      if (cited.rejected > 0) {
        finalEvidence = { ...(finalEvidence ?? {}), rejectedCitationCount: cited.rejected };
      }

      const severity = check.severity ?? verifier.severity;
      const relation = check.positionRelation ?? verifier.positionRelation;
      const position: Position = this.kernel.upsertPosition({
        id: `pos:${run.runId}:${verifier.id}`,
        matterId: run.matterId,
        relation,
        subjectActorId: actor.id,
        summary: clipKeepingDateGuidance(`${check.title}: ${finalSummary}`, 1000),
        // Verifiers put the cited facts first. The finding keeps the complete list.
        factIds: check.factIds.slice(0, MAX_POSITION_FACT_IDS),
        normIds: resolvedNormIds,
        status: finalStatus === 'pass' ? 'satisfied' : finalStatus === 'fail' ? 'breached' : 'active',
        severity,
      });
      positionIds.push(position.id);

      outcomes.push(
        StoredVerifierOutcome.parse({
          verifierId: verifier.id,
          verifierName: verifier.name,
          severity,
          blocking: verifier.blocking,
          passed: finalPassed,
          status: finalStatus,
          title: check.title,
          summary: finalSummary,
          factIds: check.factIds,
          normIds: resolvedNormIds,
          clockIds: resolvedClockIds,
          citations: cited.citations,
          positionId: position.id,
          ...(finalEvidence ? { evidence: finalEvidence } : {}),
        }),
      );
    }

    const policy = processDef.policy;
    const requiresBoundNorms = processDef.normSourceIds.length > 0;
    const applicableOutcomes = outcomes.filter(o => o.status !== 'not_applicable');
    const unboundFactVerifierIds: string[] = [];
    const unboundNormVerifierIds: string[] = [];
    const invalidNorms: Array<{ normId: string; citation: string; reason: string }> = [];
    const now = this.clockNow();

    for (const norm of norms) {
      const reason = checkNormValidity(norm, now);
      if (reason) {
        invalidNorms.push({ normId: norm.id, citation: norm.citation, reason });
      }
    }

    // Require at least one applicable deterministic verifier and all bound norms verified & currently effective for L3 auto-execution.
    let verifierPolicyPassed = applicableOutcomes.length > 0 && invalidNorms.length === 0;
    for (const o of applicableOutcomes) {
      if (o.blocking && o.status === 'fail') {
        verifierPolicyPassed = false;
      }
      if (policy.requireAllVerifiersPassForAutoExecute && (o.status !== 'pass' || !o.passed)) {
        verifierPolicyPassed = false;
      }
      if (
        policy.requireNoCriticalOrHighFindingsForAutoExecute &&
        (o.status === 'fail' || o.status === 'warn') &&
        (o.severity === 'critical' || o.severity === 'high')
      ) {
        verifierPolicyPassed = false;
      }
      const linkedBoundFacts = o.factIds.filter(id => knownFactIds.has(id));
      if (linkedBoundFacts.length === 0) {
        verifierPolicyPassed = false;
        unboundFactVerifierIds.push(o.verifierId);
      }
      if (requiresBoundNorms) {
        const linkedBoundNorms = o.normIds.filter(id => knownNormIds.has(id));
        if (linkedBoundNorms.length === 0) {
          verifierPolicyPassed = false;
          unboundNormVerifierIds.push(o.verifierId);
        }
      }
    }

    run.verifierOutcomes = outcomes;
    run.positionIds = positionIds;
    run.verifierPolicyPassed = verifierPolicyPassed;
    run.completedStages.push('run_verifiers');
    this.appendEvent(run, events, 'stage.completed', 'run_verifiers', {
      verifierCount: outcomes.length,
      applicableVerifierCount: applicableOutcomes.length,
      passedCount: outcomes.filter(o => o.status === 'pass').length,
      failedCount: outcomes.filter(o => o.status === 'fail').length,
      verifierPolicyPassed,
      ...(unboundFactVerifierIds.length > 0 ? { unboundFactVerifierIds } : {}),
      ...(unboundNormVerifierIds.length > 0 ? { unboundNormVerifierIds } : {}),
      ...(invalidNorms.length > 0 ? { invalidNorms } : {}),
      positionIds,
    });
  }

  private collectMatterSourceInputs(matterId: string, facts: readonly Fact[]): Array<{ path: string; bytes: Uint8Array }> {
    const seen = new Set<string>();
    const inputs: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const f of facts) {
      if (f.sourceRef.kind !== 'workspace_file') continue;
      const uri = f.sourceRef.uri;
      if (seen.has(uri) || !this.workspace.exists(uri)) continue;
      try {
        const info = this.workspace.classifyPath(uri);
        if (info.kind !== 'matter' || info.matterId !== matterId.normalize('NFKC').toLowerCase()) continue;
        seen.add(uri);
        inputs.push({ path: uri, bytes: this.workspace.readBytes(uri) });
      } catch {
        /* ignore non-workspace refs */
      }
    }
    return inputs;
  }

  private executeEmitProofGapMatrix(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    matterPolicy: MatterKernelPolicy,
    actorRef: ProvenanceActorRef,
  ): void {
    const generatedAt = this.nowIso();
    const factsById = new Map<string, Fact>();
    for (const id of run.factIds) {
      const f = this.kernel.getFact(id);
      if (f) factsById.set(id, f);
    }
    const normsById = new Map<string, Norm>();
    for (const id of run.normIds) {
      const n = this.kernel.getNorm(id);
      if (n) normsById.set(id, n);
    }

    const baseDir = processRunDir(run.matterId, run.runId);
    const mdPath = `${baseDir}/proof-gap-matrix.md`;
    const jsonPath = `${baseDir}/proof-gap-matrix.json`;
    const sourceInputs = this.collectMatterSourceInputs(run.matterId, [...factsById.values()]);

    // 1. Write deterministic Markdown report first and record its hash-chained ProvenanceReceipt.
    const rawFindings = run.verifierOutcomes.map((o, idx) => ({
      id: `finding:${run.runId}:${idx + 1}:${o.verifierId}`,
      verifierId: o.verifierId,
      verifierName: o.verifierName,
      title: o.title,
      summary: o.summary,
      status: o.status,
      passed: o.passed,
      severity: o.severity,
      blocking: o.blocking,
      factIds: o.factIds,
      normIds: o.normIds,
      clockIds: o.clockIds,
      citations: o.citations,
      positionId: o.positionId,
      remediationActs: [] as ReturnType<typeof actToRemediationLink>[],
      evidence: o.evidence,
    }));

    const ingestionFindings = (run.ingestionIssues ?? []).map((issue, idx) => ({
      id: `finding:${run.runId}:ingest-${idx + 1}`,
      verifierId: 'builtin:evidence-ingestion',
      verifierName: 'Source Evidence Completeness Check',
      title: `Incomplete Source Evidence (${issue.kind}): ${basename(issue.path)}`,
      summary: `${issue.path} — ${issue.message}`,
      status: 'fail' as const,
      passed: false,
      severity: 'high' as const,
      blocking: true,
      factIds: [] as string[],
      normIds: [] as string[],
      clockIds: [] as string[],
      citations: [] as ProofGapCitation[],
      positionId: undefined as string | undefined,
      remediationActs: [] as ReturnType<typeof actToRemediationLink>[],
      evidence: {
        path: issue.path,
        kind: issue.kind,
        message: issue.message,
        ...(issue.extension ? { extension: issue.extension } : {}),
        ...(issue.byteLength !== undefined ? { byteLength: issue.byteLength } : {}),
      },
    }));

    const nowDate = this.clockNow();
    const normValidityFindings = [...normsById.values()]
      .map(norm => ({ norm, reason: checkNormValidity(norm, nowDate) }))
      .filter((entry): entry is { norm: Norm; reason: string } => entry.reason !== null)
      .map((entry, idx) => ({
        id: `finding:${run.runId}:norm-validity-${idx + 1}`,
        verifierId: 'builtin:norm-validity',
        verifierName: 'Bound Norm Verification & Currency Check',
        title: `Norm Validity Gap: ${entry.norm.citation}`,
        summary: `Bound norm "${entry.norm.citation}" (${entry.norm.id}) cannot clear L3 automation: ${entry.reason}.`,
        status: 'fail' as const,
        passed: false,
        severity: 'high' as const,
        blocking: true,
        factIds: [] as string[],
        normIds: [entry.norm.id],
        clockIds: [] as string[],
        citations: [] as ProofGapCitation[],
        positionId: undefined as string | undefined,
        remediationActs: [] as ReturnType<typeof actToRemediationLink>[],
        evidence: {
          normId: entry.norm.id,
          citation: entry.norm.citation,
          verificationStatus: entry.norm.verificationStatus,
          ...(entry.norm.effectiveFrom ? { effectiveFrom: entry.norm.effectiveFrom } : {}),
          ...(entry.norm.effectiveTo ? { effectiveTo: entry.norm.effectiveTo } : {}),
          reason: entry.reason,
        },
      }));

    const allRawFindings = [...rawFindings, ...ingestionFindings, ...normValidityFindings];

    const matrixReadyToSign =
      run.verifierPolicyPassed === true &&
      (run.ingestionIssues?.length ?? 0) === 0 &&
      normValidityFindings.length === 0;

    const mdContent = renderProofGapMatrixMarkdown({
      runId: run.runId,
      processId: processDef.id,
      lawPackId: pack.id,
      lawPackVersion: pack.version,
      matterId: run.matterId,
      generatedAt,
      ingestionIssues: run.ingestionIssues,
      findings: allRawFindings,
    });
    const mdWrite = this.writeImmutableArtifact(mdPath, mdContent);
    const mdReceipt = recordProvenanceReceipt(this.workspace, {
      matterId: run.matterId,
      artifactPath: mdWrite.artifactPath,
      artifactKind: 'brief',
      artifactBytes: mdWrite.bytes,
      sourceInputs,
      tool: `process:${processDef.id}:emit_proof_gap_matrix`,
      modelLocality: 'local',
      actor: actorRef,
      matterLocality: matterPolicy.locality,
      gates: {
        qaErrors: allRawFindings.filter(o => o.status === 'fail').length,
        readyToSign: matrixReadyToSign,
      },
    });

    // 2. Build canonical ProofGapMatrix JSON referencing mdReceipt.receiptHash (immutable!).
    const findings: ProofGapFinding[] = allRawFindings.map(rf =>
      ProofGapFinding.parse({
        id: rf.id,
        verifierId: rf.verifierId,
        verifierName: rf.verifierName,
        title: rf.title,
        summary: rf.summary,
        status: rf.status,
        passed: rf.passed,
        severity: rf.severity,
        blocking: rf.blocking,
        factIds: rf.factIds,
        facts: buildFactLinks(rf.factIds, factsById),
        normIds: rf.normIds,
        norms: buildNormLinks(rf.normIds, normsById),
        citations: rf.citations,
        clockIds: rf.clockIds,
        ...(rf.positionId ? { positionId: rf.positionId } : {}),
        remediationActs: [],
        provenanceReceiptHash: mdReceipt.receiptHash,
        ...(rf.evidence ? { evidence: rf.evidence } : {}),
      }),
    );

    // Determine final immutable JSON path first so the serialized matrixArtifactPath always matches the file written.
    let targetJsonPath = jsonPath;
    if (this.workspace.exists(targetJsonPath)) {
      const candidateMatrix = ProofGapMatrix.parse({
        version: 1,
        runId: run.runId,
        processId: processDef.id,
        lawPackId: pack.id,
        lawPackVersion: pack.version,
        matterId: run.matterId,
        generatedAt,
        matrixArtifactPath: targetJsonPath,
        matrixMarkdownPath: mdWrite.artifactPath,
        matrixReceiptHash: mdReceipt.receiptHash,
        ingestionIssues: run.ingestionIssues ?? [],
        summary: summarizeFindings(findings),
        findings,
      });
      const candidateHash = sha256Bytes(new TextEncoder().encode(`${JSON.stringify(candidateMatrix, null, 2)}\n`));
      if (this.workspace.version(targetJsonPath) !== candidateHash) {
        for (let rev = 2; rev < 1000; rev++) {
          const next = withRevisionSuffix(jsonPath, rev);
          if (!this.workspace.exists(next)) {
            targetJsonPath = next;
            break;
          }
        }
      }
    }

    const matrix = ProofGapMatrix.parse({
      version: 1,
      runId: run.runId,
      processId: processDef.id,
      lawPackId: pack.id,
      lawPackVersion: pack.version,
      matterId: run.matterId,
      generatedAt,
      matrixArtifactPath: targetJsonPath,
      matrixMarkdownPath: mdWrite.artifactPath,
      matrixReceiptHash: mdReceipt.receiptHash,
      ingestionIssues: run.ingestionIssues ?? [],
      summary: summarizeFindings(findings),
      findings,
    });

    const jsonContent = `${JSON.stringify(matrix, null, 2)}\n`;
    const jsonWrite = this.writeImmutableArtifact(targetJsonPath, jsonContent);
    const jsonReceipt = recordProvenanceReceipt(this.workspace, {
      matterId: run.matterId,
      artifactPath: jsonWrite.artifactPath,
      artifactKind: 'brief',
      artifactBytes: jsonWrite.bytes,
      sourceInputs: [...sourceInputs, { path: mdWrite.artifactPath, bytes: mdWrite.bytes }],
      tool: `process:${processDef.id}:emit_proof_gap_matrix`,
      modelLocality: 'local',
      actor: actorRef,
      matterLocality: matterPolicy.locality,
      gates: {
        qaErrors: matrix.summary.failed,
        readyToSign: matrixReadyToSign,
      },
    });

    run.matrix = matrix;
    run.completedStages.push('emit_proof_gap_matrix');
    this.appendEvent(run, events, 'stage.completed', 'emit_proof_gap_matrix', {
      matrixMarkdownPath: mdWrite.artifactPath,
      matrixArtifactPath: jsonWrite.artifactPath,
      matrixMarkdownReceiptHash: mdReceipt.receiptHash,
      matrixJsonReceiptHash: jsonReceipt.receiptHash,
      summary: matrix.summary,
    });
  }

  private async executeDraftRemediations(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    vaultManifest: VaultManifest,
    actor: Actor,
    actorRef: ProvenanceActorRef,
    matterPolicy: MatterKernelPolicy,
    semanticExtractor: SemanticExtractor | undefined,
  ): Promise<void> {
    const effectiveLocality: MatterLocality = stricterLocality(
      run.effectiveLocality ?? 'standard',
      stricterLocality(matterPolicy.locality, vaultManifest.defaultLocality),
    );
    run.effectiveLocality = effectiveLocality;
    const allowedProvider = this.resolveAllowedProvider(effectiveLocality, run.requestedProviderId);
    const modelLocality: 'local' | 'cloud' = allowedProvider
      ? allowedProvider.capabilities.locality
      : 'local';

    const facts = run.factIds
      .map(id => this.kernel.getFact(id))
      .filter((f): f is Fact => f !== null);
    const norms = run.normIds
      .map(id => this.kernel.getNorm(id))
      .filter((n): n is Norm => n !== null);
    const clocks = run.clockIds
      .map(id => this.kernel.getClock(id))
      .filter((c): c is Clock => c !== null);

    const verifierPairs: Array<{ verifier: DeterministicVerifierManifest; output: VerifierCheckOutput }> = [];
    for (const outcome of run.verifierOutcomes) {
      const def = pack.deterministicVerifiers.find(v => v.id === outcome.verifierId);
      if (!def) continue;
      verifierPairs.push({
        verifier: {
          id: def.id,
          name: def.name,
          description: def.description,
          severity: def.severity,
          blocking: def.blocking,
          positionRelation: def.positionRelation,
          remediationGeneratorIds: def.remediationGeneratorIds,
        },
        output: {
          passed: outcome.passed,
          status: outcome.status,
          severity: outcome.severity,
          title: outcome.title,
          summary: outcome.summary,
          factIds: outcome.factIds,
          normIds: outcome.normIds,
          clockIds: outcome.clockIds,
          evidence: outcome.evidence,
        },
      });
    }

    const baseDir = processRunDir(run.matterId, run.runId);
    const sourceInputs = this.collectMatterSourceInputs(run.matterId, facts);
    const draftedActs: Act[] = [];
    run.draftedDeadlines = Object.fromEntries(clocks.map(c => [c.id, c.computedDeadline]));
    run.actClockIds = {};
    const findingLinksByVerifier = new Map<string, ReturnType<typeof actToRemediationLink>[]>();

    for (const genId of processDef.artifactGeneratorIds) {
      const generator = pack.artifactGenerators.find(g => g.id === genId);
      if (!generator) continue;
      const generated = await generator.generate({
        runId: run.runId,
        processId: processDef.id,
        lawPackId: pack.id,
        matterId: run.matterId,
        actor,
        matterPolicy,
        facts,
        norms,
        clocks,
        verifierResults: verifierPairs,
        workspace: this.workspace,
        provider: allowedProvider,
        semanticExtractor,
        inputs: run.inputs,
        now: this.clockNow(),
      });
      if (!generated) continue;

      const fileName = safeFileSegment(generated.fileName, `${generator.id}.md`);
      const desiredPath = `${baseDir}/remediations/${fileName}`;
      const written = this.writeImmutableArtifact(desiredPath, generated.content);

      const receipt = recordProvenanceReceipt(this.workspace, {
        matterId: run.matterId,
        artifactPath: written.artifactPath,
        artifactKind: generated.artifactKind,
        artifactBytes: written.bytes,
        sourceInputs,
        tool: `process:${processDef.id}:generator:${generator.id}`,
        ...(allowedProvider ? { providerId: allowedProvider.id } : {}),
        modelLocality,
        actor: actorRef,
        matterLocality: effectiveLocality,
      });

      const act = this.kernel.upsertAct({
        id: `act:${run.runId}:${generator.id}`,
        matterId: run.matterId,
        kind: generator.actKind,
        title: generated.title,
        preconditions: generated.preconditions ?? [
          {
            id: `pre:${generator.id}:actor_review`,
            description: 'Actor review or L3 policy clearance required before execution.',
            satisfied: false,
          },
        ],
        artifactPaths: [written.artifactPath],
        receiptHash: receipt.receiptHash,
        status: 'pending_approval',
      });
      draftedActs.push(act);
      run.actClockIds[act.id] = generated.clockIds ?? run.clockIds;

      const link = actToRemediationLink(act);
      for (const verifierId of generated.findingVerifierIds) {
        const list = findingLinksByVerifier.get(verifierId) ?? [];
        list.push(link);
        findingLinksByVerifier.set(verifierId, list);
      }
    }

    // Attach concrete candidate Remediation Act(s) to every matching finding in the matrix
    if (run.matrix && draftedActs.length > 0) {
      for (const finding of run.matrix.findings) {
        const linked = findingLinksByVerifier.get(finding.verifierId);
        if (linked && linked.length > 0) {
          finding.remediationActs = linked;
        }
      }
      // Persist an immutable remediated matrix snapshot (preserving original matrix receipts untouched)
      const remediatedPath = `${baseDir}/proof-gap-matrix-remediated.json`;
      const remediatedJson = `${JSON.stringify(run.matrix, null, 2)}\n`;
      const remediatedWrite = this.writeImmutableArtifact(remediatedPath, remediatedJson);
      recordProvenanceReceipt(this.workspace, {
        matterId: run.matterId,
        artifactPath: remediatedWrite.artifactPath,
        artifactKind: 'brief',
        artifactBytes: remediatedWrite.bytes,
        sourceInputs,
        tool: `process:${processDef.id}:draft_remediations`,
        modelLocality: 'local',
        actor: actorRef,
        matterLocality: effectiveLocality,
      });
    }

    run.remediationActIds = draftedActs.map(a => a.id);
    run.completedStages.push('draft_remediations');
    this.appendEvent(run, events, 'stage.completed', 'draft_remediations', {
      remediationActCount: draftedActs.length,
      remediationActIds: run.remediationActIds,
      artifactPaths: draftedActs.flatMap(a => a.artifactPaths),
    });
  }

  private verifierResultsForJudgment(run: ProcessRunRecord): VerifierResult[] {
    return run.verifierOutcomes.map(o => ({
      verifier: o.verifierId,
      passed: o.passed,
      severity: o.status === 'fail' ? 'error' : o.status === 'warn' ? 'warning' : 'info',
      message: clipKeepingDateGuidance(`${o.title}: ${o.summary}`, 600),
    }));
  }

  private syncMatrixActLinks(run: ProcessRunRecord, updatedActs: readonly Act[]): void {
    if (!run.matrix) return;
    const byId = new Map(updatedActs.map(a => [a.id, a]));
    for (const finding of run.matrix.findings) {
      finding.remediationActs = finding.remediationActs.map(link => {
        const updated = byId.get(link.actId);
        return updated ? actToRemediationLink(updated) : link;
      });
    }
  }

  /**
   * Evaluates gate policy. Returns `true` if paused at the L2 Actor gate,
   * or `false` if auto-executed at L3.
   */
  private executeGateOrAutoExecute(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    processDef: ProcessDefinition,
    vaultManifest: VaultManifest,
    matterPolicy: MatterKernelPolicy,
    actor: Actor,
    forceGate: boolean,
  ): boolean {
    const targets = run.remediationActIds
      .map(id => this.kernel.getAct(id))
      .filter((a): a is Act => a !== null);

    const evidence = this.assessEvidenceCompleteness(run, targets);
    const verifierPolicyPassed = evidence.verifierPolicyPassed;
    const vaultAutonomyCeiling = vaultManifest.autonomyCeiling;
    let pauseReason: GatePauseReason | undefined;
    let pauseRationale: string | undefined;

    const unconfirmedAmbiguousClocks = run.clockIds
      .map(id => this.kernel.getClock(id))
      .filter(
        (c): c is Clock =>
          c !== null &&
          c.status !== 'superseded' &&
          c.metadata?.['dateAmbiguous'] === true &&
          c.metadata?.['dateConfirmed'] !== true,
      );

    if (forceGate) {
      pauseReason = 'forced_gate';
    } else if (evidence.tamperedDrafts.length > 0) {
      pauseReason = 'draft_integrity_failed';
      pauseRationale = `Drafted artifact failed provenance receipt verification (${evidence.tamperedDrafts.join(', ')}); L3 auto-execution blocked.`;
    } else if (evidence.driftedEvidence.length > 0) {
      pauseReason = 'evidence_drifted';
      pauseRationale = `Source evidence changed after ingestion (${evidence.driftedEvidence.join(', ')}); L3 auto-execution blocked.`;
    } else if (evidence.staleDraftDates.length > 0) {
      pauseReason = 'draft_dates_changed';
      pauseRationale = `A deadline changed after the draft (${evidence.staleDraftDates.map(describeStaleDraftDate).join('; ')}); L3 auto-execution blocked.`;
    } else if (evidence.ingestionIssues.length > 0) {
      pauseReason = 'incomplete_evidence';
      pauseRationale = `Incomplete source ingestion (${evidence.ingestionIssues.map(i => `${i.path}:${i.kind}`).join(', ')}); L3 auto-execution blocked.`;
    } else if (unconfirmedAmbiguousClocks.length > 0) {
      pauseReason = 'verifier_policy_failed';
      pauseRationale = `Ambiguous numeric slash date(s) require explicit per-clock human confirmation (${unconfirmedAmbiguousClocks.map(c => `${c.id}=${String(c.metadata?.['ambiguousRawDate'] ?? c.computedDeadline)}`).join(', ')}); L3 auto-execution blocked.`;
    } else if (vaultAutonomyCeiling !== 'L3') {
      pauseReason = 'autonomy_ceiling_below_L3';
    } else if (!verifierPolicyPassed) {
      pauseReason = 'verifier_policy_failed';
      if (evidence.invalidNorms.length > 0) {
        pauseRationale = `Bound norm(s) failed verification or currency check (${evidence.invalidNorms.join(', ')}); L3 auto-execution blocked.`;
      }
    } else if (processDef.policy.allowAutoExecute === false) {
      pauseReason = 'process_requires_human_review';
      pauseRationale = `Process "${processDef.id}" requires L2 Safety Driver review (allowAutoExecute=false) even in L3 vaults.`;
    } else if (matterPolicy.interactionMode !== 'working') {
      pauseReason = 'matter_interaction_mode';
    }

    if (pauseReason) {
      run.status = 'awaiting_approval';
      run.gate = ProcessGateState.parse({
        status: 'pending',
        reason: pauseReason,
        vaultAutonomyCeiling,
        verifierPolicyPassed,
        matterInteractionMode: matterPolicy.interactionMode,
        pendingActIds: [...run.remediationActIds],
        ...(pauseRationale ? { rationale: pauseRationale } : {}),
      });
      this.appendEvent(run, events, 'gate.paused', 'gate_or_execute', {
        reason: pauseReason,
        vaultAutonomyCeiling,
        verifierPolicyPassed,
        matterInteractionMode: matterPolicy.interactionMode,
        pendingActIds: run.remediationActIds,
        ...(evidence.driftedEvidence.length > 0 ? { driftedEvidence: evidence.driftedEvidence } : {}),
        ...(evidence.tamperedDrafts.length > 0 ? { tamperedDrafts: evidence.tamperedDrafts } : {}),
        ...(evidence.ingestionIssues.length > 0 ? { ingestionIssues: evidence.ingestionIssues } : {}),
      });
      return true;
    }

    // Auto-execute at L3 (strictly when vault autonomyCeiling === 'L3' AND evidence.complete === true)
    const now = this.nowIso();
    const verifierResults = this.verifierResultsForJudgment(run);
    const executedActs: Act[] = [];
    const judgmentIds: string[] = [];

    if (targets.length === 0) {
      const completionActId = `act:${run.runId}:auto_complete`;
      const proposalId = `${run.runId}:${completionActId}`;
      const existingJudgment = this.findJudgmentByProposalId(proposalId, run.matterId);
      const judgment =
        existingJudgment ??
        this.kernel.recordJudgment({
          proposalId,
          runId: run.runId,
          matterId: run.matterId,
          taskClass: processDef.taskClass,
          verifierResults,
          decidedByActorId: actor.id,
          autonomyLevel: 'L3',
          outcome: 'accepted_as_is',
          diffSummary: 'Auto-executed under L3 vault policy with passing deterministic verifiers.',
          artifactPath: run.matrix?.matrixArtifactPath,
          receiptHash: run.matrix?.matrixReceiptHash,
        });
      const completionAct = this.kernel.upsertAct({
        id: completionActId,
        matterId: run.matterId,
        kind: 'process_clearance',
        title: `${processDef.name} — L3 Automated Clearance`,
        preconditions: [
          {
            id: 'pre:l3_policy',
            description: 'Vault autonomyCeiling >= L3 and all deterministic verifiers passed.',
            satisfied: true,
            verifiedBy: actor.id,
          },
        ],
        artifactPaths: run.matrix ? [run.matrix.matrixArtifactPath, run.matrix.matrixMarkdownPath] : [],
        receiptHash: run.matrix?.matrixReceiptHash,
        status: 'executed',
        executedByActorId: actor.id,
        disengagementRef: judgment.id,
        executedAt: existingJudgment?.createdAt ?? now,
      });
      if (!run.remediationActIds.includes(completionAct.id)) {
        run.remediationActIds.push(completionAct.id);
      }
      executedActs.push(completionAct);
      judgmentIds.push(judgment.id);
    } else {
      for (const act of targets) {
        const proposalId = `${run.runId}:${act.id}`;
        const existingJudgment = this.findJudgmentByProposalId(proposalId, run.matterId);
        const judgment =
          existingJudgment ??
          this.kernel.recordJudgment({
            proposalId,
            runId: run.runId,
            matterId: run.matterId,
            taskClass: processDef.taskClass,
            verifierResults,
            decidedByActorId: actor.id,
            autonomyLevel: 'L3',
            outcome: 'accepted_as_is',
            diffSummary: `Auto-executed ${act.kind} under L3 vault policy.`,
            artifactPath: act.artifactPaths[0],
            receiptHash: act.receiptHash,
          });
        const updated =
          act.status === 'executed' && act.disengagementRef === judgment.id
            ? act
            : this.kernel.upsertAct({
                ...act,
                status: 'executed',
                executedByActorId: actor.id,
                disengagementRef: judgment.id,
                executedAt: existingJudgment?.createdAt ?? now,
                preconditions: act.preconditions.map(p => ({ ...p, satisfied: true, verifiedBy: actor.id })),
              });
        executedActs.push(updated);
        judgmentIds.push(judgment.id);
      }
    }

    this.syncMatrixActLinks(run, executedActs);
    run.judgmentIds = [...new Set([...run.judgmentIds, ...judgmentIds])];
    run.gate = ProcessGateState.parse({
      status: 'auto_executed',
      vaultAutonomyCeiling,
      verifierPolicyPassed,
      matterInteractionMode: matterPolicy.interactionMode,
      pendingActIds: [],
      decidedByActorId: actor.id,
      decision: 'auto_execute',
      judgmentIds,
      decidedAt: now,
      rationale: 'Vault autonomyCeiling=L3 and deterministic verifier policy passed.',
    });
    run.completedStages.push('gate_or_execute');
    run.status = 'completed';
    run.completedAt = now;

    this.appendEvent(run, events, 'run.auto_executed', 'gate_or_execute', {
      actorId: actor.id,
      executedActIds: executedActs.map(a => a.id),
      judgmentIds,
    });
    this.appendEvent(run, events, 'stage.completed', 'gate_or_execute', {
      outcome: 'auto_executed',
    });
    this.appendEvent(run, events, 'run.completed', 'gate_or_execute', {
      executedActIds: executedActs.map(a => a.id),
      judgmentIds,
    });
    return false;
  }

  /**
   * Returns the date that an Actor confirmed on an earlier run. The confirmation applies only while
   * the source file and the extracted date are the same. Otherwise the date needs a new confirmation.
   */
  private confirmedClockDate(
    produced: UpsertClockInput,
    digests: Readonly<Record<string, string>>,
  ): { computedDeadline: string; metadata: Record<string, unknown> } | null {
    const prior = produced.id ? this.kernel.getClock(produced.id) : null;
    const meta = prior?.metadata;
    if (!prior || meta?.['dateConfirmed'] !== true) return null;
    const sourceSha = produced.sourceRef ? digests[produced.sourceRef.uri] : undefined;
    if (!sourceSha || meta['confirmedSourceSha256'] !== sourceSha) return null;
    if (meta['extractedDeadline'] !== produced.computedDeadline) return null;
    const kept: Record<string, unknown> = {};
    for (const key of CLOCK_CONFIRMATION_KEYS) if (meta[key] !== undefined) kept[key] = meta[key];
    return { computedDeadline: prior.computedDeadline, metadata: kept };
  }

  /**
   * Records one Actor decision on one finding or one Clock, as a Judgment in the Disengagement Ledger.
   * It does not decide the L2 gate. An Actor can change a decision: the ledger keeps the last
   * decision, and the event log of the run keeps all of them.
   */
  decideItem(input: DecideItemInput): DecideItemResult {
    const safeRunId = KernelEntityId.parse(input.runId);
    if (ACTIVE_RUN_KEYS.has(`${this.workspace.root}:${safeRunId}`)) {
      throw new Error(`Process run "${safeRunId}" is currently executing; retry when it stops.`);
    }
    const crossLock = acquireCrossProcessLockSync(this.workspace.root, safeRunId, 'approveGate');
    try {
      this.syncKernelSafely();
      const loaded = this.loadRun(safeRunId, input.matterId ? this.resolveMatterId(input.matterId) : undefined);
      if (!loaded) throw new Error(`Process run "${input.runId}" not found.`);
      const { run, events } = loaded;
      const { actor } = this.authorizeDecision(run.matterId, input.actor);
      if (!run.matrix || !['awaiting_approval', 'completed', 'rejected'].includes(run.status)) {
        throw new Error(`Process run "${run.runId}" is in status "${run.status}" and has no items to decide.`);
      }

      const isFinding = input.targetKind === 'finding';
      const finding = isFinding ? run.matrix.findings.find(f => f.id === input.targetId) : undefined;
      const clock =
        !isFinding && run.clockIds.includes(input.targetId) ? this.kernel.getClock(input.targetId) : null;
      if (isFinding ? !finding : !clock) {
        throw new Error(`${isFinding ? 'Finding' : 'Clock'} "${input.targetId}" is not in process run "${run.runId}".`);
      }

      // Validate the complete decision before any write.
      const editedSummary = input.editedSummary?.trim();
      let correctedDeadline: string | undefined;
      if (input.decision === 'edit') {
        if (finding && !editedSummary) {
          throw new Error('Decision "edit" on a finding requires editedSummary.');
        }
        if (clock) {
          const parsedCorrection = parseDateWithAmbiguity(input.correctedDeadline ?? '');
          if (!parsedCorrection) {
            throw new Error('Decision "edit" on a Clock requires correctedDeadline as a valid date (YYYY-MM-DD).');
          }
          if (parsedCorrection.ambiguous) {
            throw new Error(
              `Corrected deadline "${input.correctedDeadline}" is an ambiguous numeric slash date (could be ${parsedCorrection.candidates[0]} or ${parsedCorrection.candidates[1]}). Enter an unambiguous date in YYYY-MM-DD format.`,
            );
          }
          correctedDeadline = parsedCorrection.iso;
          if (correctedDeadline === clock.computedDeadline) {
            throw new Error(`The corrected date is the same as the current date (${correctedDeadline}). Confirm it instead.`);
          }
        }
      }
      if (finding && input.decision === 'approve') {
        const coverage = findingCoverage(finding);
        if (coverage === 'not_run' || coverage === 'error') {
          throw new Error(
            `The check for "${finding.title}" did not run, so there is no result to approve. Record your own assessment, or run the process again.`,
          );
        }
      }
      if (clock && clock.status === 'superseded' && clock.metadata?.['dateRejected'] !== true) {
        throw new Error(`Clock "${clock.id}" was replaced by a later run. Decide it on the latest run.`);
      }
      const drifted = input.decision === 'reject' ? [] : this.detectEvidenceDrift(run);
      if (drifted.length > 0 && input.acknowledgeDrift !== true) {
        throw new Error(
          `Source evidence drifted since ingestion (${drifted.join(', ')}). Re-run the process on current evidence, or pass acknowledgeDrift: true to explicitly proceed.`,
        );
      }

      const now = this.nowIso();
      // To confirm a date that differs from the proposal of this run does not accept the proposal.
      const keepsCorrection =
        clock !== null && input.decision === 'approve' && clock.computedDeadline !== this.proposedDeadline(run, clock);
      const replaced = keepsCorrection
        ? run.itemDecisions.find(d => d.targetKind === 'clock' && d.targetId === clock.id)
        : undefined;
      if (keepsCorrection) correctedDeadline = clock.computedDeadline;
      const outcome: JudgmentOutcome =
        input.decision === 'reject'
          ? 'rejected'
          : input.decision === 'edit' || keepsCorrection
            ? 'edited'
            : 'accepted_as_is';
      const disengagementCategory =
        outcome === 'accepted_as_is'
          ? undefined
          : (input.disengagementCategory ?? replaced?.disengagementCategory ?? 'factual_error');
      const rationale = input.rationale?.trim() || replaced?.rationale;

      const subject = finding
        ? `Finding "${finding.title}"`
        : `Clock "${clock!.triggerEvent}" (${clock!.computedDeadline})`;
      const change = editedSummary && input.decision === 'edit'
        ? ` Corrected assessment: ${editedSummary}`
        : correctedDeadline
          ? ` Corrected date: ${correctedDeadline}.`
          : '';
      const driftNote = drifted.length > 0 ? ` [Actor acknowledged source evidence drift: ${drifted.join(', ')}]` : '';

      const rawProposalId = `${run.runId}:${input.targetId}`;
      const proposalId =
        rawProposalId.length <= 160
          ? rawProposalId
          : `${run.runId}:${input.targetKind}:${createHash('sha256').update(input.targetId, 'utf8').digest('hex').slice(0, 32)}`;
      // The same Judgment id is used again, so a changed decision or a retry never counts two times.
      const previous = this.findJudgmentByProposalId(proposalId, run.matterId);
      const judgment = this.kernel.recordJudgment({
        ...(previous ? { id: previous.id } : {}),
        proposalId,
        runId: run.runId,
        matterId: run.matterId,
        taskClass: run.taskClass,
        verifierResults: this.verifierResultsForJudgment(run),
        decidedByActorId: actor.id,
        autonomyLevel: 'L2',
        outcome,
        ...(disengagementCategory ? { disengagementCategory } : {}),
        diffSummary: clipText(
          `${subject}: ${outcome.replaceAll('_', ' ')} by ${actor.name}.${change}${rationale ? ` Rationale: ${rationale}` : ''}${driftNote}`,
          4000,
        ),
        artifactPath: run.matrix.matrixArtifactPath,
        receiptHash: run.matrix.matrixReceiptHash,
      });

      let updatedClock: Clock | undefined;
      if (clock) {
        const confirmed = input.decision !== 'reject';
        const meta: Record<string, unknown> = { ...(clock.metadata ?? {}) };
        const extractedDeadline =
          typeof meta['extractedDeadline'] === 'string' ? meta['extractedDeadline'] : clock.computedDeadline;
        for (const key of CLOCK_CONFIRMATION_KEYS) delete meta[key];
        const sourceSha = clock.sourceRef ? run.sourceFileDigests[clock.sourceRef.uri] : undefined;
        updatedClock = this.kernel.upsertClock({
          ...clock,
          computedDeadline: correctedDeadline ?? clock.computedDeadline,
          // A rejected date leaves the open docket. A later run proposes it again.
          status: !confirmed ? 'superseded' : clock.status === 'superseded' ? 'open' : clock.status,
          metadata: {
            ...meta,
            extractedDeadline,
            dateConfirmed: confirmed,
            requiresDateConfirmation: !confirmed,
            ...(confirmed
              ? {
                  dateConfirmedByActorId: actor.id,
                  dateConfirmedAt: now,
                  ...(meta['dateAmbiguous'] === true ? { dateAmbiguityResolved: true } : {}),
                  ...(sourceSha ? { confirmedSourceSha256: sourceSha } : {}),
                }
              : { dateRejected: true }),
          },
        });
      }

      const decision = ProcessItemDecision.parse({
        targetKind: input.targetKind,
        targetId: input.targetId,
        decision: input.decision,
        outcome,
        judgmentId: judgment.id,
        actorId: actor.id,
        decidedAt: now,
        ...(disengagementCategory ? { disengagementCategory } : {}),
        ...(rationale ? { rationale } : {}),
        ...(finding && input.decision === 'edit' ? { editedSummary } : {}),
        ...(correctedDeadline ? { correctedDeadline } : {}),
      });
      run.itemDecisions = [
        ...run.itemDecisions.filter(d => d.targetKind !== input.targetKind || d.targetId !== input.targetId),
        decision,
      ];
      run.judgmentIds = [...new Set([...run.judgmentIds, judgment.id])];
      this.appendEvent(run, events, 'item.decided', undefined, {
        ...decision,
        ...(drifted.length > 0 ? { acknowledgedDrift: drifted } : {}),
      });
      return { run, decision, judgment, ...(updatedClock ? { clock: updatedClock } : {}) };
    } finally {
      releaseCrossProcessLock(crossLock);
    }
  }

  /**
   * Resumes a paused L2 Actor approval gate (`approve` | `edit` | `reject`),
   * automatically recording a named Actor Judgment & Disengagement entry in `@counsel-os/kernel`.
   */
  approveGate(input: ApproveGateInput): ApproveGateResult {
    const safeRunId = KernelEntityId.parse(input.runId);
    if (ACTIVE_RUN_KEYS.has(`${this.workspace.root}:${safeRunId}`)) {
      throw new Error(`Process run "${safeRunId}" is currently executing; retry once paused.`);
    }

    const crossLock = acquireCrossProcessLockSync(this.workspace.root, safeRunId, 'approveGate');
    try {
      // Reload kernel index from disk inside the cross-process lock so CLI and Daemon
      // always observe each other's latest gate decisions and act statuses.
      this.syncKernelSafely();

      const canonicalMatterId = input.matterId ? this.resolveMatterId(input.matterId) : undefined;
      const loaded = this.loadRun(safeRunId, canonicalMatterId);
      if (!loaded) {
        throw new Error(`Process run "${input.runId}" not found.`);
      }
      const { run, events } = loaded;
      const { actor, effectiveLocality: baseEffectiveLocality } = this.authorizeDecision(run.matterId, input.actor);
      const effectiveLocality = stricterLocality(run.effectiveLocality ?? 'standard', baseEffectiveLocality);
      run.effectiveLocality = effectiveLocality;
      if (run.status !== 'awaiting_approval' || !run.gate) {
        throw new Error(
          `Process run "${run.runId}" is in status "${run.status}" and cannot be decided at an L2 approval gate.`,
        );
      }

      const currentPendingIds = [...run.gate.pendingActIds];

      // Strict actId & matter ownership validation BEFORE any disk or kernel writes.
      let targetIds: string[];
      if (input.actId !== undefined) {
        if (!currentPendingIds.includes(input.actId)) {
          throw new Error(
            `Act "${input.actId}" is not pending approval for process run "${run.runId}" (pending: ${currentPendingIds.join(', ') || 'none'}).`,
          );
        }
        targetIds = [input.actId];
      } else {
        targetIds = [...currentPendingIds];
      }

      const hasEditedParam = input.editedContent !== undefined;
      if (input.decision === 'reject' && hasEditedParam) {
        throw new Error('editedContent cannot be supplied with decision "reject".');
      }
      if (input.decision === 'edit') {
        if (typeof input.editedContent !== 'string' || input.editedContent.trim().length === 0) {
          throw new Error('Decision "edit" requires non-empty editedContent.');
        }
      } else if (hasEditedParam && input.editedContent!.trim().length === 0) {
        throw new Error('editedContent must be non-empty when supplied.');
      }

      if ((input.decision === 'edit' || hasEditedParam) && targetIds.length === 0) {
        throw new Error(
          `Cannot apply "${input.decision}" with editedContent: process run "${run.runId}" has no pending remediation acts to edit.`,
        );
      }

      if ((input.decision === 'edit' || hasEditedParam) && targetIds.length > 1) {
        throw new Error(
          `Multiple acts are pending (${targetIds.join(', ')}); specify actId when supplying editedContent.`,
        );
      }

      const targetActs: Act[] = [];
      const existingJudgmentsByActId = new Map<string, JudgmentRecord>();
      for (const id of targetIds) {
        const act = this.kernel.getAct(id);
        if (!act) {
          throw new Error(`Pending act "${id}" not found in kernel store for process run "${run.runId}".`);
        }
        if (act.matterId !== run.matterId) {
          throw new Error(
            `Act "${id}" belongs to matter "${act.matterId}", not process run matter "${run.matterId}".`,
          );
        }
        const existingJudgment = this.findJudgmentByProposalId(`${run.runId}:${act.id}`, run.matterId);
        if (existingJudgment) {
          existingJudgmentsByActId.set(act.id, existingJudgment);
        }
        if (act.status !== 'pending_approval') {
          const isRecoverableInterruptedDecision =
            existingJudgment !== null && (act.status === 'executed' || act.status === 'rejected');
          if (!isRecoverableInterruptedDecision) {
            throw new Error(
              `Act "${id}" is in status "${act.status}" and is no longer pending approval.`,
            );
          }
          if (!isDecisionCompatibleWithOutcome(input.decision, hasEditedParam, existingJudgment.outcome)) {
            throw new Error(
              `Act "${id}" was already committed with outcome "${existingJudgment.outcome}" during an interrupted gate decision and cannot be decided as "${input.decision}". Retry with the matching decision to finalize run state.`,
            );
          }
        }
        targetActs.push(act);
      }

      // Reject text edits to binary/non-text artifacts (e.g. .docx, .pdf) — never corrupt OOXML or drop editedContent.
      if (input.decision === 'edit' || hasEditedParam) {
        const targetAct = targetActs[0]!;
        const firstPath = targetAct.artifactPaths[0];
        if (!firstPath) {
          throw new Error(`Act "${targetAct.id}" has no editable artifact path.`);
        }
        if (!WorkspaceStore.isTextFile(firstPath)) {
          throw new Error(
            `Cannot apply plain-text editedContent to binary/non-text artifact "${firstPath}". Use the document redline pipeline for binary formats or reject the draft.`,
          );
        }
      }

      // Unified evidence-completeness & draft-integrity check before approving/editing.
      const evidence = this.assessEvidenceCompleteness(run, targetActs);
      if (input.decision !== 'reject') {
        if (evidence.tamperedDrafts.length > 0) {
          throw new Error(
            `Drafted artifact failed provenance receipt verification (${evidence.tamperedDrafts.join(', ')}). Refusing to ${input.decision} a modified or unverified draft; re-run the process or reject this gate.`,
          );
        }
        if (evidence.driftedEvidence.length > 0 && input.acknowledgeDrift !== true) {
          throw new Error(
            `Source evidence drifted since ingestion (${evidence.driftedEvidence.join(', ')}). Re-run the process on current evidence, reject the stale gate, or pass acknowledgeDrift: true to explicitly proceed.`,
          );
        }
        // An edit can remove the old date. A decision that an interruption already recorded must finish.
        const stale = evidence.staleDraftDates.filter(
          s =>
            !existingJudgmentsByActId.has(s.actId) &&
            (input.editedContent === undefined || input.editedContent.includes(s.draftedDeadline)),
        );
        if (stale.length > 0) {
          throw new Error(
            `The draft has a deadline that changed after the draft (${stale.map(describeStaleDraftDate).join('; ')}). Run the process again for a new draft, edit the draft to remove the old date, or reject it.`,
          );
        }
      }

      const actorRef: ProvenanceActorRef = {
        id: actor.id,
        name: actor.name,
        kind: actor.kind,
        ...(actor.capacity ? { capacity: actor.capacity } : {}),
        ...(actor.jurisdiction ? { jurisdiction: actor.jurisdiction } : {}),
      };

      const verifierResults = this.verifierResultsForJudgment(run);
      const now = this.nowIso();

      // Determine whether edits were supplied
      let originalDraftText: string | undefined;
      if (
        targetActs.length === 1 &&
        targetActs[0]!.artifactPaths[0] &&
        this.workspace.exists(targetActs[0]!.artifactPaths[0]!) &&
        WorkspaceStore.isTextFile(targetActs[0]!.artifactPaths[0]!)
      ) {
        originalDraftText = this.workspace.readText(targetActs[0]!.artifactPaths[0]!);
      }

      const hasEditedModification =
        input.decision === 'edit' ||
        (input.decision === 'approve' &&
          typeof input.editedContent === 'string' &&
          (originalDraftText === undefined || input.editedContent !== originalDraftText));

      const outcome: JudgmentOutcome =
        input.decision === 'reject'
          ? 'rejected'
          : hasEditedModification
            ? 'edited'
            : 'accepted_as_is';

      const disengagementCategory: DisengagementCategory | undefined =
        outcome === 'accepted_as_is'
          ? undefined
          : input.disengagementCategory ?? (outcome === 'edited' ? 'drafting_style' : 'substantive_law');

      const driftNote =
        input.decision !== 'reject' && evidence.driftedEvidence.length > 0 && input.acknowledgeDrift === true
          ? ` [Actor acknowledged source evidence drift: ${evidence.driftedEvidence.join(', ')}]`
          : '';

      const judgments: JudgmentRecord[] = [];
      const executedActs: Act[] = [];
      const rejectedActs: Act[] = [];

      if (targetActs.length === 0) {
        // No drafted remediation acts (e.g., review-only clearance gate paused in L2 vault)
        const clearanceActId = `act:${run.runId}:gate_decision`;
        const proposalId = `${run.runId}:${clearanceActId}`;
        const existingJudgment = this.findJudgmentByProposalId(proposalId, run.matterId);
        if (
          existingJudgment &&
          !isDecisionCompatibleWithOutcome(input.decision, hasEditedModification, existingJudgment.outcome)
        ) {
          throw new Error(
            `Gate clearance "${clearanceActId}" was already committed with outcome "${existingJudgment.outcome}" during an interrupted decision and cannot be changed to "${input.decision}".`,
          );
        }
        const effectiveOutcome = existingJudgment?.outcome ?? outcome;
        const baseDiff =
          input.diffSummary ?? input.rationale ?? `Actor ${actor.name} decided "${input.decision}" at L2 gate.`;
        const judgment =
          existingJudgment ??
          this.kernel.recordJudgment({
            proposalId,
            runId: run.runId,
            matterId: run.matterId,
            taskClass: run.taskClass,
            verifierResults,
            decidedByActorId: actor.id,
            autonomyLevel: 'L2',
            outcome: effectiveOutcome,
            ...(disengagementCategory ? { disengagementCategory } : {}),
            diffSummary: `${baseDiff}${driftNote}`,
            artifactPath: run.matrix?.matrixArtifactPath,
            receiptHash: run.matrix?.matrixReceiptHash,
          });
        const finalizedAct = this.kernel.upsertAct({
          id: clearanceActId,
          matterId: run.matterId,
          kind: 'process_gate_decision',
          title: `${run.processId} — Actor Gate Decision (${effectiveOutcome})`,
          artifactPaths: run.matrix ? [run.matrix.matrixArtifactPath, run.matrix.matrixMarkdownPath] : [],
          receiptHash: run.matrix?.matrixReceiptHash,
          status: effectiveOutcome === 'rejected' ? 'rejected' : 'executed',
          executedByActorId: existingJudgment?.decidedByActorId ?? actor.id,
          disengagementRef: judgment.id,
          ...(effectiveOutcome !== 'rejected' ? { executedAt: existingJudgment?.createdAt ?? now } : {}),
        });
        run.remediationActIds = [...new Set([...run.remediationActIds, finalizedAct.id])];
        judgments.push(judgment);
        if (effectiveOutcome === 'rejected') rejectedActs.push(finalizedAct);
        else executedActs.push(finalizedAct);
      } else {
        for (let i = 0; i < targetActs.length; i++) {
          const act = targetActs[i]!;
          const proposalId = `${run.runId}:${act.id}`;
          const existingJudgment =
            existingJudgmentsByActId.get(act.id) ??
            this.findJudgmentByProposalId(proposalId, run.matterId);

          if (existingJudgment) {
            if (!isDecisionCompatibleWithOutcome(input.decision, hasEditedModification, existingJudgment.outcome)) {
              throw new Error(
                `Act "${act.id}" was already committed with outcome "${existingJudgment.outcome}" during an interrupted gate decision and cannot be decided as "${input.decision}".`,
              );
            }
            judgments.push(existingJudgment);
            const expectedStatus = existingJudgment.outcome === 'rejected' ? 'rejected' : 'executed';
            const mergedArtifactPaths =
              existingJudgment.artifactPath && !act.artifactPaths.includes(existingJudgment.artifactPath)
                ? [...act.artifactPaths, existingJudgment.artifactPath]
                : act.artifactPaths;
            const reconciledAct =
              act.status === expectedStatus && act.disengagementRef === existingJudgment.id
                ? act
                : this.kernel.upsertAct({
                    ...act,
                    artifactPaths: mergedArtifactPaths,
                    ...(existingJudgment.receiptHash ? { receiptHash: existingJudgment.receiptHash } : {}),
                    status: expectedStatus,
                    executedByActorId: existingJudgment.decidedByActorId,
                    disengagementRef: existingJudgment.id,
                    ...(expectedStatus === 'executed'
                      ? {
                          executedAt: act.executedAt ?? existingJudgment.createdAt,
                          preconditions: act.preconditions.map(p => ({
                            ...p,
                            satisfied: true,
                            verifiedBy: existingJudgment.decidedByActorId,
                          })),
                        }
                      : {}),
                  });
            if (expectedStatus === 'rejected') rejectedActs.push(reconciledAct);
            else executedActs.push(reconciledAct);
            continue;
          }

          let finalArtifactPath = act.artifactPaths[0];
          let finalReceiptHash = act.receiptHash;
          let finalArtifactPaths = [...act.artifactPaths];
          let computedDiffSummary = input.diffSummary ?? input.rationale;

          // If edited content was provided, write an immutable edited revision so original draft's receipt stays verified.
          if (outcome === 'edited' && typeof input.editedContent === 'string' && finalArtifactPath && i === 0) {
            const priorText =
              this.workspace.exists(finalArtifactPath) && WorkspaceStore.isTextFile(finalArtifactPath)
                ? this.workspace.readText(finalArtifactPath)
                : '';
            const editedWrite = this.writeImmutableArtifact(withEditedSuffix(finalArtifactPath), input.editedContent);
            const sourceInputs = this.workspace.exists(finalArtifactPath)
              ? [{ path: finalArtifactPath, bytes: this.workspace.readBytes(finalArtifactPath) }]
              : [];
            const editedReceipt = recordProvenanceReceipt(this.workspace, {
              matterId: run.matterId,
              artifactPath: editedWrite.artifactPath,
              artifactKind: 'memo',
              artifactBytes: editedWrite.bytes,
              sourceInputs,
              tool: `process:${run.processId}:l2_actor_edit`,
              modelLocality: 'local',
              actor: actorRef,
              matterLocality: effectiveLocality,
            });
            finalArtifactPath = editedWrite.artifactPath;
            finalReceiptHash = editedReceipt.receiptHash;
            finalArtifactPaths = [...new Set([...finalArtifactPaths, editedWrite.artifactPath])];
            computedDiffSummary =
              computedDiffSummary ?? summarizeTextDiff(priorText, input.editedContent);
          }

          const baseDiff =
            computedDiffSummary ??
            `Actor ${actor.name} ${outcome === 'accepted_as_is' ? 'approved as-is' : outcome} remediation act ${act.id}.`;

          const judgment = this.kernel.recordJudgment({
            proposalId,
            runId: run.runId,
            matterId: run.matterId,
            taskClass: run.taskClass,
            verifierResults,
            decidedByActorId: actor.id,
            autonomyLevel: 'L2',
            outcome,
            ...(disengagementCategory ? { disengagementCategory } : {}),
            diffSummary: `${baseDiff}${driftNote}`,
            ...(finalArtifactPath ? { artifactPath: finalArtifactPath } : {}),
            ...(finalReceiptHash ? { receiptHash: finalReceiptHash } : {}),
          });
          judgments.push(judgment);

          // If edited, also record a linked ProvenanceReceipt referencing disengagementRef when an edited artifact was written
          if (
            outcome === 'edited' &&
            finalArtifactPath &&
            finalArtifactPath !== act.artifactPaths[0] &&
            this.workspace.exists(finalArtifactPath)
          ) {
            const linkedReceipt = recordProvenanceReceipt(this.workspace, {
              matterId: run.matterId,
              artifactPath: finalArtifactPath,
              artifactKind: 'memo',
              artifactBytes: this.workspace.readBytes(finalArtifactPath),
              tool: `process:${run.processId}:l2_disengagement_seal`,
              modelLocality: 'local',
              actor: actorRef,
              disengagementRef: judgment.id,
              matterLocality: effectiveLocality,
            });
            finalReceiptHash = linkedReceipt.receiptHash;
          }

          if (outcome === 'rejected') {
            const updated = this.kernel.upsertAct({
              ...act,
              status: 'rejected',
              executedByActorId: actor.id,
              disengagementRef: judgment.id,
            });
            rejectedActs.push(updated);
          } else {
            const updated = this.kernel.upsertAct({
              ...act,
              artifactPaths: finalArtifactPaths,
              ...(finalReceiptHash ? { receiptHash: finalReceiptHash } : {}),
              status: 'executed',
              executedByActorId: actor.id,
              disengagementRef: judgment.id,
              executedAt: now,
              preconditions: act.preconditions.map(p => ({ ...p, satisfied: true, verifiedBy: actor.id })),
            });
            executedActs.push(updated);
          }
        }
      }

      this.syncMatrixActLinks(run, [...executedActs, ...rejectedActs]);
      const decidedIds = new Set(targetIds);
      const remainingPendingIds = currentPendingIds.filter(id => !decidedIds.has(id));
      const judgmentIds = judgments.map(j => j.id);
      const allGateJudgmentIds = [...new Set([...run.gate.judgmentIds, ...judgmentIds])];
      run.judgmentIds = [...new Set([...run.judgmentIds, ...judgmentIds])];

      if (remainingPendingIds.length > 0) {
        // Partial gate decision: keep run awaiting_approval until every pending act is decided.
        run.gate = ProcessGateState.parse({
          status: 'pending',
          ...(run.gate.reason ? { reason: run.gate.reason } : {}),
          vaultAutonomyCeiling: run.gate.vaultAutonomyCeiling,
          verifierPolicyPassed: run.gate.verifierPolicyPassed,
          matterInteractionMode: run.gate.matterInteractionMode,
          pendingActIds: remainingPendingIds,
          decidedByActorId: actor.id,
          decision: input.decision,
          judgmentIds: allGateJudgmentIds,
          decidedAt: now,
          ...(input.rationale ? { rationale: input.rationale } : {}),
        });
        run.status = 'awaiting_approval';

        this.appendEvent(run, events, 'gate.decided', 'gate_or_execute', {
          actorId: actor.id,
          actorName: actor.name,
          decision: input.decision,
          outcome,
          ...(disengagementCategory ? { disengagementCategory } : {}),
          ...(driftNote ? { acknowledgedDrift: evidence.driftedEvidence } : {}),
          judgmentIds,
          executedActIds: executedActs.map(a => a.id),
          rejectedActIds: rejectedActs.map(a => a.id),
          remainingPendingActIds: remainingPendingIds,
        });

        return {
          run,
          events,
          outcome,
          actor,
          judgments,
          executedActs,
          rejectedActs,
        };
      }

      // All pending acts decided: determine aggregate final disposition across all run acts & judgments.
      const allRunActs = run.remediationActIds
        .map(id => this.kernel.getAct(id))
        .filter((a): a is Act => a !== null);
      const totalExecuted = allRunActs.filter(a => a.status === 'executed').length;
      const totalRejected = allRunActs.filter(a => a.status === 'rejected').length;
      const allGateJudgments = allGateJudgmentIds
        .map(id => this.kernel.getJudgment(id))
        .filter((j): j is JudgmentRecord => j !== null);
      const anyEdited = allGateJudgments.some(j => j.outcome === 'edited');

      let finalGateStatus: ProcessGateState['status'];
      let finalRunStatus: ProcessRunStatus;
      let finalStageOutcome: string;
      if (totalExecuted === 0 && totalRejected > 0) {
        finalGateStatus = 'rejected';
        finalRunStatus = 'rejected';
        finalStageOutcome = 'rejected';
      } else if (totalExecuted > 0 && totalRejected > 0) {
        finalGateStatus = 'partially_approved';
        finalRunStatus = 'completed';
        finalStageOutcome = 'partially_approved';
      } else if (anyEdited) {
        finalGateStatus = 'edited';
        finalRunStatus = 'completed';
        finalStageOutcome = 'edited';
      } else {
        finalGateStatus = 'approved';
        finalRunStatus = 'completed';
        finalStageOutcome = 'accepted_as_is';
      }

      run.gate = ProcessGateState.parse({
        status: finalGateStatus,
        ...(run.gate.reason ? { reason: run.gate.reason } : {}),
        vaultAutonomyCeiling: run.gate.vaultAutonomyCeiling,
        verifierPolicyPassed: run.gate.verifierPolicyPassed,
        matterInteractionMode: run.gate.matterInteractionMode,
        pendingActIds: [],
        decidedByActorId: actor.id,
        decision: input.decision,
        judgmentIds: allGateJudgmentIds,
        decidedAt: now,
        ...(input.rationale ? { rationale: input.rationale } : {}),
      });

      if (!run.completedStages.includes('gate_or_execute')) {
        run.completedStages.push('gate_or_execute');
      }
      run.status = finalRunStatus;
      run.completedAt = now;

      this.appendEvent(run, events, 'gate.decided', 'gate_or_execute', {
        actorId: actor.id,
        actorName: actor.name,
        decision: input.decision,
        outcome,
        ...(disengagementCategory ? { disengagementCategory } : {}),
        ...(driftNote ? { acknowledgedDrift: evidence.driftedEvidence } : {}),
        judgmentIds,
        executedActIds: executedActs.map(a => a.id),
        rejectedActIds: rejectedActs.map(a => a.id),
        remainingPendingActIds: [],
      });
      this.appendEvent(run, events, 'stage.completed', 'gate_or_execute', {
        outcome: finalStageOutcome,
      });
      this.appendEvent(
        run,
        events,
        finalRunStatus === 'rejected' ? 'run.rejected' : 'run.completed',
        'gate_or_execute',
        {
          actorId: actor.id,
          judgmentIds: allGateJudgmentIds,
          executedActIds: allRunActs.filter(a => a.status === 'executed').map(a => a.id),
          rejectedActIds: allRunActs.filter(a => a.status === 'rejected').map(a => a.id),
        },
      );

      return {
        run,
        events,
        outcome,
        actor,
        judgments,
        executedActs,
        rejectedActs,
      };
    } finally {
      releaseCrossProcessLock(crossLock);
    }
  }
}

/**
 * Convenience helper to construct a `LawPackRegistry` + `PartnerConnectorRegistry`
 * from arrays of LawPacks and PartnerConnector plugins.
 */
export function createProcessRegistries(opts: {
  lawPacks?: readonly LawPack[];
  partnerConnectors?: readonly PartnerConnectorPlugin[];
  includeBuiltinPartnerManifests?: boolean;
} = {}): {
  lawPacks: LawPackRegistry;
  partnerConnectors: PartnerConnectorRegistry;
} {
  const lawPacks = new LawPackRegistry();
  const partnerConnectors = new PartnerConnectorRegistry({
    includeBuiltins: opts.includeBuiltinPartnerManifests ?? true,
  });
  for (const plugin of opts.partnerConnectors ?? []) {
    partnerConnectors.registerPlugin(plugin);
  }
  for (const pack of opts.lawPacks ?? []) {
    lawPacks.register(pack);
    for (const ns of pack.normSources) {
      if (ns.connectorManifest && !partnerConnectors.getManifest(ns.connectorManifest.id)) {
        partnerConnectors.registerManifest(ns.connectorManifest);
      }
    }
  }
  return { lawPacks, partnerConnectors };
}
