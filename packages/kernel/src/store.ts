import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { MatterLocality, VaultActorIdentity, VaultManifest } from '@counsel-os/contracts';
import {
  foldSegment,
  WorkspaceConflictError,
  WorkspaceStore,
  type StateDb,
} from '@counsel-os/storage';
import { listMatterPolicies, readMatterPolicyBridge } from './matter-policy';
import {
  Act,
  Actor,
  Clock,
  computeFactSha256,
  disengagementRate,
  Fact,
  JudgmentRecord,
  KernelMatterId,
  Norm,
  Position,
  type ActPrecondition,
  type ActStatus,
  type ActorKind,
  type ClockConsequenceSeverity,
  type ClockStatus,
  type DisengagementAutonomyLevel,
  type DisengagementCategory,
  type DisengagementRateSummary,
  type DisengagementWindow,
  type EpistemicStatus,
  type JudgmentOutcome,
  type MatterKernelPolicy,
  type NormHierarchy,
  type NormVerificationStatus,
  type PositionRelation,
  type PositionSeverity,
  type PositionStatus,
  type SourceRef,
  type VerifierResult,
} from './primitives';

const KERNEL_SCHEMA_SQL = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS kernel_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kernel_actors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  jurisdiction TEXT,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_actors_kind ON kernel_actors(kind);

CREATE TABLE IF NOT EXISTS kernel_facts (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL,
  epistemic_status TEXT NOT NULL,
  as_of TEXT NOT NULL,
  legal_hold INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_facts_matter ON kernel_facts(matter_id, epistemic_status);

CREATE TABLE IF NOT EXISTS kernel_norms (
  id TEXT PRIMARY KEY,
  matter_id TEXT,
  jurisdiction TEXT NOT NULL,
  hierarchy TEXT NOT NULL,
  citation TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_norms_jur ON kernel_norms(jurisdiction, hierarchy);
CREATE INDEX IF NOT EXISTS idx_kernel_norms_matter ON kernel_norms(matter_id);

CREATE TABLE IF NOT EXISTS kernel_positions (
  id TEXT PRIMARY KEY,
  matter_id TEXT,
  relation TEXT NOT NULL,
  subject_actor_id TEXT NOT NULL,
  counter_actor_id TEXT,
  status TEXT NOT NULL,
  severity TEXT NOT NULL,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_positions_matter ON kernel_positions(matter_id, relation, status);
CREATE INDEX IF NOT EXISTS idx_kernel_positions_actor ON kernel_positions(subject_actor_id);

CREATE TABLE IF NOT EXISTS kernel_clocks (
  id TEXT PRIMARY KEY,
  matter_id TEXT,
  jurisdiction TEXT NOT NULL,
  computed_deadline TEXT NOT NULL,
  consequence_severity TEXT NOT NULL,
  status TEXT NOT NULL,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_clocks_matter ON kernel_clocks(matter_id, status);
CREATE INDEX IF NOT EXISTS idx_kernel_clocks_deadline ON kernel_clocks(computed_deadline);

CREATE TABLE IF NOT EXISTS kernel_acts (
  id TEXT PRIMARY KEY,
  matter_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  executed_by_actor_id TEXT,
  receipt_hash TEXT,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_acts_matter ON kernel_acts(matter_id, kind, status);

CREATE TABLE IF NOT EXISTS kernel_judgments (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  matter_id TEXT,
  task_class TEXT NOT NULL,
  decided_by_actor_id TEXT NOT NULL,
  autonomy_level TEXT NOT NULL,
  outcome TEXT NOT NULL,
  disengagement_category TEXT,
  source_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kernel_judgments_task ON kernel_judgments(task_class, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_judgments_matter ON kernel_judgments(matter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_judgments_outcome ON kernel_judgments(outcome, created_at DESC);
`;

const CollectionFile = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z.object({
    version: z.literal(1).default(1),
    items: z.array(itemSchema).default([]),
  });

const ActorsFile = CollectionFile(Actor);
const FactsFile = CollectionFile(Fact);
const NormsFile = CollectionFile(Norm);
const PositionsFile = CollectionFile(Position);
const ClocksFile = CollectionFile(Clock);
const ActsFile = CollectionFile(Act);
const JudgmentsFile = CollectionFile(JudgmentRecord);

type KernelCollectionName = 'actors' | 'facts' | 'norms' | 'positions' | 'clocks' | 'acts' | 'judgments';

function nowIso(): string {
  return new Date().toISOString();
}

function escapeMdCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function normalizeExcludeSet(excludeMatterIds?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  if (!excludeMatterIds) return out;
  for (const id of excludeMatterIds) {
    out.add(foldSegment(id));
  }
  return out;
}

function matterMatchesFilter(
  matterId: string | undefined,
  filterMatterId?: string,
  excluded?: ReadonlySet<string>,
): boolean {
  if (filterMatterId !== undefined) {
    if (!matterId) return false;
    if (foldSegment(matterId) !== foldSegment(filterMatterId)) return false;
  }
  if (matterId && excluded && excluded.size > 0 && excluded.has(foldSegment(matterId))) {
    return false;
  }
  return true;
}

export function kernelCollectionPath(collection: KernelCollectionName, matterId?: string): string {
  if (matterId) {
    const safe = KernelMatterId.parse(matterId);
    return `matters/${safe}/kernel/${collection}.json`;
  }
  return `kernel/${collection}.json`;
}

export function renderActorsMarkdown(actors: readonly Actor[]): string {
  const lines = [
    '# Kernel Actors',
    '',
    '| ID | Name | Kind | Capacity | Jurisdiction | Conflict Walls |',
    '|---|---|---|---|---|---|',
  ];
  for (const a of [...actors].sort((x, y) => x.id.localeCompare(y.id))) {
    lines.push(
      `| ${escapeMdCell(a.id)} | ${escapeMdCell(a.name)} | ${escapeMdCell(a.kind)} | ${escapeMdCell(a.capacity ?? '')} | ${escapeMdCell(a.jurisdiction ?? '')} | ${escapeMdCell(a.conflictWalls.join(', '))} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function renderDisengagementsMarkdown(
  judgments: readonly JudgmentRecord[],
  heading = 'Disengagement & Judgment Ledger',
): string {
  const summary = disengagementRate(judgments);
  const lines = [
    `# ${heading}`,
    '',
    `- Total judgments: **${summary.totalJudgments}**`,
    `- Accepted as-is: **${summary.acceptedAsIs}**`,
    `- Disengagements (edited + rejected): **${summary.disengagements}** (${summary.per100Runs}/100 runs)`,
    `- Verifier pass rate: **${summary.verifierPassRate === null ? 'n/a' : `${Math.round(summary.verifierPassRate * 100)}%`}**`,
    '',
    '| Created At | Task Class | Proposal ID | Outcome | Autonomy | Category | Actor | Summary |',
    '|---|---|---|---|---|---|---|---|',
  ];
  const ordered = [...judgments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const j of ordered) {
    lines.push(
      `| ${escapeMdCell(j.createdAt)} | ${escapeMdCell(j.taskClass)} | ${escapeMdCell(j.proposalId)} | ${escapeMdCell(j.outcome)} | ${escapeMdCell(j.autonomyLevel)} | ${escapeMdCell(j.disengagementCategory ?? '')} | ${escapeMdCell(j.decidedByActorId)} | ${escapeMdCell((j.diffSummary ?? '').slice(0, 140))} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export interface UpsertActorInput {
  id?: string;
  name: string;
  kind: ActorKind;
  capacity?: string;
  delegatedAuthority?: string[];
  jurisdiction?: string;
  conflictWalls?: string[];
  metadata?: Record<string, unknown>;
}

export interface UpsertFactInput {
  id?: string;
  matterId: string;
  content: string;
  data?: Record<string, unknown>;
  sourceRef: SourceRef;
  sha256?: string;
  epistemicStatus: EpistemicStatus;
  asOf?: string;
  privilegeTags?: string[];
  legalHold?: boolean;
  supersededById?: string;
}

export interface UpsertNormInput {
  id?: string;
  matterId?: string;
  title?: string;
  jurisdiction: string;
  hierarchy: NormHierarchy;
  citation: string;
  summary?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  verificationStatus?: NormVerificationStatus;
  sourceRef: SourceRef;
}

export interface UpsertPositionInput {
  id?: string;
  matterId?: string;
  relation: PositionRelation;
  subjectActorId: string;
  counterActorId?: string;
  summary: string;
  normIds?: string[];
  factIds?: string[];
  status?: PositionStatus;
  severity?: PositionSeverity;
}

export interface UpsertClockInput {
  id?: string;
  matterId?: string;
  triggerEvent: string;
  governingNormId?: string;
  jurisdiction?: string;
  computedDeadline: string;
  consequenceSeverity: ClockConsequenceSeverity;
  status?: ClockStatus;
  description?: string;
  sourceRef?: SourceRef;
  metadata?: Record<string, unknown>;
}

export interface UpsertActInput {
  id?: string;
  matterId?: string;
  kind: string;
  title?: string;
  preconditions?: ActPrecondition[];
  artifactPaths?: string[];
  receiptHash?: string;
  status?: ActStatus;
  executedByActorId?: string;
  disengagementRef?: string;
  executedAt?: string;
}

export interface RecordJudgmentInput {
  id?: string;
  proposalId: string;
  runId?: string;
  matterId?: string;
  taskClass: string;
  verifierResults?: VerifierResult[];
  decidedByActorId: string;
  autonomyLevel: DisengagementAutonomyLevel;
  outcome: JudgmentOutcome;
  disengagementCategory?: DisengagementCategory;
  diffSummary?: string;
  artifactPath?: string;
  receiptHash?: string;
  createdAt?: string;
}

export interface SyncReport {
  actors: number;
  facts: number;
  norms: number;
  positions: number;
  clocks: number;
  acts: number;
  judgments: number;
  malformedFiles: Array<{ path: string; error: string }>;
}

/**
 * Headless Sovereign Legal Kernel Store.
 *
 * Canonical source of truth lives as vault-local plain JSON + Markdown files
 * (`kernel/*.json` for vault-wide primitives; `matters/<id>/kernel/*.json` for
 * matter-scoped primitives so matter privacy walls remain strictly intact).
 * A vault-local SQLite index (`.counsel/kernel.db`) accelerates queries and can
 * be rebuilt cleanly from disk at any time via `syncFromWorkspace()`.
 */
export class KernelStore {
  readonly workspace: WorkspaceStore;
  readonly db: Database;
  readonly dbPath: string;
  private malformedFilesByPath = new Map<string, string>();

  constructor(workspace: WorkspaceStore, dbPath?: string) {
    this.workspace = workspace;
    this.dbPath = dbPath ?? join(workspace.root, '.counsel', 'kernel.db');
    if (this.dbPath !== ':memory:') {
      const dir = dirname(this.dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* ignore on non-POSIX */
      }
    }
    this.db = new Database(this.dbPath);
    this.db.exec(KERNEL_SCHEMA_SQL);
    this.db.query(`INSERT OR IGNORE INTO kernel_meta (key, value) VALUES ('schema_version', '1')`).run();
    if (this.dbPath !== ':memory:') {
      try {
        chmodSync(this.dbPath, 0o600);
      } catch {
        /* ignore on non-POSIX */
      }
    }
  }

  static forWorkspace(workspaceRoot: string, opts: { dbPath?: string; sync?: boolean } = {}): KernelStore {
    const workspace = new WorkspaceStore(workspaceRoot);
    const store = new KernelStore(workspace, opts.dbPath);
    if (opts.sync !== false) {
      store.syncFromWorkspace();
    }
    return store;
  }

  close(): void {
    this.db.close();
  }

  /** Returns all malformed kernel collection files observed during sync or collection reads. */
  getMalformedFiles(): Array<{ path: string; error: string }> {
    return [...this.malformedFilesByPath.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, error]) => ({ path, error }));
  }

  // ── Internal Collection File Helpers ─────────────────────────────────────

  private readCollection<T>(
    relPath: string,
    schema: z.ZodType<{ version: 1; items: T[] }>,
  ): { items: T[]; version: string | null; parseError?: string } {
    if (!this.workspace.exists(relPath)) {
      this.malformedFilesByPath.delete(relPath);
      return { items: [], version: null };
    }
    try {
      const version = this.workspace.version(relPath);
      const raw = JSON.parse(this.workspace.readText(relPath)) as unknown;
      const parsed = schema.parse(raw);
      this.malformedFilesByPath.delete(relPath);
      return { items: parsed.items, version };
    } catch (err) {
      const parseError = `Malformed kernel collection (${relPath}): ${err instanceof Error ? err.message : String(err)}`;
      this.malformedFilesByPath.set(relPath, parseError);
      return {
        items: [],
        version: null,
        parseError,
      };
    }
  }

  private mutateCollection<T extends { id: string }>(
    relPath: string,
    schema: z.ZodType<{ version: 1; items: T[] }>,
    mutator: (items: T[]) => T[],
    onWritten?: (nextItems: T[]) => void,
  ): T[] {
    const MAX_RETRIES = 8;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const { items, version, parseError } = this.readCollection(relPath, schema);
      if (parseError) {
        throw new Error(`Refusing to overwrite corrupted kernel file: ${parseError}`);
      }
      const nextItems = mutator(items);
      try {
        this.workspace.writeText(
          relPath,
          `${JSON.stringify({ version: 1, items: nextItems }, null, 2)}\n`,
          { expectedVersion: version },
        );
        onWritten?.(nextItems);
        return nextItems;
      } catch (err) {
        if (err instanceof WorkspaceConflictError && attempt < MAX_RETRIES - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Failed to update kernel collection "${relPath}" after concurrent write retries.`);
  }

  private removeFromCollectionIfExists<T extends { id: string }>(
    relPath: string,
    schema: z.ZodType<{ version: 1; items: T[] }>,
    id: string,
  ): void {
    if (!this.workspace.exists(relPath)) return;
    this.mutateCollection(relPath, schema, items => items.filter(item => item.id !== id));
  }

  private writeMarkdownMirror(relPath: string, content: string): void {
    try {
      this.workspace.writeText(relPath, content);
    } catch {
      /* Markdown mirror is derived; never block canonical JSON persistence */
    }
  }

  // ── Full Index Rebuild from Vault Files ──────────────────────────────────

  syncFromWorkspace(): SyncReport {
    const runSync = this.db.transaction((): SyncReport => {
      this.malformedFilesByPath.clear();
      const malformedFiles: Array<{ path: string; error: string }> = [];
      const actors: Array<{ item: Actor; sourcePath: string }> = [];
      const facts: Array<{ item: Fact; sourcePath: string }> = [];
      const norms: Array<{ item: Norm; sourcePath: string }> = [];
      const positions: Array<{ item: Position; sourcePath: string }> = [];
      const clocks: Array<{ item: Clock; sourcePath: string }> = [];
      const acts: Array<{ item: Act; sourcePath: string }> = [];
      const judgments: Array<{ item: JudgmentRecord; sourcePath: string }> = [];

      const candidatePaths: string[] = [];
      if (this.workspace.exists('kernel')) {
        for (const file of this.workspace.walkFiles('kernel')) {
          if (/^kernel\/(actors|norms|positions|clocks|acts|judgments)\.json$/.test(file.path)) {
            candidatePaths.push(file.path);
          }
        }
      }
      if (this.workspace.exists('matters')) {
        for (const file of this.workspace.walkFiles('matters')) {
          if (/^matters\/[^/]+\/kernel\/(facts|norms|positions|clocks|acts|judgments)\.json$/.test(file.path)) {
            candidatePaths.push(file.path);
          }
        }
      }

      for (const relPath of candidatePaths) {
        const base = relPath.split('/').pop()!;
        const matterMatch = /^matters\/([^/]+)\/kernel\//.exec(relPath);
        const pathMatterId = matterMatch?.[1];

        if (base === 'actors.json') {
          const { items, parseError } = this.readCollection(relPath, ActorsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else for (const item of items) actors.push({ item, sourcePath: relPath });
        } else if (base === 'facts.json') {
          const { items, parseError } = this.readCollection(relPath, FactsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              facts.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        } else if (base === 'norms.json') {
          const { items, parseError } = this.readCollection(relPath, NormsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              norms.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        } else if (base === 'positions.json') {
          const { items, parseError } = this.readCollection(relPath, PositionsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              positions.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        } else if (base === 'clocks.json') {
          const { items, parseError } = this.readCollection(relPath, ClocksFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              clocks.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        } else if (base === 'acts.json') {
          const { items, parseError } = this.readCollection(relPath, ActsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              acts.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        } else if (base === 'judgments.json') {
          const { items, parseError } = this.readCollection(relPath, JudgmentsFile);
          if (parseError) malformedFiles.push({ path: relPath, error: parseError });
          else {
            for (const item of items) {
              judgments.push({
                item: pathMatterId ? { ...item, matterId: pathMatterId } : item,
                sourcePath: relPath,
              });
            }
          }
        }
      }

      this.db.exec(`
        DELETE FROM kernel_actors;
        DELETE FROM kernel_facts;
        DELETE FROM kernel_norms;
        DELETE FROM kernel_positions;
        DELETE FROM kernel_clocks;
        DELETE FROM kernel_acts;
        DELETE FROM kernel_judgments;
      `);

      for (const { item, sourcePath } of actors) this.indexActorRow(item, sourcePath);
      for (const { item, sourcePath } of facts) this.indexFactRow(item, sourcePath);
      for (const { item, sourcePath } of norms) this.indexNormRow(item, sourcePath);
      for (const { item, sourcePath } of positions) this.indexPositionRow(item, sourcePath);
      for (const { item, sourcePath } of clocks) this.indexClockRow(item, sourcePath);
      for (const { item, sourcePath } of acts) this.indexActRow(item, sourcePath);
      for (const { item, sourcePath } of judgments) this.indexJudgmentRow(item, sourcePath);

      return {
        actors: actors.length,
        facts: facts.length,
        norms: norms.length,
        positions: positions.length,
        clocks: clocks.length,
        acts: acts.length,
        judgments: judgments.length,
        malformedFiles,
      };
    });

    return runSync.immediate();
  }

  // ── Index Row Writers ────────────────────────────────────────────────────

  private indexActorRow(item: Actor, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_actors (id, name, kind, jurisdiction, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.name,
        item.kind,
        item.jurisdiction ?? null,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexFactRow(item: Fact, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_facts (id, matter_id, epistemic_status, as_of, legal_hold, sha256, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.matterId,
        item.epistemicStatus,
        item.asOf,
        item.legalHold ? 1 : 0,
        item.sha256,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexNormRow(item: Norm, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_norms (id, matter_id, jurisdiction, hierarchy, citation, verification_status, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.matterId ?? null,
        item.jurisdiction,
        item.hierarchy,
        item.citation,
        item.verificationStatus,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexPositionRow(item: Position, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_positions (id, matter_id, relation, subject_actor_id, counter_actor_id, status, severity, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.matterId ?? null,
        item.relation,
        item.subjectActorId,
        item.counterActorId ?? null,
        item.status,
        item.severity,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexClockRow(item: Clock, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_clocks (id, matter_id, jurisdiction, computed_deadline, consequence_severity, status, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.matterId ?? null,
        item.jurisdiction,
        item.computedDeadline,
        item.consequenceSeverity,
        item.status,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexActRow(item: Act, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_acts (id, matter_id, kind, status, executed_by_actor_id, receipt_hash, source_path, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.matterId ?? null,
        item.kind,
        item.status,
        item.executedByActorId ?? null,
        item.receiptHash ?? null,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
        item.updatedAt,
      );
  }

  private indexJudgmentRow(item: JudgmentRecord, sourcePath: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kernel_judgments (id, proposal_id, matter_id, task_class, decided_by_actor_id, autonomy_level, outcome, disengagement_category, source_path, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.proposalId,
        item.matterId ?? null,
        item.taskClass,
        item.decidedByActorId,
        item.autonomyLevel,
        item.outcome,
        item.disengagementCategory ?? null,
        sourcePath,
        JSON.stringify(item),
        item.createdAt,
      );
  }

  // ── Primitive 1: Actor ───────────────────────────────────────────────────

  upsertActor(input: UpsertActorInput): Actor {
    const id = input.id?.trim() || `actor-${randomUUID().slice(0, 10)}`;
    const existing = this.getActor(id);
    const now = nowIso();
    const capacity = 'capacity' in input ? input.capacity : existing?.capacity;
    const jurisdiction = 'jurisdiction' in input ? input.jurisdiction : existing?.jurisdiction;
    const metadata = 'metadata' in input ? input.metadata : existing?.metadata;
    const record = Actor.parse({
      id,
      name: input.name,
      kind: input.kind,
      ...(capacity !== undefined ? { capacity } : {}),
      delegatedAuthority: input.delegatedAuthority ?? existing?.delegatedAuthority ?? [],
      ...(jurisdiction !== undefined ? { jurisdiction } : {}),
      conflictWalls: input.conflictWalls ?? existing?.conflictWalls ?? [],
      ...(metadata !== undefined ? { metadata } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    const path = kernelCollectionPath('actors');
    this.mutateCollection(
      path,
      ActorsFile,
      items => [...items.filter(a => a.id !== record.id), record],
      nextItems => this.writeMarkdownMirror('kernel/actors.md', renderActorsMarkdown(nextItems)),
    );
    this.indexActorRow(record, path);
    return record;
  }

  getActor(id: string): Actor | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_actors WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Actor.parse(JSON.parse(row.payload_json));
  }

  listActors(filter: { kind?: ActorKind; jurisdiction?: string } = {}): Actor[] {
    const rows = this.db.query(`SELECT payload_json FROM kernel_actors ORDER BY name ASC, id ASC`).all() as Array<{
      payload_json: string;
    }>;
    const jurFilter = filter.jurisdiction?.trim().toLowerCase();
    return rows
      .map(r => Actor.parse(JSON.parse(r.payload_json)))
      .filter(a => {
        if (filter.kind && a.kind !== filter.kind) return false;
        if (jurFilter && !(a.jurisdiction ?? '').toLowerCase().includes(jurFilter)) return false;
        return true;
      });
  }

  /**
   * Ensures the vault's default Actor (from `.counsel/vault.json`) is indexed in `KernelStore`.
   * Never copies personal email into `kernel/actors.json`, scrubs legacy email metadata if present,
   * and avoids rewriting `actors.json`/`actors.md` when nothing has changed.
   */
  ensureVaultActor(manifest: Pick<VaultManifest, 'id' | 'name' | 'kind' | 'principal' | 'defaultActor'>): Actor {
    const actorIdentity: VaultActorIdentity | undefined = manifest.defaultActor;
    const id = `actor:vault:${manifest.id}`;
    const name = actorIdentity?.name || manifest.principal || manifest.name;
    const kind: ActorKind = actorIdentity ? 'counsel' : manifest.kind === 'personal' ? 'person' : 'organization';
    const capacity =
      actorIdentity?.capacity ??
      actorIdentity?.role ??
      (manifest.kind === 'company' ? 'In-House Counsel' : manifest.kind === 'client' ? 'Outside Counsel' : 'Principal');
    const jurisdiction = actorIdentity?.jurisdiction;
    const delegatedAuthority = ['vault_operator', 'approval_gate'];

    const existing = this.getActor(id);
    const hasLegacyEmail = Boolean(existing?.metadata && 'email' in existing.metadata);
    const actorsPath = kernelCollectionPath('actors');
    if (
      existing &&
      !hasLegacyEmail &&
      existing.name === name &&
      existing.kind === kind &&
      existing.capacity === capacity &&
      existing.jurisdiction === jurisdiction &&
      existing.delegatedAuthority.length === delegatedAuthority.length &&
      existing.delegatedAuthority.every((v, idx) => v === delegatedAuthority[idx]) &&
      this.workspace.exists(actorsPath) &&
      !this.malformedFilesByPath.has(actorsPath)
    ) {
      return existing;
    }

    let nextMetadata: Record<string, unknown> | undefined = existing?.metadata;
    if (hasLegacyEmail && existing?.metadata) {
      const rest = { ...existing.metadata };
      delete rest['email'];
      nextMetadata = Object.keys(rest).length > 0 ? rest : undefined;
    }

    return this.upsertActor({
      id,
      name,
      kind,
      capacity,
      jurisdiction,
      delegatedAuthority,
      ...(hasLegacyEmail ? { metadata: nextMetadata } : {}),
    });
  }

  // ── Primitive 2: Fact ────────────────────────────────────────────────────

  upsertFact(input: UpsertFactInput): Fact {
    const matterId = KernelMatterId.parse(input.matterId);
    const id = input.id?.trim() || `fact-${randomUUID().slice(0, 10)}`;
    const prevRow = this.db.query(`SELECT source_path, payload_json FROM kernel_facts WHERE id = ?`).get(id) as
      | { source_path: string; payload_json: string }
      | null;
    const existing = prevRow ? Fact.parse(JSON.parse(prevRow.payload_json)) : null;
    const now = nowIso();
    const sha256 =
      input.sha256 ??
      computeFactSha256({
        content: input.content,
        data: input.data,
        sourceRef: input.sourceRef,
      });

    const record = Fact.parse({
      id,
      matterId,
      content: input.content,
      ...(input.data !== undefined ? { data: input.data } : {}),
      sourceRef: input.sourceRef,
      sha256,
      epistemicStatus: input.epistemicStatus,
      asOf: input.asOf ?? existing?.asOf ?? now,
      privilegeTags: input.privilegeTags ?? existing?.privilegeTags ?? [],
      legalHold: input.legalHold ?? existing?.legalHold ?? false,
      ...(input.supersededById ? { supersededById: input.supersededById } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const path = kernelCollectionPath('facts', matterId);
    if (prevRow && prevRow.source_path !== path) {
      this.removeFromCollectionIfExists(prevRow.source_path, FactsFile, record.id);
    }
    this.mutateCollection(path, FactsFile, items => [...items.filter(f => f.id !== record.id), record]);
    this.indexFactRow(record, path);
    return record;
  }

  getFact(id: string): Fact | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_facts WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Fact.parse(JSON.parse(row.payload_json));
  }

  listFacts(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      epistemicStatus?: EpistemicStatus;
      privilegeTag?: string;
      legalHold?: boolean;
      limit?: number;
    } = {},
  ): Fact[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const tagFilter = filter.privilegeTag?.trim().toLowerCase();
    const rows = this.db.query(`SELECT payload_json FROM kernel_facts ORDER BY as_of DESC, id ASC`).all() as Array<{
      payload_json: string;
    }>;
    const out: Fact[] = [];
    for (const r of rows) {
      const f = Fact.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(f.matterId, filter.matterId, excluded)) continue;
      if (filter.epistemicStatus && f.epistemicStatus !== filter.epistemicStatus) continue;
      if (typeof filter.legalHold === 'boolean' && f.legalHold !== filter.legalHold) continue;
      if (tagFilter && !f.privilegeTags.some(t => t.toLowerCase() === tagFilter)) continue;
      out.push(f);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  // ── Primitive 3: Norm ────────────────────────────────────────────────────

  upsertNorm(input: UpsertNormInput): Norm {
    const matterId = input.matterId ? KernelMatterId.parse(input.matterId) : undefined;
    const id = input.id?.trim() || `norm-${randomUUID().slice(0, 10)}`;
    const prevRow = this.db.query(`SELECT source_path, payload_json FROM kernel_norms WHERE id = ?`).get(id) as
      | { source_path: string; payload_json: string }
      | null;
    const existing = prevRow ? Norm.parse(JSON.parse(prevRow.payload_json)) : null;
    const now = nowIso();
    const record = Norm.parse({
      id,
      ...(matterId ? { matterId } : {}),
      ...(input.title ? { title: input.title } : {}),
      jurisdiction: input.jurisdiction,
      hierarchy: input.hierarchy,
      citation: input.citation,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.effectiveFrom ? { effectiveFrom: input.effectiveFrom } : {}),
      ...(input.effectiveTo ? { effectiveTo: input.effectiveTo } : {}),
      verificationStatus: input.verificationStatus ?? existing?.verificationStatus ?? 'unverified',
      sourceRef: input.sourceRef,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const path = kernelCollectionPath('norms', matterId);
    if (prevRow && prevRow.source_path !== path) {
      this.removeFromCollectionIfExists(prevRow.source_path, NormsFile, record.id);
    }
    this.mutateCollection(path, NormsFile, items => [...items.filter(n => n.id !== record.id), record]);
    this.indexNormRow(record, path);
    return record;
  }

  getNorm(id: string): Norm | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_norms WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Norm.parse(JSON.parse(row.payload_json));
  }

  listNorms(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      jurisdiction?: string;
      hierarchy?: NormHierarchy;
      verificationStatus?: NormVerificationStatus;
      limit?: number;
    } = {},
  ): Norm[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const jurFilter = filter.jurisdiction?.trim().toLowerCase();
    const rows = this.db.query(`SELECT payload_json FROM kernel_norms ORDER BY citation ASC, id ASC`).all() as Array<{
      payload_json: string;
    }>;
    const out: Norm[] = [];
    for (const r of rows) {
      const n = Norm.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(n.matterId, filter.matterId, excluded)) continue;
      if (jurFilter && !n.jurisdiction.toLowerCase().includes(jurFilter)) continue;
      if (filter.hierarchy && n.hierarchy !== filter.hierarchy) continue;
      if (filter.verificationStatus && n.verificationStatus !== filter.verificationStatus) continue;
      out.push(n);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  // ── Primitive 4: Position ────────────────────────────────────────────────

  upsertPosition(input: UpsertPositionInput): Position {
    const matterId = input.matterId ? KernelMatterId.parse(input.matterId) : undefined;
    const id = input.id?.trim() || `pos-${randomUUID().slice(0, 10)}`;
    const prevRow = this.db.query(`SELECT source_path, payload_json FROM kernel_positions WHERE id = ?`).get(id) as
      | { source_path: string; payload_json: string }
      | null;
    const existing = prevRow ? Position.parse(JSON.parse(prevRow.payload_json)) : null;
    const now = nowIso();
    const record = Position.parse({
      id,
      ...(matterId ? { matterId } : {}),
      relation: input.relation,
      subjectActorId: input.subjectActorId,
      ...(input.counterActorId ? { counterActorId: input.counterActorId } : {}),
      summary: input.summary,
      normIds: input.normIds ?? existing?.normIds ?? [],
      factIds: input.factIds ?? existing?.factIds ?? [],
      status: input.status ?? existing?.status ?? 'active',
      severity: input.severity ?? existing?.severity ?? 'medium',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const path = kernelCollectionPath('positions', matterId);
    if (prevRow && prevRow.source_path !== path) {
      this.removeFromCollectionIfExists(prevRow.source_path, PositionsFile, record.id);
    }
    this.mutateCollection(path, PositionsFile, items => [...items.filter(p => p.id !== record.id), record]);
    this.indexPositionRow(record, path);
    return record;
  }

  getPosition(id: string): Position | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_positions WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Position.parse(JSON.parse(row.payload_json));
  }

  listPositions(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      relation?: PositionRelation;
      subjectActorId?: string;
      status?: PositionStatus;
      severity?: PositionSeverity;
      limit?: number;
    } = {},
  ): Position[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const rows = this.db
      .query(`SELECT payload_json FROM kernel_positions ORDER BY updated_at DESC, id ASC`)
      .all() as Array<{ payload_json: string }>;
    const out: Position[] = [];
    for (const r of rows) {
      const p = Position.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(p.matterId, filter.matterId, excluded)) continue;
      if (filter.relation && p.relation !== filter.relation) continue;
      if (filter.subjectActorId && p.subjectActorId !== filter.subjectActorId) continue;
      if (filter.status && p.status !== filter.status) continue;
      if (filter.severity && p.severity !== filter.severity) continue;
      out.push(p);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  // ── Primitive 5: Clock ───────────────────────────────────────────────────

  upsertClock(input: UpsertClockInput): Clock {
    const matterId = input.matterId ? KernelMatterId.parse(input.matterId) : undefined;
    const id = input.id?.trim() || `clk-${randomUUID().slice(0, 10)}`;
    const prevRow = this.db.query(`SELECT source_path, payload_json FROM kernel_clocks WHERE id = ?`).get(id) as
      | { source_path: string; payload_json: string }
      | null;
    const existing = prevRow ? Clock.parse(JSON.parse(prevRow.payload_json)) : null;
    const now = nowIso();
    const record = Clock.parse({
      id,
      ...(matterId ? { matterId } : {}),
      triggerEvent: input.triggerEvent,
      ...(input.governingNormId ? { governingNormId: input.governingNormId } : {}),
      jurisdiction: input.jurisdiction ?? existing?.jurisdiction ?? 'general',
      computedDeadline: input.computedDeadline,
      consequenceSeverity: input.consequenceSeverity,
      status: input.status ?? existing?.status ?? 'open',
      ...(input.description ? { description: input.description } : {}),
      ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
      ...(input.metadata !== undefined
        ? { metadata: input.metadata }
        : existing?.metadata !== undefined
          ? { metadata: existing.metadata }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const path = kernelCollectionPath('clocks', matterId);
    if (prevRow && prevRow.source_path !== path) {
      this.removeFromCollectionIfExists(prevRow.source_path, ClocksFile, record.id);
    }
    this.mutateCollection(path, ClocksFile, items => [...items.filter(c => c.id !== record.id), record]);
    this.indexClockRow(record, path);
    return record;
  }

  getClock(id: string): Clock | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_clocks WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Clock.parse(JSON.parse(row.payload_json));
  }

  listClocks(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      consequenceSeverity?: ClockConsequenceSeverity;
      status?: ClockStatus;
      limit?: number;
    } = {},
  ): Clock[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const rows = this.db
      .query(`SELECT payload_json FROM kernel_clocks ORDER BY computed_deadline ASC, id ASC`)
      .all() as Array<{ payload_json: string }>;
    const out: Clock[] = [];
    for (const r of rows) {
      const c = Clock.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(c.matterId, filter.matterId, excluded)) continue;
      if (filter.consequenceSeverity && c.consequenceSeverity !== filter.consequenceSeverity) continue;
      if (filter.status && c.status !== filter.status) continue;
      out.push(c);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  // ── Primitive 6: Act ─────────────────────────────────────────────────────

  upsertAct(input: UpsertActInput): Act {
    const matterId = input.matterId ? KernelMatterId.parse(input.matterId) : undefined;
    const id = input.id?.trim() || `act-${randomUUID().slice(0, 10)}`;
    const prevRow = this.db.query(`SELECT source_path, payload_json FROM kernel_acts WHERE id = ?`).get(id) as
      | { source_path: string; payload_json: string }
      | null;
    const existing = prevRow ? Act.parse(JSON.parse(prevRow.payload_json)) : null;
    const now = nowIso();
    const record = Act.parse({
      id,
      ...(matterId ? { matterId } : {}),
      kind: input.kind,
      ...(input.title ? { title: input.title } : {}),
      preconditions: input.preconditions ?? existing?.preconditions ?? [],
      artifactPaths: input.artifactPaths ?? existing?.artifactPaths ?? [],
      ...(input.receiptHash ? { receiptHash: input.receiptHash } : {}),
      status: input.status ?? existing?.status ?? 'draft',
      ...(input.executedByActorId ? { executedByActorId: input.executedByActorId } : {}),
      ...(input.disengagementRef ? { disengagementRef: input.disengagementRef } : {}),
      ...(input.executedAt ? { executedAt: input.executedAt } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const path = kernelCollectionPath('acts', matterId);
    if (prevRow && prevRow.source_path !== path) {
      this.removeFromCollectionIfExists(prevRow.source_path, ActsFile, record.id);
    }
    this.mutateCollection(path, ActsFile, items => [...items.filter(a => a.id !== record.id), record]);
    this.indexActRow(record, path);
    return record;
  }

  getAct(id: string): Act | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_acts WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return Act.parse(JSON.parse(row.payload_json));
  }

  listActs(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      kind?: string;
      status?: ActStatus;
      executedByActorId?: string;
      limit?: number;
    } = {},
  ): Act[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const rows = this.db
      .query(`SELECT payload_json FROM kernel_acts ORDER BY updated_at DESC, id ASC`)
      .all() as Array<{ payload_json: string }>;
    const out: Act[] = [];
    for (const r of rows) {
      const a = Act.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(a.matterId, filter.matterId, excluded)) continue;
      if (filter.kind && a.kind !== filter.kind) continue;
      if (filter.status && a.status !== filter.status) continue;
      if (filter.executedByActorId && a.executedByActorId !== filter.executedByActorId) continue;
      out.push(a);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  // ── Primitive 7: Matter Policy Bridge ────────────────────────────────────

  matterPolicy(
    matterId: string,
    opts: { db?: StateDb; workspaceLocality?: MatterLocality; allowMissing?: boolean } = {},
  ): MatterKernelPolicy {
    return readMatterPolicyBridge({
      workspace: this.workspace,
      matterId,
      db: opts.db,
      workspaceLocality: opts.workspaceLocality,
      allowMissing: opts.allowMissing,
    });
  }

  listMatterPolicies(opts: { db?: StateDb; workspaceLocality?: MatterLocality } = {}): MatterKernelPolicy[] {
    return listMatterPolicies({
      workspace: this.workspace,
      db: opts.db,
      workspaceLocality: opts.workspaceLocality,
    });
  }

  // ── Primitive 8: Judgment & Disengagement Ledger ─────────────────────────

  recordJudgment(input: RecordJudgmentInput): JudgmentRecord {
    const matterId = input.matterId ? KernelMatterId.parse(input.matterId) : undefined;
    const id = input.id?.trim() || `jdg-${randomUUID().slice(0, 10)}`;
    const now = input.createdAt ?? nowIso();
    const record = JudgmentRecord.parse({
      id,
      proposalId: input.proposalId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(matterId ? { matterId } : {}),
      taskClass: input.taskClass,
      verifierResults: input.verifierResults ?? [],
      decidedByActorId: input.decidedByActorId,
      autonomyLevel: input.autonomyLevel,
      outcome: input.outcome,
      ...(input.disengagementCategory ? { disengagementCategory: input.disengagementCategory } : {}),
      ...(input.diffSummary ? { diffSummary: input.diffSummary } : {}),
      ...(input.artifactPath ? { artifactPath: input.artifactPath } : {}),
      ...(input.receiptHash ? { receiptHash: input.receiptHash } : {}),
      createdAt: now,
    });

    const path = kernelCollectionPath('judgments', matterId);
    const mdPath = matterId ? `matters/${matterId}/kernel/disengagements.md` : 'kernel/disengagements.md';
    const mdHeading = matterId
      ? `Disengagement Ledger — Matter ${matterId}`
      : 'Vault Disengagement Ledger';

    this.mutateCollection(
      path,
      JudgmentsFile,
      items => [record, ...items.filter(j => j.id !== record.id)],
      nextItems => this.writeMarkdownMirror(mdPath, renderDisengagementsMarkdown(nextItems, mdHeading)),
    );
    this.indexJudgmentRow(record, path);
    return record;
  }

  getJudgment(id: string): JudgmentRecord | null {
    const row = this.db.query(`SELECT payload_json FROM kernel_judgments WHERE id = ?`).get(id) as
      | { payload_json: string }
      | null;
    if (!row) return null;
    return JudgmentRecord.parse(JSON.parse(row.payload_json));
  }

  listJudgments(
    filter: {
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      taskClass?: string;
      outcome?: JudgmentOutcome;
      autonomyLevel?: DisengagementAutonomyLevel;
      decidedByActorId?: string;
      disengagementCategory?: DisengagementCategory;
      from?: string;
      to?: string;
      days?: number;
      asOf?: string | Date;
      limit?: number;
    } = {},
  ): JudgmentRecord[] {
    const excluded = normalizeExcludeSet(filter.excludeMatterIds);
    const rows = this.db
      .query(`SELECT payload_json FROM kernel_judgments ORDER BY created_at DESC, id ASC`)
      .all() as Array<{ payload_json: string }>;

    let fromMs: number | null = null;
    let toMs: number | null = null;
    if (filter.from || filter.to || typeof filter.days === 'number') {
      const refWindow = disengagementRate([], undefined, {
        from: filter.from,
        to: filter.to,
        days: filter.days,
        asOf: filter.asOf,
      });
      fromMs = refWindow.window.from ? Date.parse(refWindow.window.from) : null;
      toMs = Date.parse(refWindow.window.to);
    }

    const out: JudgmentRecord[] = [];
    for (const r of rows) {
      const j = JudgmentRecord.parse(JSON.parse(r.payload_json));
      if (!matterMatchesFilter(j.matterId, filter.matterId, excluded)) continue;
      if (filter.taskClass && filter.taskClass !== 'all' && j.taskClass !== filter.taskClass) continue;
      if (filter.outcome && j.outcome !== filter.outcome) continue;
      if (filter.autonomyLevel && j.autonomyLevel !== filter.autonomyLevel) continue;
      if (filter.decidedByActorId && j.decidedByActorId !== filter.decidedByActorId) continue;
      if (filter.disengagementCategory && j.disengagementCategory !== filter.disengagementCategory) continue;
      if (fromMs !== null || toMs !== null) {
        const ts = Date.parse(j.createdAt);
        if (!Number.isFinite(ts)) continue;
        if (fromMs !== null && ts < fromMs) continue;
        if (toMs !== null && ts > toMs) continue;
      }
      out.push(j);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  disengagementRate(
    taskClass?: string | null,
    opts: DisengagementWindow & { matterId?: string; excludeMatterIds?: ReadonlySet<string> } = {},
  ): DisengagementRateSummary {
    const records = this.listJudgments({
      matterId: opts.matterId,
      excludeMatterIds: opts.excludeMatterIds,
    });
    return disengagementRate(records, taskClass, {
      days: opts.days,
      from: opts.from,
      to: opts.to,
      asOf: opts.asOf,
    });
  }
}
