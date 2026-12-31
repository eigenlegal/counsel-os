import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { z } from 'zod';
import {
  AutonomyCeiling,
  MatterLocality,
  type VaultManifest,
} from '@counsel-os/contracts';
import { extractDocument } from '@counsel-os/documents';
import {
  actorRefFromVaultManifest,
  computeFactSha256,
  DisengagementCategory,
  KernelEntityId,
  KernelMatterId,
  KernelStore,
  type Act,
  type Actor,
  type Clock,
  type Fact,
  type JudgmentOutcome,
  type JudgmentRecord,
  type MatterKernelPolicy,
  type Norm,
  type Position,
  type UpsertFactInput,
  type VerifierResult,
} from '@counsel-os/kernel';
import { loadVaultManifest, type SecretStore } from '@counsel-os/platform';
import { isProviderAllowedByLocality, type ProviderDriver } from '@counsel-os/providers';
import {
  recordProvenanceReceipt,
  sha256Bytes,
  stricterLocality,
  WorkspaceStore,
  type ProvenanceActorRef,
  type StateDb,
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
import {
  actToRemediationLink,
  buildFactLinks,
  buildNormLinks,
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
  'verifier_policy_failed',
  'matter_interaction_mode',
  'evidence_drifted',
  'forced_gate',
]);
export type GatePauseReason = z.infer<typeof GatePauseReason>;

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
  factDigests: z.record(z.string(), z.string()).default({}),
  clockIds: z.array(KernelEntityId).default([]),
  normIds: z.array(KernelEntityId).default([]),
  positionIds: z.array(KernelEntityId).default([]),
  remediationActIds: z.array(KernelEntityId).default([]),
  partnerReceiptHashes: z.array(z.string()).default([]),
  verifierOutcomes: z.array(StoredVerifierOutcome).default([]),
  verifierPolicyPassed: z.boolean().nullable().default(null),
  matrix: ProofGapMatrix.nullable().default(null),
  gate: ProcessGateState.nullable().default(null),
  judgmentIds: z.array(KernelEntityId).default([]),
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

export interface ProcessRunView {
  run: ProcessRunRecord;
  events: ProcessEvent[];
  acts: Act[];
  judgments: JudgmentRecord[];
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

function isIngestableWorkspaceExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return INGESTABLE_TEXT_EXTS.has(lower) || INGESTABLE_DOC_EXTS.has(lower);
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

function isSkippableMatterIngestPath(relPath: string, matterId: string): boolean {
  const prefix = `matters/${matterId}/`;
  const lower = relPath.toLowerCase();
  if (!lower.startsWith(prefix.toLowerCase())) return true;
  const sub = lower.slice(prefix.length);
  if (
    sub === 'provenance.json' ||
    sub === 'obligations.json' ||
    sub.startsWith('kernel/') ||
    sub.startsWith('processes/') ||
    sub.startsWith('authorities/')
  ) {
    return true;
  }
  return false;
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
    this.onEvent?.(ev, run);
    return ev;
  }

  /** Loads a persisted event-sourced process run by `runId` (and optional `matterId`). */
  loadRun(runId: string, matterId?: string): PersistedProcessRunFile | null {
    const safeRunId = KernelEntityId.parse(runId);
    if (matterId) {
      const p = processRunFilePath(matterId, safeRunId);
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
    const judgments: JudgmentRecord[] = [];
    for (const jId of loaded.run.judgmentIds) {
      const j = this.kernel.getJudgment(jId);
      if (j) judgments.push(j);
    }
    return {
      run: loaded.run,
      events: loaded.events,
      acts,
      judgments,
    };
  }

  /** Lists persisted process runs, optionally filtered by matterId, processId, or status. */
  listRuns(filter: { matterId?: string; processId?: string; status?: ProcessRunStatus } = {}): ProcessRunRecord[] {
    if (!this.workspace.exists('matters')) return [];
    const mattersToScan: string[] = [];
    if (filter.matterId) {
      mattersToScan.push(KernelMatterId.parse(filter.matterId));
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

  private resolveAllowedProvider(effectiveLocality: MatterLocality): ProviderDriver | undefined {
    if (!this.provider) return undefined;
    const caps = (this.provider as Partial<ProviderDriver>).capabilities;
    if (!caps || (caps.locality !== 'local' && caps.locality !== 'cloud')) {
      return undefined;
    }
    return isProviderAllowedByLocality(this.provider, effectiveLocality)
      ? this.provider
      : undefined;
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

  private captureEvidenceDigests(
    matterId: string,
    facts: readonly Fact[],
  ): { sourceFileDigests: Record<string, string>; factDigests: Record<string, string> } {
    const sourceFileDigests: Record<string, string> = {};
    const matterDir = `matters/${matterId}`;
    if (this.workspace.exists(matterDir)) {
      for (const f of this.workspace.walkFiles(matterDir)) {
        if (isSkippableMatterIngestPath(f.path, matterId)) continue;
        if (!isIngestableWorkspaceExt(extname(f.path))) continue;
        const hash = this.workspace.version(f.path);
        if (hash) sourceFileDigests[f.path] = hash;
      }
    }
    const factDigests: Record<string, string> = {};
    for (const fact of facts) {
      factDigests[fact.id] = fact.sha256;
      if (fact.sourceRef.kind === 'workspace_file') {
        const uri = fact.sourceRef.uri;
        try {
          const info = this.workspace.classifyPath(uri);
          if (info.kind === 'matter' && info.matterId === matterId.normalize('NFKC').toLowerCase()) {
            sourceFileDigests[uri] = this.workspace.version(uri) ?? 'MISSING';
          }
        } catch {
          /* ignore non-workspace refs */
        }
      }
    }
    return { sourceFileDigests, factDigests };
  }

  private detectEvidenceDrift(run: ProcessRunRecord): string[] {
    const drifted: string[] = [];
    const expectedFiles = run.sourceFileDigests ?? {};
    const currentFiles = new Map<string, string>();
    const matterDir = `matters/${run.matterId}`;
    if (this.workspace.exists(matterDir)) {
      for (const f of this.workspace.walkFiles(matterDir)) {
        if (isSkippableMatterIngestPath(f.path, run.matterId)) continue;
        if (!isIngestableWorkspaceExt(extname(f.path))) continue;
        const hash = this.workspace.version(f.path);
        if (hash) currentFiles.set(f.path, hash);
      }
    }

    for (const [path, expectedHash] of Object.entries(expectedFiles)) {
      const actualHash = this.workspace.exists(path) ? (this.workspace.version(path) ?? 'MISSING') : 'MISSING';
      if (actualHash !== expectedHash) {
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
      if (!currentFact || currentFact.sha256 !== expectedSha) {
        drifted.push(`fact:${factId}`);
      }
    }

    return drifted.sort();
  }

  private async defaultIngestWorkspaceFacts(
    matterId: string,
    matterPolicy: MatterKernelPolicy,
  ): Promise<UpsertFactInput[]> {
    const out: UpsertFactInput[] = [];
    const matterDir = `matters/${matterId}`;
    if (!this.workspace.exists(matterDir)) return out;
    const files = this.workspace.walkFiles(matterDir);
    const now = this.nowIso();

    for (const f of files) {
      if (isSkippableMatterIngestPath(f.path, matterId)) continue;
      const ext = extname(f.path).toLowerCase();
      let text = '';
      if (INGESTABLE_TEXT_EXTS.has(ext)) {
        try {
          text = this.workspace.readText(f.path).trim();
        } catch {
          continue;
        }
      } else if (INGESTABLE_DOC_EXTS.has(ext)) {
        try {
          const bytes = this.workspace.readBytes(f.path);
          const extracted = await extractDocument(bytes, f.path);
          text = (extracted.body ?? '').trim();
        } catch {
          continue;
        }
      } else {
        continue;
      }
      if (!text) continue;
      const pathHash = createHash('sha256').update(f.path, 'utf8').digest('hex').slice(0, 12);
      const sourceRef = {
        kind: 'workspace_file' as const,
        uri: f.path,
        label: f.path.split('/').pop() ?? f.path,
        excerpt: text.slice(0, 400),
      };
      out.push({
        id: `fact:doc:${pathHash}`,
        matterId,
        content: text.slice(0, 7500),
        data: {
          sourcePath: f.path,
          byteLength: f.size,
          extension: ext,
        },
        sourceRef,
        sha256: computeFactSha256({ content: text.slice(0, 7500), data: { sourcePath: f.path, byteLength: f.size, extension: ext }, sourceRef }),
        epistemicStatus: 'verified_record',
        asOf: now,
        privilegeTags: matterPolicy.privilegeTags,
        legalHold: matterPolicy.legalHold,
      });
    }
    return out;
  }

  /**
   * Starts a new compiled process run OR resumes an existing run from its event-sourced log.
   */
  async run(input: RunProcessInput): Promise<ProcessRunView> {
    const resolved = this.lawPacks.getProcess(input.processId);
    if (!resolved) {
      throw new Error(`Unknown compiled process "${input.processId}".`);
    }
    const { pack, process: processDef } = resolved;
    const matterId = KernelMatterId.parse(input.matterId);
    const runId = input.runId ? KernelEntityId.parse(input.runId) : `proc-${randomUUID().slice(0, 12)}`;
    const lockKey = `${this.workspace.root}:${runId}`;

    return withRunLock(lockKey, async () => {
      const vaultManifest = this.resolveVaultManifest();
      const matterPolicy = this.resolveMatterPolicy(matterId, vaultManifest);
      const actor = this.kernel.ensureVaultActor(vaultManifest);
      const actorRef: ProvenanceActorRef = actorRefFromVaultManifest(vaultManifest);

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
        run = existing.run;
        events = existing.events;
        if (input.inputs) {
          run.inputs = { ...(run.inputs ?? {}), ...input.inputs };
        }
        const replayed = replayProcessEvents(events);
        run.completedStages = replayed.completedStages;
        if (run.status === 'awaiting_approval' || run.status === 'completed' || run.status === 'rejected') {
          return this.getRunStatus(run.runId, matterId)!;
        }
        run.error = null;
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

          if (stage === 'ingest_facts') {
            await this.executeIngestFacts(run, events, pack, processDef, matterPolicy);
          } else if (stage === 'bind_norms') {
            await this.executeBindNorms(run, events, pack, processDef, vaultManifest, matterPolicy, actorRef);
          } else if (stage === 'run_verifiers') {
            await this.executeRunVerifiers(run, events, pack, processDef, actor, matterPolicy);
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
    });
  }

  private async executeIngestFacts(
    run: ProcessRunRecord,
    events: ProcessEvent[],
    pack: LawPack,
    processDef: ProcessDefinition,
    matterPolicy: MatterKernelPolicy,
  ): Promise<void> {
    const existingFacts = this.kernel.listFacts({ matterId: run.matterId });
    const discovered = await this.defaultIngestWorkspaceFacts(run.matterId, matterPolicy);
    const custom = processDef.ingestFacts
      ? await processDef.ingestFacts({
          runId: run.runId,
          matterId: run.matterId,
          workspace: this.workspace,
          matterPolicy,
          existingFacts,
          inputs: run.inputs,
          now: this.clockNow(),
        })
      : [];

    const factMap = new Map<string, Fact>();
    for (const f of existingFacts) factMap.set(f.id, f);
    for (const item of [...discovered, ...custom]) {
      const upserted = this.kernel.upsertFact({
        ...item,
        matterId: run.matterId,
        privilegeTags: [...new Set([...(item.privilegeTags ?? []), ...matterPolicy.privilegeTags])],
        legalHold: Boolean(item.legalHold || matterPolicy.legalHold),
      });
      factMap.set(upserted.id, upserted);
    }

    const facts = [...factMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const existingNorms = this.kernel.listNorms({ matterId: run.matterId });

    // Evaluate LawPack clock rules deterministically on ingested facts
    const clockIds = new Set<string>(run.clockIds);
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
      for (const clkInput of produced) {
        const clk = this.kernel.upsertClock({
          ...clkInput,
          matterId: run.matterId,
          jurisdiction: clkInput.jurisdiction ?? rule.jurisdiction,
          consequenceSeverity: clkInput.consequenceSeverity ?? rule.consequenceSeverity,
          ...(clkInput.governingNormId
            ? { governingNormId: clkInput.governingNormId }
            : rule.governingNormId
              ? { governingNormId: rule.governingNormId }
              : {}),
        });
        clockIds.add(clk.id);
      }
    }

    const digests = this.captureEvidenceDigests(run.matterId, facts);
    run.factIds = facts.map(f => f.id);
    run.sourceFileDigests = digests.sourceFileDigests;
    run.factDigests = digests.factDigests;
    run.clockIds = [...clockIds].sort();
    run.completedStages.push('ingest_facts');
    this.appendEvent(run, events, 'stage.completed', 'ingest_facts', {
      factCount: run.factIds.length,
      factIds: run.factIds,
      clockCount: run.clockIds.length,
      clockIds: run.clockIds,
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
    const partnerReceiptHashes = new Set<string>(run.partnerReceiptHashes);

    for (const sourceId of processDef.normSourceIds) {
      const source = pack.normSources.find(s => s.id === sourceId);
      if (!source) continue;

      // 1. Bind deterministic bundled static norms
      for (const staticNorm of source.staticNorms ?? []) {
        const saved = this.kernel.upsertNorm({
          ...staticNorm,
          matterId: run.matterId,
        });
        boundNormIds.add(saved.id);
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
            const saved = this.kernel.upsertNorm({
              ...normInput,
              matterId: run.matterId,
            });
            boundNormIds.add(saved.id);
          }
          for (const rcpt of result.receipts) {
            partnerReceiptHashes.add(rcpt.receipt.receiptHash);
          }
        }
      }
    }

    run.normIds = [...boundNormIds].sort();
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
    actor: Actor,
    matterPolicy: MatterKernelPolicy,
  ): Promise<void> {
    const facts = run.factIds
      .map(id => this.kernel.getFact(id))
      .filter((f): f is Fact => f !== null);
    const norms = run.normIds
      .map(id => this.kernel.getNorm(id))
      .filter((n): n is Norm => n !== null);
    const clocks = run.clockIds
      .map(id => this.kernel.getClock(id))
      .filter((c): c is Clock => c !== null);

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
        facts,
        norms,
        clocks,
        workspace: this.workspace,
        inputs: run.inputs,
        now: this.clockNow(),
      });
      const check: VerifierCheckOutput = VerifierCheckOutputSchema.parse(rawCheck);
      const severity = check.severity ?? verifier.severity;
      const relation = check.positionRelation ?? verifier.positionRelation;
      const position: Position = this.kernel.upsertPosition({
        id: `pos:${run.runId}:${verifier.id}`,
        matterId: run.matterId,
        relation,
        subjectActorId: actor.id,
        summary: `${check.title}: ${check.summary}`.slice(0, 1000),
        factIds: check.factIds,
        normIds: check.normIds,
        status: check.status === 'pass' ? 'satisfied' : check.status === 'fail' ? 'breached' : 'active',
        severity,
      });
      positionIds.push(position.id);

      outcomes.push(
        StoredVerifierOutcome.parse({
          verifierId: verifier.id,
          verifierName: verifier.name,
          severity,
          blocking: verifier.blocking,
          passed: check.passed,
          status: check.status,
          title: check.title,
          summary: check.summary,
          factIds: check.factIds,
          normIds: check.normIds,
          clockIds: check.clockIds ?? [],
          positionId: position.id,
          ...(check.evidence ? { evidence: check.evidence } : {}),
        }),
      );
    }

    const policy = processDef.policy;
    const knownNormIds = new Set(norms.map(n => n.id));
    const requiresBoundNorms = processDef.normSourceIds.length > 0;
    const unboundNormVerifierIds: string[] = [];
    let verifierPolicyPassed = true;
    for (const o of outcomes) {
      if (o.blocking && o.status === 'fail') {
        verifierPolicyPassed = false;
      }
      if (policy.requireAllVerifiersPassForAutoExecute && o.status === 'fail') {
        verifierPolicyPassed = false;
      }
      if (
        policy.requireNoCriticalOrHighFindingsForAutoExecute &&
        (o.status === 'fail' || o.status === 'warn') &&
        (o.severity === 'critical' || o.severity === 'high')
      ) {
        verifierPolicyPassed = false;
      }
      if (requiresBoundNorms && o.status !== 'not_applicable') {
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
      passedCount: outcomes.filter(o => o.status === 'pass').length,
      failedCount: outcomes.filter(o => o.status === 'fail').length,
      verifierPolicyPassed,
      ...(unboundNormVerifierIds.length > 0 ? { unboundNormVerifierIds } : {}),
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
      positionId: o.positionId,
      remediationActs: [] as ReturnType<typeof actToRemediationLink>[],
      evidence: o.evidence,
    }));

    const mdContent = renderProofGapMatrixMarkdown({
      runId: run.runId,
      processId: processDef.id,
      lawPackId: pack.id,
      lawPackVersion: pack.version,
      matterId: run.matterId,
      generatedAt,
      findings: rawFindings,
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
        qaErrors: run.verifierOutcomes.filter(o => o.status === 'fail').length,
        readyToSign: run.verifierPolicyPassed === true,
      },
    });

    // 2. Build canonical ProofGapMatrix JSON referencing mdReceipt.receiptHash (immutable!).
    const findings: ProofGapFinding[] = rawFindings.map(rf =>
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
        readyToSign: run.verifierPolicyPassed === true,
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
  ): Promise<void> {
    const effectiveLocality: MatterLocality = stricterLocality(
      matterPolicy.locality,
      vaultManifest.defaultLocality,
    );
    const allowedProvider = this.resolveAllowedProvider(effectiveLocality);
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
      message: `${o.title}: ${o.summary}`.slice(0, 600),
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
    const verifierPolicyPassed = run.verifierPolicyPassed === true;
    const vaultAutonomyCeiling = vaultManifest.autonomyCeiling;
    const driftedEvidence = this.detectEvidenceDrift(run);
    let pauseReason: GatePauseReason | undefined;

    if (forceGate) {
      pauseReason = 'forced_gate';
    } else if (driftedEvidence.length > 0) {
      pauseReason = 'evidence_drifted';
    } else if (vaultAutonomyCeiling !== 'L3') {
      pauseReason = 'autonomy_ceiling_below_L3';
    } else if (!verifierPolicyPassed) {
      pauseReason = 'verifier_policy_failed';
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
        ...(pauseReason === 'evidence_drifted'
          ? {
              rationale: `Source evidence changed after ingestion (${driftedEvidence.join(', ')}); L3 auto-execution blocked.`,
            }
          : {}),
      });
      this.appendEvent(run, events, 'gate.paused', 'gate_or_execute', {
        reason: pauseReason,
        vaultAutonomyCeiling,
        verifierPolicyPassed,
        matterInteractionMode: matterPolicy.interactionMode,
        pendingActIds: run.remediationActIds,
        ...(driftedEvidence.length > 0 ? { driftedEvidence } : {}),
      });
      return true;
    }

    // Auto-execute at L3 (strictly when vault autonomyCeiling === 'L3' AND verifierPolicyPassed === true)
    const now = this.nowIso();
    const verifierResults = this.verifierResultsForJudgment(run);
    const executedActs: Act[] = [];
    const judgmentIds: string[] = [];

    const targets = run.remediationActIds
      .map(id => this.kernel.getAct(id))
      .filter((a): a is Act => a !== null);

    if (targets.length === 0) {
      const completionAct = this.kernel.upsertAct({
        id: `act:${run.runId}:auto_complete`,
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
        executedAt: now,
      });
      run.remediationActIds.push(completionAct.id);
      const judgment = this.kernel.recordJudgment({
        proposalId: `${run.runId}:${completionAct.id}`,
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
      this.kernel.upsertAct({
        ...completionAct,
        disengagementRef: judgment.id,
      });
      executedActs.push(this.kernel.getAct(completionAct.id)!);
      judgmentIds.push(judgment.id);
    } else {
      for (const act of targets) {
        const judgment = this.kernel.recordJudgment({
          proposalId: `${run.runId}:${act.id}`,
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
        const updated = this.kernel.upsertAct({
          ...act,
          status: 'executed',
          executedByActorId: actor.id,
          disengagementRef: judgment.id,
          executedAt: now,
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
   * Resumes a paused L2 Actor approval gate (`approve` | `edit` | `reject`),
   * automatically recording a named Actor Judgment & Disengagement entry in `@counsel-os/kernel`.
   */
  approveGate(input: ApproveGateInput): ApproveGateResult {
    const safeRunId = KernelEntityId.parse(input.runId);
    if (ACTIVE_RUN_KEYS.has(`${this.workspace.root}:${safeRunId}`)) {
      throw new Error(`Process run "${safeRunId}" is currently executing; retry once paused.`);
    }

    const loaded = this.loadRun(safeRunId, input.matterId);
    if (!loaded) {
      throw new Error(`Process run "${input.runId}" not found.`);
    }
    const { run, events } = loaded;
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

    if (input.decision === 'edit') {
      if (typeof input.editedContent !== 'string' || input.editedContent.trim().length === 0) {
        throw new Error('Decision "edit" requires non-empty editedContent.');
      }
    }

    if ((input.decision === 'edit' || input.editedContent !== undefined) && targetIds.length > 1) {
      throw new Error(
        `Multiple acts are pending (${targetIds.join(', ')}); specify actId when supplying editedContent.`,
      );
    }

    const targetActs: Act[] = [];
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
      if (act.status !== 'pending_approval') {
        throw new Error(
          `Act "${id}" is in status "${act.status}" and is no longer pending approval.`,
        );
      }
      targetActs.push(act);
    }

    const vaultManifest = this.resolveVaultManifest();
    const matterPolicy = this.resolveMatterPolicy(run.matterId, vaultManifest);
    const effectiveLocality: MatterLocality = stricterLocality(
      matterPolicy.locality,
      vaultManifest.defaultLocality,
    );

    // Resolve named Actor (explicit actor override or vault default actor)
    const actor: Actor = input.actor
      ? this.kernel.upsertActor({
          id: input.actor.id,
          name: input.actor.name,
          kind: input.actor.kind ?? 'counsel',
          capacity: input.actor.capacity,
          jurisdiction: input.actor.jurisdiction,
          delegatedAuthority: ['approval_gate'],
        })
      : this.kernel.ensureVaultActor(vaultManifest);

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
      this.workspace.exists(targetActs[0]!.artifactPaths[0]!)
    ) {
      const firstPath = targetActs[0]!.artifactPaths[0]!;
      if (WorkspaceStore.isTextFile(firstPath)) {
        originalDraftText = this.workspace.readText(firstPath);
      }
    }

    const hasEditedModification =
      input.decision === 'edit' ||
      (input.decision === 'approve' &&
        typeof input.editedContent === 'string' &&
        originalDraftText !== undefined &&
        input.editedContent !== originalDraftText);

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

    const judgments: JudgmentRecord[] = [];
    const executedActs: Act[] = [];
    const rejectedActs: Act[] = [];

    if (targetActs.length === 0) {
      // No drafted remediation acts (e.g., review-only clearance gate paused in L2 vault)
      const clearanceAct = this.kernel.upsertAct({
        id: `act:${run.runId}:gate_decision`,
        matterId: run.matterId,
        kind: 'process_gate_decision',
        title: `${run.processId} — Actor Gate Decision (${outcome})`,
        artifactPaths: run.matrix ? [run.matrix.matrixArtifactPath, run.matrix.matrixMarkdownPath] : [],
        receiptHash: run.matrix?.matrixReceiptHash,
        status: outcome === 'rejected' ? 'rejected' : 'executed',
        executedByActorId: actor.id,
        ...(outcome !== 'rejected' ? { executedAt: now } : {}),
      });
      const judgment = this.kernel.recordJudgment({
        proposalId: `${run.runId}:${clearanceAct.id}`,
        matterId: run.matterId,
        taskClass: run.taskClass,
        verifierResults,
        decidedByActorId: actor.id,
        autonomyLevel: 'L2',
        outcome,
        ...(disengagementCategory ? { disengagementCategory } : {}),
        diffSummary: input.diffSummary ?? input.rationale ?? `Actor ${actor.name} decided "${input.decision}" at L2 gate.`,
        artifactPath: run.matrix?.matrixArtifactPath,
        receiptHash: run.matrix?.matrixReceiptHash,
      });
      const finalizedAct = this.kernel.upsertAct({
        ...clearanceAct,
        disengagementRef: judgment.id,
      });
      run.remediationActIds = [...new Set([...run.remediationActIds, finalizedAct.id])];
      judgments.push(judgment);
      if (outcome === 'rejected') rejectedActs.push(finalizedAct);
      else executedActs.push(finalizedAct);
    } else {
      for (let i = 0; i < targetActs.length; i++) {
        const act = targetActs[i]!;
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

        const judgment = this.kernel.recordJudgment({
          proposalId: `${run.runId}:${act.id}`,
          matterId: run.matterId,
          taskClass: run.taskClass,
          verifierResults,
          decidedByActorId: actor.id,
          autonomyLevel: 'L2',
          outcome,
          ...(disengagementCategory ? { disengagementCategory } : {}),
          diffSummary:
            computedDiffSummary ??
            `Actor ${actor.name} ${outcome === 'accepted_as_is' ? 'approved as-is' : outcome} remediation act ${act.id}.`,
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
