import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import {
  InteractionMode,
  MatterLocality,
  ReasoningEffort,
  type ApprovalKind,
  type ApprovalRequest,
  type ApprovalStatus,
  type MatterPolicy,
  type RunEvent,
  type RunStatus,
  type TaskId,
} from '@counsel-os/contracts';
import { extractDocument, extractPdfForModel } from '@counsel-os/documents';
import {
  foldSegment,
  isEvalPath,
  isKernelPath,
  parseFrontmatter,
  sha256Bytes,
  WorkspaceConflictError,
  WorkspaceStore,
} from './workspace';
import { parseDocumentPrivacyPolicy } from './privacy-policy';

export interface MatterRecord {
  id: string;
  title: string;
  stage: 'intake' | 'working' | 'closed';
  locality: MatterLocality;
  interactionMode: InteractionMode;
  counterparty: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadRecord {
  id: string;
  matterId: string | null;
  title: string;
  task: TaskId | null;
  reasoningEffort?: ReasoningEffort | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredThreadEvent {
  seq: number;
  threadId: string;
  runId: string | null;
  type: string;
  payload: unknown;
  policyLocality: MatterLocality | null;
  createdAt: string;
}

export interface RunRecord {
  id: string;
  parentRunId: string | null;
  threadId: string;
  status: RunStatus;
  providerId: string | null;
  task: TaskId;
  routeReason: string | null;
  policyLocality: MatterLocality;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface SearchHit {
  path: string;
  kind: string;
  matterId: string | null;
  title: string;
  snippet: string;
  rank: number;
}

export interface AuthorityReceiptRecord {
  id: string;
  publisher: string;
  key: string;
  title: string;
  url: string;
  versionDate: string;
  retrievedAt: string;
  sha256: string;
  bodyText: string;
  notes: string[];
}

/** Extra source provenance stored on a Review Slip when derived from another artifact (e.g. a Word redline). */
export interface ApprovalSourceContext {
  matterIds?: string[];
  paths?: string[];
  floor?: MatterLocality;
}

/** The three texts of a decided file proposal: the file before, what was proposed, and what the lawyer kept. */
export interface ApprovalEvidence {
  approval: ApprovalRequest;
  /** Text of the target file before the decision. `null` when it was not recorded or did not exist. */
  baseContent: string | null;
  proposedContent: string | null;
  /** `null` when the proposal was rejected. */
  finalContent: string | null;
  /**
   * Extra source provenance recorded when a Review Slip was derived from another artifact (such as a Word redline
   * whose generating thread differs from the thread the slip is filed under). Fails closed on corrupt JSON.
   */
  sourceContext: ApprovalSourceContext | null;
}

function parseApprovalSourceContext(raw: string | null): ApprovalSourceContext | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { floor: 'local_only' };
    }
    const obj = parsed as Record<string, unknown>;
    const out: ApprovalSourceContext = {};
    if (obj.matterIds !== undefined) {
      if (!Array.isArray(obj.matterIds) || obj.matterIds.some(v => typeof v !== 'string')) {
        return { floor: 'local_only' };
      }
      out.matterIds = obj.matterIds.filter(v => v.trim().length > 0);
    }
    if (obj.paths !== undefined) {
      if (!Array.isArray(obj.paths) || obj.paths.some(v => typeof v !== 'string')) {
        return { floor: 'local_only' };
      }
      out.paths = obj.paths.filter(v => v.trim().length > 0);
    }
    if (obj.floor !== undefined) {
      const loc = MatterLocality.safeParse(obj.floor);
      if (!loc.success) return { floor: 'local_only' };
      out.floor = loc.data;
    }
    return out;
  } catch {
    return { floor: 'local_only' };
  }
}

export interface EvalScoreRow {
  providerId: string;
  task: TaskId;
  meanScore: number;
  meanCostUsd: number | null;
  medianMs: number | null;
  samples: number;
}

/** Marks index rows that hold clean PDF text. Change it when the PDF cleaning rules change. */
const PDF_INDEX_PREFIX = 'pdf-clean-1:';

function indexKey(bytes: Uint8Array, ext: string): string {
  return ext === '.pdf' ? `${PDF_INDEX_PREFIX}${sha256Bytes(bytes)}` : sha256Bytes(bytes);
}

/** Search snippets go to the model, so a PDF is indexed without its hidden text. */
async function extractIndexText(bytes: Uint8Array, ext: string): Promise<string> {
  if (ext === '.pdf') return (await extractPdfForModel(bytes)).text ?? '';
  return (await extractDocument(bytes, ext.slice(1))).body ?? '';
}

const LOCALITY_RANK: Readonly<Record<MatterLocality, number>> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};

const MODE_RANK: Readonly<Record<InteractionMode, number>> = {
  working: 0,
  supervised: 1,
  advisory: 2,
};

export function stricterLocality(a: MatterLocality, b: MatterLocality): MatterLocality {
  return LOCALITY_RANK[a] >= LOCALITY_RANK[b] ? a : b;
}

export function stricterMode(a: InteractionMode, b: InteractionMode): InteractionMode {
  return MODE_RANK[a] >= MODE_RANK[b] ? a : b;
}

const SCHEMA_SQL = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matters (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'working',
  locality TEXT NOT NULL DEFAULT 'standard',
  interaction_mode TEXT NOT NULL DEFAULT 'working',
  counterparty TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  matter_id TEXT REFERENCES matters(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT 'New conversation',
  task TEXT,
  min_locality TEXT NOT NULL DEFAULT 'standard',
  reasoning_effort TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  policy_locality TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread ON thread_events(thread_id, seq);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  owner_pid INTEGER,
  status TEXT NOT NULL,
  provider_id TEXT,
  task TEXT NOT NULL,
  route_reason TEXT,
  policy_locality TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, started_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  target_path TEXT,
  rationale TEXT NOT NULL,
  proposed_content TEXT,
  expected_version TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS authority_receipts (
  id TEXT PRIMARY KEY,
  publisher TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  version_date TEXT NOT NULL,
  retrieved_at TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  notes_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_authority_key ON authority_receipts(key, retrieved_at DESC);

CREATE TABLE IF NOT EXISTS eval_results (
  id TEXT PRIMARY KEY,
  fixture_id TEXT NOT NULL,
  task TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  score REAL NOT NULL,
  cost_usd REAL,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_docs (
  path TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  matter_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mtime_ms REAL NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  path UNINDEXED,
  title,
  body,
  tokenize = 'porter unicode61'
);
`;

const BOOLEAN_OPERATORS = new Set(['or', 'and', 'not']);

function nowIso(): string {
  return new Date().toISOString();
}

function deriveTitle(path: string, body: string): string {
  const heading = /^#\s+(.+)$/m.exec(body);
  if (heading) return heading[1]!.trim().slice(0, 120);
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.[^.]+$/, '');
}

function toFtsQuery(raw: string): string | null {
  // Preserve dotted section tokens like `7.2` as well as alphanumeric words.
  const rawTokens = raw.match(/[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*/gu) ?? [];
  const filtered = rawTokens
    .map(t => t.toLowerCase())
    .filter(t => t.length > 0 && !BOOLEAN_OPERATORS.has(t))
    .slice(0, 12);
  if (filtered.length === 0) return null;
  return filtered
    .map(t => (t.includes('.') ? `"${t.replace(/"/g, '')}"` : `"${t.replace(/"/g, '')}"*`))
    .join(' OR ');
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export class StateDb {
  readonly db: Database;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = dirname(dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* ignore */
      }
    }
    this.db = new Database(dbPath);
    this.db.exec(SCHEMA_SQL);
    // Additive migrations when opening an older v2 db
    const runCols = this.db.query(`PRAGMA table_info(runs)`).all() as Array<{ name: string }>;
    if (!runCols.some(c => c.name === 'owner_pid')) {
      this.db.exec(`ALTER TABLE runs ADD COLUMN owner_pid INTEGER`);
    }
    const threadCols = this.db.query(`PRAGMA table_info(threads)`).all() as Array<{ name: string }>;
    if (!threadCols.some(c => c.name === 'min_locality')) {
      this.db.exec(`ALTER TABLE threads ADD COLUMN min_locality TEXT NOT NULL DEFAULT 'standard'`);
    }
    if (!threadCols.some(c => c.name === 'reasoning_effort')) {
      this.db.exec(`ALTER TABLE threads ADD COLUMN reasoning_effort TEXT`);
    }
    const eventCols = this.db.query(`PRAGMA table_info(thread_events)`).all() as Array<{ name: string }>;
    if (!eventCols.some(c => c.name === 'policy_locality')) {
      this.db.exec(`ALTER TABLE thread_events ADD COLUMN policy_locality TEXT`);
    }
    const approvalCols = this.db.query(`PRAGMA table_info(approvals)`).all() as Array<{ name: string }>;
    for (const col of ['original_content', 'base_content', 'source_context_json']) {
      if (!approvalCols.some(c => c.name === col)) {
        this.db.exec(`ALTER TABLE approvals ADD COLUMN ${col} TEXT`);
      }
    }
    // Older versions indexed PDF text that a reader cannot see. Remove those rows; the next index run adds clean ones.
    // Read first: each CLI process opens this database, and an unneeded write here would make them contend for its lock.
    const stale = `lower(path) LIKE '%.pdf' AND sha256 NOT LIKE '${PDF_INDEX_PREFIX}%'`;
    if (this.db.query(`SELECT 1 FROM search_docs WHERE ${stale} LIMIT 1`).get()) {
      this.db
        .transaction(() => {
          this.db.exec(`DELETE FROM search_fts WHERE path IN (SELECT path FROM search_docs WHERE ${stale})`);
          this.db.exec(`DELETE FROM search_docs WHERE ${stale}`);
        })
        .immediate();
    }
    this.db.query(`INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '2')`).run();
    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        /* ignore */
      }
    }
  }

  static forWorkspace(workspaceRoot: string): StateDb {
    return new StateDb(join(workspaceRoot, '.counsel', 'state.db'));
  }

  close(): void {
    this.db.close();
  }

  /** Marks only runs whose owner PID is dead as `'failed'`, never touching live runs in sibling processes (H6). */
  reconcileStaleRuns(): number {
    const running = this.db
      .query(`SELECT id, owner_pid FROM runs WHERE status = 'running'`)
      .all() as Array<{ id: string; owner_pid: number | null }>;
    let reconciled = 0;
    const now = nowIso();
    for (const r of running) {
      if (r.owner_pid !== null && isPidAlive(r.owner_pid)) continue;
      this.db
        .query(`UPDATE runs SET status = 'failed', error = 'interrupted by shutdown', finished_at = ? WHERE id = ? AND status = 'running'`)
        .run(now, r.id);
      reconciled++;
    }
    return reconciled;
  }

  // ── Matters ──────────────────────────────────────────────────────────────

  createMatter(input: {
    id?: string;
    title: string;
    counterparty?: string;
    locality: MatterLocality;
    interactionMode?: InteractionMode;
  }): MatterRecord {
    const now = nowIso();
    const id =
      input.id ??
      input.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) +
        '-' +
        randomUUID().slice(0, 6);
    const interactionMode = input.interactionMode ?? 'working';
    this.db
      .query(
        `INSERT INTO matters (id, title, stage, locality, interaction_mode, counterparty, created_at, updated_at)
         VALUES (?, ?, 'working', ?, ?, ?, ?, ?)`,
      )
      .run(id, input.title, input.locality, interactionMode, input.counterparty ?? null, now, now);
    return this.getMatter(id)!;
  }

  /**
   * Rebuilds/reconciles matters from BOTH folder matters (`matters/<id>/matter.md`)
   * and single-file matters (`matters/<id>.md`) on disk (H1).
   * When both DB and disk have policy fields, the STRICTER posture wins.
   */
  syncMattersFromWorkspace(workspace: WorkspaceStore, workspaceDefault: MatterLocality = 'standard'): number {
    let synced = 0;
    for (const entry of workspace.list('matters')) {
      let matterId: string;
      let mdPath: string;
      if (entry.kind === 'dir') {
        matterId = foldSegment(entry.path.slice('matters/'.length));
        mdPath = `${entry.path}/matter.md`;
        if (!workspace.exists(mdPath)) continue;
      } else if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
        matterId = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
        mdPath = entry.path;
      } else {
        continue;
      }
      let text: string;
      try {
        text = workspace.readText(mdPath);
      } catch {
        continue;
      }
      const { frontmatter, body } = parseFrontmatter(text);
      const diskPolicy = parseDocumentPrivacyPolicy(text);
      const diskLocality: MatterLocality = diskPolicy.locality ?? workspaceDefault;
      const diskMode: InteractionMode = diskPolicy.interactionMode ?? 'working';
      const stageRaw = String(frontmatter['stage'] ?? 'working');
      const stage: MatterRecord['stage'] =
        stageRaw === 'intake' || stageRaw === 'closed' ? stageRaw : 'working';
      const title = String(frontmatter['title'] ?? deriveTitle(mdPath, body));
      const counterparty = frontmatter['counterparty'] ? String(frontmatter['counterparty']) : null;

      const existing = this.getMatter(matterId);
      const now = nowIso();
      if (!existing) {
        this.db
          .query(
            `INSERT INTO matters (id, title, stage, locality, interaction_mode, counterparty, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(matterId, title, stage, diskLocality, diskMode, counterparty, now, now);
        synced++;
      } else {
        const mergedLoc = stricterLocality(existing.locality, diskLocality);
        const mergedMode = stricterMode(existing.interactionMode, diskMode);
        if (mergedLoc !== existing.locality || mergedMode !== existing.interactionMode) {
          this.db
            .query(`UPDATE matters SET locality = ?, interaction_mode = ?, updated_at = ? WHERE id = ?`)
            .run(mergedLoc, mergedMode, now, matterId);
          synced++;
        }
      }
    }
    return synced;
  }

  getMatter(id: string): MatterRecord | null {
    const folded = foldSegment(id);
    const row = (this.db.query(`SELECT * FROM matters WHERE id = ?`).get(id) ??
      this.db.query(`SELECT * FROM matters WHERE lower(id) = ?`).get(folded)) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      title: String(row.title),
      stage: row.stage as MatterRecord['stage'],
      locality: row.locality as MatterLocality,
      interactionMode: row.interaction_mode as InteractionMode,
      counterparty: (row.counterparty as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listMatters(): MatterRecord[] {
    const rows = this.db.query(`SELECT * FROM matters ORDER BY updated_at DESC`).all() as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: String(row.id),
      title: String(row.title),
      stage: row.stage as MatterRecord['stage'],
      locality: row.locality as MatterLocality,
      interactionMode: row.interaction_mode as InteractionMode,
      counterparty: (row.counterparty as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  updateMatterPolicy(
    id: string,
    patch: { locality?: MatterLocality; interactionMode?: InteractionMode; stage?: MatterRecord['stage'] },
  ): MatterRecord {
    const existing = this.getMatter(id);
    if (!existing) throw new Error(`unknown matter: ${id}`);
    const now = nowIso();
    this.db
      .query(`UPDATE matters SET locality = ?, interaction_mode = ?, stage = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.locality ?? existing.locality,
        patch.interactionMode ?? existing.interactionMode,
        patch.stage ?? existing.stage,
        now,
        id,
      );
    return this.getMatter(id)!;
  }

  /**
   * Resolves effective matter policy. Fails closed (throws) if a non-null
   * `matterId` does not exist, and reconciles against `matter.md` on disk if
   * `workspace` is supplied (stricter posture always wins).
   */
  policyForMatter(
    matterId: string | null,
    workspaceDefault: MatterLocality = 'standard',
    workspace?: WorkspaceStore,
  ): MatterPolicy {
    if (matterId !== null) {
      const m = this.getMatter(matterId);
      if (!m) {
        throw new Error(`unknown matter "${matterId}": refusing to fall back to standard policy`);
      }
      let locality = stricterLocality(m.locality, workspaceDefault);
      let interactionMode = m.interactionMode;
      const warnings: string[] = [];
      if (workspace) {
        const folded = foldSegment(matterId);
        const candidates: string[] = [];
        for (const entry of workspace.list('matters')) {
          const entryId = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
          if (entryId !== folded) continue;
          if (entry.kind === 'dir' && workspace.exists(`${entry.path}/matter.md`)) {
            candidates.push(`${entry.path}/matter.md`);
          } else if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
            candidates.push(entry.path);
          }
        }
        for (const mdPath of candidates) {
          const disk = parseDocumentPrivacyPolicy(workspace.readText(mdPath));
          if (disk.locality) locality = stricterLocality(locality, disk.locality);
          if (disk.interactionMode) interactionMode = stricterMode(interactionMode, disk.interactionMode);
          warnings.push(...disk.warnings.map(w => `${mdPath}: ${w}`));
        }
      }
      return {
        locality,
        interactionMode,
        source: 'matter',
        matterId: m.id,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    return {
      locality: workspaceDefault,
      interactionMode: 'working',
      source: workspaceDefault === 'standard' ? 'default' : 'workspace',
    };
  }

  // ── Threads & Events ─────────────────────────────────────────────────────

  createThread(input: { title?: string; matterId?: string; task?: TaskId; reasoningEffort?: ReasoningEffort } = {}): ThreadRecord {
    const id = randomUUID();
    const now = nowIso();
    const effort = input.reasoningEffort ? ReasoningEffort.parse(input.reasoningEffort) : null;
    this.db
      .query(
        `INSERT INTO threads (id, matter_id, title, task, reasoning_effort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.matterId ?? null, input.title?.trim() || 'New conversation', input.task ?? null, effort, now, now);
    return this.getThread(id)!;
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.db.query(`SELECT * FROM threads WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!row) return null;
    const parsedEffort = ReasoningEffort.safeParse(row.reasoning_effort);
    return {
      id: String(row.id),
      matterId: (row.matter_id as string | null) ?? null,
      title: String(row.title),
      task: (row.task as TaskId | null) ?? null,
      reasoningEffort: parsedEffort.success ? parsedEffort.data : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listThreads(matterId?: string): ThreadRecord[] {
    const rows = (matterId
      ? this.db.query(`SELECT * FROM threads WHERE matter_id = ? ORDER BY updated_at DESC`).all(matterId)
      : this.db.query(`SELECT * FROM threads ORDER BY updated_at DESC`).all()) as Array<Record<string, unknown>>;
    return rows.map(row => {
      const parsedEffort = ReasoningEffort.safeParse(row.reasoning_effort);
      return {
        id: String(row.id),
        matterId: (row.matter_id as string | null) ?? null,
        title: String(row.title),
        task: (row.task as TaskId | null) ?? null,
        reasoningEffort: parsedEffort.success ? parsedEffort.data : null,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    });
  }

  setThreadReasoningEffort(threadId: string, effort: ReasoningEffort | null): ThreadRecord {
    const parsed = effort === null ? null : ReasoningEffort.parse(effort);
    const now = nowIso();
    this.db.query(`UPDATE threads SET reasoning_effort = ?, updated_at = ? WHERE id = ?`).run(parsed, now, threadId);
    const updated = this.getThread(threadId);
    if (!updated) throw new Error(`unknown thread: ${threadId}`);
    return updated;
  }

  appendEvent(
    threadId: string,
    type: string,
    payload: unknown,
    runId?: string,
    policyLocality?: MatterLocality,
  ): StoredThreadEvent {
    const now = nowIso();
    const res = this.db
      .query(
        `INSERT INTO thread_events (thread_id, run_id, type, payload_json, policy_locality, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(threadId, runId ?? null, type, JSON.stringify(payload), policyLocality ?? null, now);
    if (policyLocality) {
      this.tightenThreadLocality(threadId, policyLocality);
    }
    this.db.query(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(now, threadId);
    return {
      seq: Number(res.lastInsertRowid),
      threadId,
      runId: runId ?? null,
      type,
      payload,
      policyLocality: policyLocality ?? null,
      createdAt: now,
    };
  }

  listEvents(threadId: string, afterSeq = 0): StoredThreadEvent[] {
    const rows = this.db
      .query(`SELECT * FROM thread_events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`)
      .all(threadId, afterSeq) as Array<Record<string, unknown>>;
    return rows.map(r => {
      const rawLoc = r.policy_locality as string | null | undefined;
      const parsedLoc = rawLoc ? MatterLocality.safeParse(rawLoc) : null;
      return {
        seq: Number(r.seq),
        threadId: String(r.thread_id),
        runId: (r.run_id as string | null) ?? null,
        type: String(r.type),
        payload: JSON.parse(String(r.payload_json)),
        policyLocality: rawLoc ? (parsedLoc?.success ? parsedLoc.data : 'local_only') : null,
        createdAt: String(r.created_at),
      };
    });
  }

  // ── Runs ─────────────────────────────────────────────────────────────────

  createRun(input: {
    id?: string;
    parentRunId?: string;
    threadId: string;
    providerId?: string;
    task: TaskId;
    routeReason?: string;
    policyLocality: MatterLocality;
  }): RunRecord {
    const id = input.id ?? randomUUID();
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO runs (id, parent_run_id, thread_id, owner_pid, status, provider_id, task, route_reason, policy_locality, started_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.parentRunId ?? null,
        input.threadId,
        process.pid,
        input.providerId ?? null,
        input.task,
        input.routeReason ?? null,
        input.policyLocality,
        now,
      );
    this.tightenThreadLocality(input.threadId, input.policyLocality);
    return this.getRun(id)!;
  }

  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      providerId: string;
      routeReason: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      error: string | null;
      finishedAt: string;
    }>,
  ): RunRecord {
    const cur = this.getRun(id);
    if (!cur) throw new Error(`unknown run: ${id}`);
    const nextStatus = patch.status ?? cur.status;
    // Clear any stale error when a run transitions to completed (H6).
    const nextError = patch.error !== undefined ? patch.error : nextStatus === 'completed' ? null : cur.error;
    this.db
      .query(
        `UPDATE runs SET status = ?, provider_id = ?, route_reason = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        nextStatus,
        patch.providerId ?? cur.providerId,
        patch.routeReason ?? cur.routeReason,
        patch.inputTokens ?? cur.inputTokens,
        patch.outputTokens ?? cur.outputTokens,
        patch.costUsd ?? cur.costUsd,
        nextError,
        patch.finishedAt ?? cur.finishedAt,
        id,
      );
    return this.getRun(id)!;
  }

  getRun(id: string): RunRecord | null {
    const r = this.db.query(`SELECT * FROM runs WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      parentRunId: (r.parent_run_id as string | null) ?? null,
      threadId: String(r.thread_id),
      status: r.status as RunStatus,
      providerId: (r.provider_id as string | null) ?? null,
      task: r.task as TaskId,
      routeReason: (r.route_reason as string | null) ?? null,
      policyLocality: r.policy_locality as MatterLocality,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      error: (r.error as string | null) ?? null,
      startedAt: String(r.started_at),
      finishedAt: (r.finished_at as string | null) ?? null,
    };
  }

  listRuns(threadId?: string): RunRecord[] {
    const rows = (threadId
      ? this.db.query(`SELECT id FROM runs WHERE thread_id = ? ORDER BY started_at DESC`).all(threadId)
      : this.db.query(`SELECT id FROM runs ORDER BY started_at DESC LIMIT 100`).all()) as Array<{ id: string }>;
    return rows.map(r => this.getRun(r.id)!);
  }

  /**
   * Monotonically tightens a thread's persisted `min_locality` (never weakens).
   * Ensures thread-level history locks survive batch summaries, partial runs, and restarts (G1/H1).
   */
  tightenThreadLocality(threadId: string, locality: MatterLocality): MatterLocality {
    const row = this.db.query(`SELECT min_locality FROM threads WHERE id = ?`).get(threadId) as
      | { min_locality: string | null }
      | null;
    if (!row) return locality;
    const parsedCur = MatterLocality.safeParse(row.min_locality ?? 'standard');
    const cur: MatterLocality = parsedCur.success ? parsedCur.data : 'local_only';
    const next = stricterLocality(cur, locality);
    if (next !== cur) {
      this.db.query(`UPDATE threads SET min_locality = ? WHERE id = ?`).run(next, threadId);
    }
    return next;
  }

  /**
   * Monotonically tightens a run's persisted `policy_locality` and its owning thread's
   * `min_locality` (never weakens). Called synchronously before returning stricter
   * Practice/library content to a model so thread history cannot later be replayed to a
   * weaker provider (G1/H1).
   */
  tightenRunLocality(runId: string, locality: MatterLocality): MatterLocality {
    const cur = this.getRun(runId);
    if (!cur) return locality;
    const next = stricterLocality(cur.policyLocality, locality);
    if (next !== cur.policyLocality) {
      this.db.query(`UPDATE runs SET policy_locality = ? WHERE id = ?`).run(next, runId);
    }
    this.tightenThreadLocality(cur.threadId, next);
    return next;
  }

  /**
   * Returns the strictest locality persisted across `threads.min_locality`, all `runs`,
   * and all `thread_events` in `threadId` (default `'standard'` when none exist).
   * Fails closed to `'local_only'` on unrecognized values OR any assistant event lacking
   * both `run_id` and `policy_locality` (G1/H1).
   */
  strictestThreadLocality(threadId: string): MatterLocality {
    let strictest: MatterLocality = 'standard';
    const threadRow = this.db.query(`SELECT min_locality FROM threads WHERE id = ?`).get(threadId) as
      | { min_locality: string | null }
      | null;
    if (threadRow?.min_locality) {
      const parsed = MatterLocality.safeParse(threadRow.min_locality);
      if (parsed.success) {
        strictest = stricterLocality(strictest, parsed.data);
      } else {
        return 'local_only';
      }
    }

    const runRows = this.db
      .query(`SELECT DISTINCT policy_locality FROM runs WHERE thread_id = ?`)
      .all(threadId) as Array<{ policy_locality: string }>;
    for (const r of runRows) {
      const parsed = MatterLocality.safeParse(r.policy_locality);
      if (parsed.success) {
        strictest = stricterLocality(strictest, parsed.data);
      } else {
        return 'local_only';
      }
    }

    const evRows = this.db
      .query(`SELECT DISTINCT policy_locality FROM thread_events WHERE thread_id = ? AND policy_locality IS NOT NULL`)
      .all(threadId) as Array<{ policy_locality: string }>;
    for (const r of evRows) {
      const parsed = MatterLocality.safeParse(r.policy_locality);
      if (parsed.success) {
        strictest = stricterLocality(strictest, parsed.data);
      } else {
        return 'local_only';
      }
    }

    const untaggedAssistant = this.db
      .query(
        `SELECT 1 FROM thread_events WHERE thread_id = ? AND type = 'assistant' AND run_id IS NULL AND policy_locality IS NULL LIMIT 1`,
      )
      .get(threadId);
    if (untaggedAssistant) {
      return 'local_only';
    }

    return strictest;
  }

  // ── Approvals (Atomic Claim Proposal Gate) ───────────────────────────────

  createApproval(input: {
    threadId: string;
    runId?: string;
    kind: ApprovalKind;
    targetPath?: string;
    rationale: string;
    proposedContent?: string;
    expectedVersion?: string | null;
    sourceContext?: ApprovalSourceContext | null;
  }): ApprovalRequest {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO approvals (id, thread_id, run_id, kind, status, target_path, rationale, proposed_content, expected_version, source_context_json, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.runId ?? null,
        input.kind,
        input.targetPath ?? null,
        input.rationale,
        input.proposedContent ?? null,
        input.expectedVersion === undefined ? null : input.expectedVersion,
        input.sourceContext ? JSON.stringify(input.sourceContext) : null,
        now,
      );
    return this.getApproval(id)!;
  }

  getApproval(id: string): ApprovalRequest | null {
    const r = this.db.query(`SELECT * FROM approvals WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      threadId: String(r.thread_id),
      ...(r.run_id ? { runId: String(r.run_id) } : {}),
      kind: r.kind as ApprovalKind,
      status: r.status as ApprovalStatus,
      ...(r.target_path ? { targetPath: String(r.target_path) } : {}),
      rationale: String(r.rationale),
      ...(r.proposed_content !== null ? { proposedContent: String(r.proposed_content) } : {}),
      expectedVersion: (r.expected_version as string | null) ?? null,
      createdAt: String(r.created_at),
      ...(r.decided_at ? { decidedAt: String(r.decided_at) } : {}),
    };
  }

  /** Returns the before/after texts of a decided file proposal, or `null` while it has no decision. */
  getApprovalEvidence(id: string): ApprovalEvidence | null {
    const approval = this.getApproval(id);
    if (!approval || (approval.status !== 'approved' && approval.status !== 'rejected')) return null;
    const row = this.db
      .query(`SELECT original_content, base_content, source_context_json FROM approvals WHERE id = ?`)
      .get(id) as {
      original_content: string | null;
      base_content: string | null;
      source_context_json: string | null;
    };
    return {
      approval,
      baseContent: row.base_content,
      proposedContent: row.original_content ?? approval.proposedContent ?? null,
      finalContent: approval.status === 'approved' ? (approval.proposedContent ?? null) : null,
      sourceContext: parseApprovalSourceContext(row.source_context_json),
    };
  }

  listApprovals(status?: ApprovalStatus): ApprovalRequest[] {
    const rows = (status
      ? this.db.query(`SELECT id FROM approvals WHERE status = ? ORDER BY created_at DESC`).all(status)
      : this.db.query(`SELECT id FROM approvals ORDER BY created_at DESC`).all()) as Array<{ id: string }>;
    return rows.map(r => this.getApproval(r.id)!);
  }

  /**
   * Atomically claims a pending approval before applying any filesystem write so
   * two concurrent processes cannot both decide the same approval.
   */
  decideApproval(
    id: string,
    decision: 'approve' | 'reject',
    workspace?: WorkspaceStore,
    opts?: { editedContent?: string },
  ): { approval: ApprovalRequest; version?: string; conflict?: { expected: string | null; actual: string | null } } {
    const now = nowIso();
    if (opts?.editedContent !== undefined) {
      const cur = this.getApproval(id);
      if (!cur) throw new Error(`unknown approval: ${id}`);
      if (cur.status !== 'pending') {
        throw new Error(`approval ${id} is already ${cur.status}`);
      }
      if (decision !== 'approve' || !cur.targetPath) {
        throw new Error(
          `editedContent is only supported when approving file-write proposals with a targetPath (approval "${id}" is kind "${cur.kind}").`,
        );
      }
    }

    // Keep the file text from before the decision, so the lawyer's correction can be read later.
    const readBase = (targetPath: string | undefined): string | null => {
      if (!workspace || !targetPath) return null;
      try {
        return workspace.exists(targetPath) ? workspace.readText(targetPath) : null;
      } catch {
        return null;
      }
    };

    if (decision === 'reject') {
      const claimed = this.db
        .query(
          `UPDATE approvals SET status = 'rejected', decided_at = ?, base_content = ? WHERE id = ? AND status = 'pending'`,
        )
        .run(now, readBase(this.getApproval(id)?.targetPath), id);
      if (Number(claimed.changes) === 0) {
        const cur = this.getApproval(id);
        if (!cur) throw new Error(`unknown approval: ${id}`);
        throw new Error(`approval ${id} is already ${cur.status}`);
      }
      return { approval: this.getApproval(id)! };
    }

    // Atomically claim as `processing` so no concurrent reject/approve can race the write.
    const claimed = this.db
      .query(`UPDATE approvals SET status = 'processing' WHERE id = ? AND status = 'pending'`)
      .run(id);
    if (Number(claimed.changes) === 0) {
      const cur = this.getApproval(id);
      if (!cur) throw new Error(`unknown approval: ${id}`);
      throw new Error(`approval ${id} is already ${cur.status}`);
    }

    const existing = this.getApproval(id)!;
    const finalContent = opts?.editedContent !== undefined ? opts.editedContent : existing.proposedContent;
    if (existing.targetPath && finalContent !== undefined) {
      if (!workspace) {
        this.db.query(`UPDATE approvals SET status = 'pending' WHERE id = ?`).run(id);
        throw new Error('workspace is required to apply file approval');
      }
      const baseContent = readBase(existing.targetPath);
      try {
        const version = workspace.writeText(existing.targetPath, finalContent, {
          expectedVersion: existing.expectedVersion ?? null,
        });
        this.db
          .query(
            `UPDATE approvals SET status = 'approved', proposed_content = ?, original_content = ?, base_content = ?, decided_at = ? WHERE id = ?`,
          )
          .run(finalContent, existing.proposedContent ?? null, baseContent, now, id);
        return { approval: this.getApproval(id)!, version };
      } catch (err) {
        if (err instanceof WorkspaceConflictError) {
          this.db.query(`UPDATE approvals SET status = 'conflict', decided_at = ? WHERE id = ?`).run(now, id);
          return {
            approval: this.getApproval(id)!,
            conflict: { expected: err.expected, actual: err.actual },
          };
        }
        this.db.query(`UPDATE approvals SET status = 'pending' WHERE id = ?`).run(id);
        throw err;
      }
    }

    this.db.query(`UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?`).run(now, id);
    return { approval: this.getApproval(id)! };
  }

  // ── Authority Receipts ───────────────────────────────────────────────────

  saveAuthorityReceipt(input: Omit<AuthorityReceiptRecord, 'id'>): AuthorityReceiptRecord {
    const id = randomUUID();
    this.db
      .query(
        `INSERT INTO authority_receipts (id, publisher, key, title, url, version_date, retrieved_at, sha256, body_text, notes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.publisher,
        input.key,
        input.title,
        input.url,
        input.versionDate,
        input.retrievedAt,
        input.sha256,
        input.bodyText,
        JSON.stringify(input.notes),
      );
    return { id, ...input };
  }

  listAuthorityReceipts(limit = 50): AuthorityReceiptRecord[] {
    const rows = this.db
      .query(`SELECT * FROM authority_receipts ORDER BY retrieved_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      publisher: String(r.publisher),
      key: String(r.key),
      title: String(r.title),
      url: String(r.url),
      versionDate: String(r.version_date),
      retrievedAt: String(r.retrieved_at),
      sha256: String(r.sha256),
      bodyText: String(r.body_text),
      notes: JSON.parse(String(r.notes_json)) as string[],
    }));
  }

  // ── Eval Scoreboard ──────────────────────────────────────────────────────

  recordEvalResult(input: {
    fixtureId: string;
    task: TaskId;
    providerId: string;
    score: number;
    costUsd?: number | null;
    durationMs?: number | null;
  }): void {
    this.db
      .query(
        `INSERT INTO eval_results (id, fixture_id, task, provider_id, score, cost_usd, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.fixtureId,
        input.task,
        input.providerId,
        input.score,
        input.costUsd ?? null,
        input.durationMs ?? null,
        nowIso(),
      );
  }

  scoresForTask(task: TaskId): EvalScoreRow[] {
    const rows = this.db
      .query(`SELECT provider_id, score, cost_usd, duration_ms FROM eval_results WHERE task = ?`)
      .all(task) as Array<{ provider_id: string; score: number; cost_usd: number | null; duration_ms: number | null }>;

    const byProvider = new Map<string, { scores: number[]; costs: number[]; durations: number[] }>();
    for (const r of rows) {
      let bucket = byProvider.get(r.provider_id);
      if (!bucket) {
        bucket = { scores: [], costs: [], durations: [] };
        byProvider.set(r.provider_id, bucket);
      }
      bucket.scores.push(Number(r.score));
      if (r.cost_usd !== null) bucket.costs.push(Number(r.cost_usd));
      if (r.duration_ms !== null) bucket.durations.push(Number(r.duration_ms));
    }

    const out: EvalScoreRow[] = [];
    for (const [providerId, b] of byProvider.entries()) {
      const meanScore = b.scores.reduce((s, n) => s + n, 0) / b.scores.length;
      const meanCostUsd = b.costs.length > 0 ? b.costs.reduce((s, n) => s + n, 0) / b.costs.length : null;
      out.push({
        providerId,
        task,
        meanScore,
        meanCostUsd,
        medianMs: median(b.durations),
        samples: b.scores.length,
      });
    }
    return out.sort((a, b) => b.meanScore - a.meanScore);
  }

  /** Consumes a single-use approved `tool_call` approval matching `(threadId, toolSignature)` (M4). */
  consumeApprovedToolCall(threadId: string, signature: string): boolean {
    const row = this.db
      .query(
        `SELECT id FROM approvals WHERE thread_id = ? AND kind = 'tool_call' AND status = 'approved' AND proposed_content = ? ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(threadId, signature) as { id: string } | null;
    if (!row) return false;
    const res = this.db
      .query(`UPDATE approvals SET status = 'consumed' WHERE id = ? AND status = 'approved'`)
      .run(row.id);
    return Number(res.changes) === 1;
  }

  /** Fast single-file index update called after writes/uploads/redlines (H10). */
  async indexFile(workspace: WorkspaceStore, relPath: string): Promise<boolean> {
    const { normalized } = workspace.resolveSafe(relPath);
    if (isEvalPath(normalized) || isKernelPath(normalized)) return false;
    if (!workspace.exists(normalized)) return false;
    const ext = extname(normalized).toLowerCase();
    const isText = WorkspaceStore.isTextFile(normalized);
    const isDocx = ext === '.docx';
    const isPdf = ext === '.pdf';
    if (!isText && !isDocx && !isPdf) return false;
    const bytes = workspace.readBytes(normalized);
    const hash = indexKey(bytes, ext);
    let body = '';
    if (isText) {
      body = new TextDecoder('utf-8').decode(bytes);
    } else {
      try {
        body = await extractIndexText(bytes, ext);
      } catch {
        return false;
      }
    }
    const { kind, matterId } = workspace.classifyPath(normalized);
    const title = deriveTitle(normalized, body);
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT OR REPLACE INTO search_docs (path, kind, matter_id, title, body, sha256, mtime_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(normalized, kind, matterId ?? null, title, body, hash, Date.now());
      this.db.query(`DELETE FROM search_fts WHERE path = ?`).run(normalized);
      this.db.query(`INSERT INTO search_fts (path, title, body) VALUES (?, ?, ?)`).run(normalized, title, body);
    })();
    return true;
  }

  hasIndexedDocs(): boolean {
    const row = this.db.query(`SELECT COUNT(*) AS n FROM search_docs`).get() as { n: number };
    return row.n > 0;
  }

  // ── Incremental SQLite FTS5 Search Index ─────────────────────────────────

  async indexWorkspace(workspace: WorkspaceStore): Promise<{ indexed: number; removed: number; failed: number }> {
    const files = workspace.walkFiles('.');
    const existingRows = this.db.query(`SELECT path, sha256 FROM search_docs`).all() as Array<{
      path: string;
      sha256: string;
    }>;
    const existingMap = new Map(existingRows.map(r => [r.path, r.sha256]));
    const seen = new Set<string>();
    let indexed = 0;
    let failed = 0;

    for (const file of files) {
      if (isEvalPath(file.path) || isKernelPath(file.path)) continue;
      seen.add(file.path);
      const ext = extname(file.path).toLowerCase();
      const isText = WorkspaceStore.isTextFile(file.path);
      const isDocx = ext === '.docx';
      const isPdf = ext === '.pdf';
      if (!isText && !isDocx && !isPdf) continue;

      let bytes: Uint8Array;
      try {
        bytes = workspace.readBytes(file.path);
      } catch {
        failed++;
        continue;
      }
      const hash = indexKey(bytes, ext);
      if (existingMap.get(file.path) === hash) continue;

      let body = '';
      if (isText) {
        body = new TextDecoder('utf-8').decode(bytes);
      } else {
        try {
          body = await extractIndexText(bytes, ext);
        } catch {
          // Do NOT cache failed extraction with its sha256 so future runs can retry.
          failed++;
          continue;
        }
      }

      const { kind, matterId } = workspace.classifyPath(file.path);
      const title = deriveTitle(file.path, body);
      this.db.transaction(() => {
        this.db
          .query(
            `INSERT OR REPLACE INTO search_docs (path, kind, matter_id, title, body, sha256, mtime_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(file.path, kind, matterId ?? null, title, body, hash, file.mtimeMs);
        this.db.query(`DELETE FROM search_fts WHERE path = ?`).run(file.path);
        this.db.query(`INSERT INTO search_fts (path, title, body) VALUES (?, ?, ?)`).run(file.path, title, body);
      })();
      indexed++;
    }

    let removed = 0;
    for (const oldPath of existingMap.keys()) {
      if (!seen.has(oldPath)) {
        this.db.transaction(() => {
          this.db.query(`DELETE FROM search_docs WHERE path = ?`).run(oldPath);
          this.db.query(`DELETE FROM search_fts WHERE path = ?`).run(oldPath);
        })();
        removed++;
      }
    }
    return { indexed, removed, failed };
  }

  search(
    query: string,
    opts: {
      kind?: string;
      matterId?: string;
      excludeMatterIds?: ReadonlySet<string>;
      excludePaths?: ReadonlySet<string>;
      limit?: number;
    } = {},
  ): SearchHit[] {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const limit = Math.min(opts.limit ?? 25, 100);
    const clauses = [`search_fts MATCH ?`];
    const params: Array<string | number> = [fts];
    if (opts.kind) {
      clauses.push(`d.kind = ?`);
      params.push(opts.kind);
    }
    if (opts.matterId) {
      clauses.push(`lower(d.matter_id) = ?`);
      params.push(foldSegment(opts.matterId));
    }
    if (opts.excludeMatterIds && opts.excludeMatterIds.size > 0) {
      const excluded = [...opts.excludeMatterIds].map(foldSegment);
      const placeholders = excluded.map(() => '?').join(', ');
      clauses.push(`(d.matter_id IS NULL OR lower(d.matter_id) NOT IN (${placeholders}))`);
      params.push(...excluded);
    }
    const excludedPathSet =
      opts.excludePaths && opts.excludePaths.size > 0
        ? new Set([...opts.excludePaths].map(p => p.normalize('NFKC').toLowerCase()))
        : null;
    if (excludedPathSet && excludedPathSet.size > 0) {
      const excluded = [...excludedPathSet];
      const placeholders = excluded.map(() => '?').join(', ');
      clauses.push(`lower(d.path) NOT IN (${placeholders})`);
      params.push(...excluded);
    }
    params.push(limit);

    const sql = `
      SELECT d.path, d.kind, d.matter_id, d.title,
             snippet(search_fts, 2, '[', ']', '…', 20) AS snippet,
             bm25(search_fts) AS rank
      FROM search_fts
      JOIN search_docs d ON d.path = search_fts.path
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC
      LIMIT ?
    `;
    const rows = this.db.query(sql).all(...params) as Array<Record<string, unknown>>;
    return rows
      .filter(r => !excludedPathSet || !excludedPathSet.has(String(r.path).normalize('NFKC').toLowerCase()))
      .map(r => ({
        path: String(r.path),
        kind: String(r.kind),
        matterId: (r.matter_id as string | null) ?? null,
        title: String(r.title),
        snippet: String(r.snippet ?? ''),
        rank: Number(r.rank),
      }));
  }

  /** Helper for persisting a RunEvent cleanly onto a thread. */
  appendRunEvent(threadId: string, runId: string, event: RunEvent): StoredThreadEvent {
    return this.appendEvent(threadId, event.type, event, runId);
  }
}
