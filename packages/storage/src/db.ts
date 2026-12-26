import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type {
  ApprovalKind,
  ApprovalRequest,
  ApprovalStatus,
  InteractionMode,
  MatterLocality,
  MatterPolicy,
  RunEvent,
  RunStatus,
  TaskId,
} from '@counsel-os/contracts';
import { extractDocument } from '@counsel-os/documents';
import { WorkspaceConflictError, WorkspaceStore, sha256Bytes } from './workspace';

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
  createdAt: string;
  updatedAt: string;
}

export interface StoredThreadEvent {
  seq: number;
  threadId: string;
  runId: string | null;
  type: string;
  payload: unknown;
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

export interface EvalScoreRow {
  providerId: string;
  task: TaskId;
  meanScore: number;
  meanCostUsd: number | null;
  medianMs: number | null;
  samples: number;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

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
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread ON thread_events(thread_id, seq);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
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
  const tokens = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(t => t.length >= 2)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map(t => `"${t}"*`).join(' OR ');
}

export class StateDb {
  readonly db: Database;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec(SCHEMA_SQL);
    this.db.query(`INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '2')`).run();
  }

  static forWorkspace(workspaceRoot: string): StateDb {
    return new StateDb(join(workspaceRoot, '.counsel', 'state.db'));
  }

  close(): void {
    this.db.close();
  }

  // ── Matters ──────────────────────────────────────────────────────────────

  createMatter(input: {
    id?: string;
    title: string;
    counterparty?: string;
    locality?: MatterLocality;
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
    const locality = input.locality ?? 'standard';
    const interactionMode = input.interactionMode ?? 'working';
    this.db
      .query(
        `INSERT INTO matters (id, title, stage, locality, interaction_mode, counterparty, created_at, updated_at)
         VALUES (?, ?, 'working', ?, ?, ?, ?, ?)`,
      )
      .run(id, input.title, locality, interactionMode, input.counterparty ?? null, now, now);
    return this.getMatter(id)!;
  }

  getMatter(id: string): MatterRecord | null {
    const row = this.db.query(`SELECT * FROM matters WHERE id = ?`).get(id) as Record<string, unknown> | null;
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

  updateMatterPolicy(id: string, patch: { locality?: MatterLocality; interactionMode?: InteractionMode; stage?: MatterRecord['stage'] }): MatterRecord {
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

  policyForMatter(matterId: string | null, workspaceDefault: MatterLocality = 'standard'): MatterPolicy {
    if (matterId) {
      const m = this.getMatter(matterId);
      if (m) {
        return {
          locality: m.locality,
          interactionMode: m.interactionMode,
          source: 'matter',
          matterId: m.id,
        };
      }
    }
    return {
      locality: workspaceDefault,
      interactionMode: 'working',
      source: workspaceDefault === 'standard' ? 'default' : 'workspace',
    };
  }

  // ── Threads & Events ─────────────────────────────────────────────────────

  createThread(input: { title?: string; matterId?: string; task?: TaskId } = {}): ThreadRecord {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .query(`INSERT INTO threads (id, matter_id, title, task, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, input.matterId ?? null, input.title?.trim() || 'New conversation', input.task ?? null, now, now);
    return this.getThread(id)!;
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.db.query(`SELECT * FROM threads WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      matterId: (row.matter_id as string | null) ?? null,
      title: String(row.title),
      task: (row.task as TaskId | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listThreads(matterId?: string): ThreadRecord[] {
    const rows = (matterId
      ? this.db.query(`SELECT * FROM threads WHERE matter_id = ? ORDER BY updated_at DESC`).all(matterId)
      : this.db.query(`SELECT * FROM threads ORDER BY updated_at DESC`).all()) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: String(row.id),
      matterId: (row.matter_id as string | null) ?? null,
      title: String(row.title),
      task: (row.task as TaskId | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  appendEvent(threadId: string, type: string, payload: unknown, runId?: string): StoredThreadEvent {
    const now = nowIso();
    const res = this.db
      .query(`INSERT INTO thread_events (thread_id, run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(threadId, runId ?? null, type, JSON.stringify(payload), now);
    this.db.query(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(now, threadId);
    return {
      seq: Number(res.lastInsertRowid),
      threadId,
      runId: runId ?? null,
      type,
      payload,
      createdAt: now,
    };
  }

  listEvents(threadId: string, afterSeq = 0): StoredThreadEvent[] {
    const rows = this.db
      .query(`SELECT * FROM thread_events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`)
      .all(threadId, afterSeq) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      seq: Number(r.seq),
      threadId: String(r.thread_id),
      runId: (r.run_id as string | null) ?? null,
      type: String(r.type),
      payload: JSON.parse(String(r.payload_json)),
      createdAt: String(r.created_at),
    }));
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
        `INSERT INTO runs (id, parent_run_id, thread_id, status, provider_id, task, route_reason, policy_locality, started_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.parentRunId ?? null,
        input.threadId,
        input.providerId ?? null,
        input.task,
        input.routeReason ?? null,
        input.policyLocality,
        now,
      );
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
      error: string;
      finishedAt: string;
    }>,
  ): RunRecord {
    const cur = this.getRun(id);
    if (!cur) throw new Error(`unknown run: ${id}`);
    this.db
      .query(
        `UPDATE runs SET status = ?, provider_id = ?, route_reason = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.providerId ?? cur.providerId,
        patch.routeReason ?? cur.routeReason,
        patch.inputTokens ?? cur.inputTokens,
        patch.outputTokens ?? cur.outputTokens,
        patch.costUsd ?? cur.costUsd,
        patch.error ?? cur.error,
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
      ? this.db.query(`SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC`).all(threadId)
      : this.db.query(`SELECT * FROM runs ORDER BY started_at DESC LIMIT 100`).all()) as Array<Record<string, unknown>>;
    return rows.map(r => this.getRun(String(r.id))!);
  }

  // ── Approvals (Proposal Gate) ────────────────────────────────────────────

  createApproval(input: {
    threadId: string;
    runId?: string;
    kind: ApprovalKind;
    targetPath?: string;
    rationale: string;
    proposedContent?: string;
    expectedVersion?: string | null;
  }): ApprovalRequest {
    const id = randomUUID();
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO approvals (id, thread_id, run_id, kind, status, target_path, rationale, proposed_content, expected_version, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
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

  listApprovals(status?: ApprovalStatus): ApprovalRequest[] {
    const rows = (status
      ? this.db.query(`SELECT id FROM approvals WHERE status = ? ORDER BY created_at DESC`).all(status)
      : this.db.query(`SELECT id FROM approvals ORDER BY created_at DESC`).all()) as Array<{ id: string }>;
    return rows.map(r => this.getApproval(r.id)!);
  }

  decideApproval(
    id: string,
    decision: 'approve' | 'reject',
    workspace?: WorkspaceStore,
  ): { approval: ApprovalRequest; version?: string; conflict?: { expected: string | null; actual: string | null } } {
    const existing = this.getApproval(id);
    if (!existing) throw new Error(`unknown approval: ${id}`);
    if (existing.status !== 'pending') {
      throw new Error(`approval ${id} is already ${existing.status}`);
    }
    const now = nowIso();
    if (decision === 'reject') {
      this.db.query(`UPDATE approvals SET status = 'rejected', decided_at = ? WHERE id = ?`).run(now, id);
      return { approval: this.getApproval(id)! };
    }
    if (existing.targetPath && existing.proposedContent !== undefined) {
      if (!workspace) throw new Error('workspace is required to apply file approval');
      try {
        const version = workspace.writeText(existing.targetPath, existing.proposedContent, {
          expectedVersion: existing.expectedVersion ?? null,
        });
        this.db.query(`UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?`).run(now, id);
        return { approval: this.getApproval(id)!, version };
      } catch (err) {
        if (err instanceof WorkspaceConflictError) {
          this.db.query(`UPDATE approvals SET status = 'conflict', decided_at = ? WHERE id = ?`).run(now, id);
          return {
            approval: this.getApproval(id)!,
            conflict: { expected: err.expected, actual: err.actual },
          };
        }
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
      .query(
        `SELECT provider_id, task, AVG(score) AS mean_score, AVG(cost_usd) AS mean_cost, AVG(duration_ms) AS mean_ms, COUNT(*) AS samples
         FROM eval_results WHERE task = ? GROUP BY provider_id ORDER BY mean_score DESC`,
      )
      .all(task) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      providerId: String(r.provider_id),
      task: r.task as TaskId,
      meanScore: Number(r.mean_score),
      meanCostUsd: r.mean_cost === null ? null : Number(r.mean_cost),
      medianMs: r.mean_ms === null ? null : Number(r.mean_ms),
      samples: Number(r.samples),
    }));
  }

  // ── Incremental SQLite FTS5 Search Index ─────────────────────────────────

  async indexWorkspace(workspace: WorkspaceStore): Promise<{ indexed: number; removed: number }> {
    const files = workspace.walkFiles('.');
    const existingRows = this.db.query(`SELECT path, sha256 FROM search_docs`).all() as Array<{
      path: string;
      sha256: string;
    }>;
    const existingMap = new Map(existingRows.map(r => [r.path, r.sha256]));
    const seen = new Set<string>();
    let indexed = 0;

    for (const file of files) {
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
        continue;
      }
      const hash = sha256Bytes(bytes);
      if (existingMap.get(file.path) === hash) continue;

      let body = '';
      if (isText) {
        body = new TextDecoder('utf-8').decode(bytes);
      } else {
        try {
          const extracted = await extractDocument(bytes, ext.slice(1));
          body = extracted.body ?? '';
        } catch {
          body = '';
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
    return { indexed, removed };
  }

  search(
    query: string,
    opts: { kind?: string; matterId?: string; limit?: number } = {},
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
      clauses.push(`d.matter_id = ?`);
      params.push(opts.matterId);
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
    return rows.map(r => ({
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
