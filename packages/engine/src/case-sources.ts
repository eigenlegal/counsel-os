import { MatterLocality as MatterLocalitySchema, type MatterLocality } from '@counsel-os/contracts';
import {
  foldSegment,
  normalizeWorkspacePath,
  parseFrontmatter,
  stricterLocality,
  type StateDb,
  type WorkspaceStore,
} from '@counsel-os/storage';
import { counterpartyDossierPath } from './locality';

export interface CaseSources {
  matterIds: string[];
  paths: string[];
  /** Strictest locality recorded while the source work ran. The case is never weaker than this. */
  floor: MatterLocality;
}

export interface ProcessRunSourceRef {
  matterId?: string;
  runId?: string;
  proposalId?: string;
  artifactPaths?: readonly string[];
}

export interface ResolveCaseSourcesInput {
  db: StateDb;
  workspace: WorkspaceStore;
  wsLocality: MatterLocality;
  /** Thread that produced the work, when known. */
  threadId?: string | null;
  /**
   * Additional contributing threads (e.g. ancestor threads along a chained redline).
   * Combined with `threadId` and deduplicated; each thread is resolved with the same fail-closed rules.
   */
  threadIds?: readonly (string | null | undefined)[];
  /**
   * When true, a missing, deleted, or empty (zero-event) thread cannot prove what the model read
   * and fails closed to `local_only`.
   * Use for thread-backed work (Review Slips, runs, and redlines whose snapshot has no thread record).
   */
  requireThread?: boolean;
  /** Explicit matter IDs directly involved in the work. */
  matterIds?: readonly string[];
  /** Explicit workspace paths directly involved in the work (e.g. targetPath, redline paths, draft/final paths). */
  paths?: readonly string[];
  /** Process run reference (reads `run.json` + `provenance.json`, with legacy fallback for `practice/practice.md`). */
  processRun?: ProcessRunSourceRef;
  /** Known floor locality from the caller (e.g. `run.policyLocality`, `report.locality`). */
  floor?: MatterLocality;
}

const READ_TOOLS = new Set(['document_read', 'workspace_read', 'docx_read']);
const KNOWLEDGE_PREFIXES = ['matters/', 'practice/', 'counterparties/'];
const PATH_FIELD_KEYS = new Set([
  'path',
  'paths',
  'targetPath',
  'filePath',
  'sourcePath',
  'draftPath',
  'lawyerFinalPath',
  'artifactPath',
  'artifactPaths',
  'original',
  'originalPath',
  'revisedPath',
  'outputPath',
  'output',
]);
const PROCESS_RUN_PATH_RE = /^matters\/([^/]+)\/processes\/([^/]+)\//i;

function walkPayload(
  value: unknown,
  onString: (key: string | null, str: string) => void,
  parentKey: string | null = null,
): void {
  if (typeof value === 'string') {
    onString(parentKey, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkPayload(item, onString, parentKey);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkPayload(v, onString, k);
    }
  }
}

function readPathField(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const path = (obj as { path?: unknown }).path;
  return typeof path === 'string' && path.trim() ? path : null;
}

function parseLocalityOrFailClosed(raw: unknown): MatterLocality {
  const parsed = MatterLocalitySchema.safeParse(raw);
  return parsed.success ? parsed.data : 'local_only';
}

function extractMatterCounterparties(db: StateDb, workspace: WorkspaceStore, matterId: string): string[] {
  const names = new Set<string>();
  const folded = foldSegment(matterId);
  const row = db.getMatter(folded);
  if (row?.counterparty?.trim()) names.add(row.counterparty.trim());
  const matterMdPath = `matters/${folded}/matter.md`;
  if (workspace.exists(matterMdPath)) {
    try {
      const cp = parseFrontmatter(workspace.readText(matterMdPath)).frontmatter['counterparty'];
      if (typeof cp === 'string' && cp.trim()) names.add(cp.trim());
    } catch {
      /* unreadable matter.md already fails closed via resolveMatterPolicyLive */
    }
  }
  return [...names];
}

/**
 * Single source of truth for resolving every matter, knowledge file, and floor locality that contributed to
 * a usage-derived benchmark case (Review Slip edits/rejections, Word redline edits, process gate
 * edits/rejections, accepted Review Slips, and completed runs).
 *
 * Fail-closed invariants:
 * - Unknown, deleted, or missing required threads fail closed to `local_only`.
 * - Read tool calls with unknown/invalid paths fail closed to `local_only`.
 * - Corrupt `prompt_context`, `run.json`, or `provenance.json` records fail closed to `local_only`.
 * - Older threads without `prompt_context` events conservatively include `practice/practice.md` and the
 *   thread matter's counterparty dossier if they exist on disk.
 */
export function resolveCaseSources(input: ResolveCaseSourcesInput): CaseSources {
  const { db, workspace, wsLocality } = input;
  const matterIds = new Set<string>();
  const paths = new Set<string>();
  let floor: MatterLocality = stricterLocality(wsLocality, input.floor ?? 'standard');

  const recordPath = (rawPath: string): void => {
    try {
      const normalized = normalizeWorkspacePath(rawPath);
      const info = workspace.classifyPath(normalized);
      if (info.kind === 'matter' && info.matterId) matterIds.add(info.matterId);
      else paths.add(normalized);
    } catch {
      // Unparseable or out-of-workspace path -> fail closed.
      floor = 'local_only';
    }
  };

  for (const id of input.matterIds ?? []) {
    const trimmed = id.trim();
    if (trimmed) matterIds.add(foldSegment(trimmed));
  }
  for (const rawPath of input.paths ?? []) {
    if (rawPath.trim()) recordPath(rawPath);
  }

  // ── 1. Thread sources (tool calls/results + injected prompt_context + legacy fallback) ──
  const rawThreadIds: Array<string | null | undefined> = [];
  if (input.threadId !== undefined) rawThreadIds.push(input.threadId);
  if (input.threadIds !== undefined) rawThreadIds.push(...input.threadIds);

  const uniqueThreadIds = new Set<string>();
  let sawEmptyThreadRef = false;
  for (const raw of rawThreadIds) {
    const trimmed = raw?.trim() || '';
    if (trimmed) uniqueThreadIds.add(trimmed);
    else sawEmptyThreadRef = true;
  }

  if (input.requireThread && (uniqueThreadIds.size === 0 || sawEmptyThreadRef)) {
    floor = 'local_only';
  }

  const threadQueue: string[] = [...uniqueThreadIds];
  const visitedThreadIds = new Set<string>(uniqueThreadIds);
  const enqueueThread = (rawId: unknown): boolean => {
    if (typeof rawId !== 'string') return false;
    const trimmed = rawId.trim();
    if (!trimmed) return false;
    if (!visitedThreadIds.has(trimmed)) {
      visitedThreadIds.add(trimmed);
      threadQueue.push(trimmed);
    }
    return true;
  };

  for (let qi = 0; qi < threadQueue.length; qi++) {
    const threadId = threadQueue[qi]!;
    const isChildThread = !uniqueThreadIds.has(threadId);
    const thread = db.getThread(threadId);
    if (!thread) {
      if (input.requireThread || isChildThread) floor = 'local_only';
      continue;
    }

    floor = stricterLocality(floor, db.strictestThreadLocality(threadId));
    if (thread.matterId) matterIds.add(foldSegment(thread.matterId));

    const events = db.listEvents(threadId);
    if ((input.requireThread || isChildThread) && events.length === 0) {
      // A thread with zero recorded events (e.g. an external MCP session or unlogged thread)
      // cannot prove which matters or files were read -> fail closed to local_only.
      floor = 'local_only';
    }

    // Track read-tool calls in FIFO order per (runId, toolName, callId) so repeated or empty ids never drop a path.
    const pendingReads = new Map<string, Array<string | null>>();
    let hasAnyPromptContext = false;
    const runsWithPromptContext = new Set<string>();
    const seenRunIds = new Set<string>();

    for (const ev of events) {
      if (ev.runId) seenRunIds.add(ev.runId);

      if (ev.type === 'assistant' && !ev.runId) {
        const payload = ev.payload as { batchId?: unknown; childThreadIds?: unknown } | null;
        if (
          payload &&
          typeof payload.batchId === 'string' &&
          payload.batchId.trim().length > 0 &&
          Array.isArray(payload.childThreadIds) &&
          payload.childThreadIds.length > 0
        ) {
          for (const rawChildId of payload.childThreadIds) {
            if (!enqueueThread(rawChildId)) {
              floor = 'local_only';
            }
          }
        } else {
          // Assistant output without a runId (e.g. a legacy runs.batch summary with no childThreadIds,
          // or untracked injected assistant text) cannot prove which matters it read -> fail closed.
          floor = 'local_only';
        }
        continue;
      }

      if (ev.type === 'prompt_context') {
        hasAnyPromptContext = true;
        if (ev.runId) runsWithPromptContext.add(ev.runId);
        const payload = ev.payload as { paths?: unknown } | null;
        if (!payload || !Array.isArray(payload.paths)) {
          floor = 'local_only';
          continue;
        }
        for (const item of payload.paths) {
          if (typeof item === 'string' && item.trim()) recordPath(item);
          else floor = 'local_only';
        }
        continue;
      }

      if (ev.type !== 'tool_call' && ev.type !== 'tool_result') continue;
      const payload = ev.payload as {
        id?: string;
        name?: string;
        input?: unknown;
        output?: unknown;
        isError?: boolean;
      } | null;
      if (!payload || payload.name === 'workspace_list') continue;

      if (payload.name && READ_TOOLS.has(payload.name)) {
        const key = `${ev.runId ?? ''}\0${payload.name}\0${payload.id ?? ''}`;
        if (ev.type === 'tool_call') {
          const callPath = readPathField(payload.input);
          if (callPath) recordPath(callPath);
          const queue = pendingReads.get(key) ?? [];
          queue.push(callPath);
          pendingReads.set(key, queue);
        } else {
          const queue = pendingReads.get(key);
          const callPath = queue && queue.length > 0 ? queue.shift()! : null;
          const resultPath = readPathField(payload.output);
          if (resultPath) recordPath(resultPath);
          if (!payload.isError && !callPath && !resultPath) {
            // A successful read with no known path cannot be tracked for policy changes -> fail closed.
            floor = 'local_only';
          }
        }
      }

      if (payload.name === 'client_intake_triage' && ev.type === 'tool_result' && !payload.isError) {
        const out = payload.output as { practiceRulesApplied?: unknown } | null;
        if (out?.practiceRulesApplied !== false && workspace.exists('practice/practice.md')) {
          recordPath('practice/practice.md');
        }
      }

      if (payload.name === 'learn_from_sent_doc' && ev.type === 'tool_result' && !payload.isError) {
        const out = payload.output as {
          sourceMatterIds?: unknown;
          sourcePaths?: unknown;
          benchmarkLocality?: unknown;
        } | null;
        if (!out || typeof out !== 'object') {
          floor = 'local_only';
        } else {
          if (Array.isArray(out.sourceMatterIds)) {
            for (const mid of out.sourceMatterIds) {
              if (typeof mid === 'string' && mid.trim()) matterIds.add(foldSegment(mid.trim()));
              else floor = 'local_only';
            }
          } else {
            floor = 'local_only';
          }
          if (out.sourcePaths !== undefined) {
            if (Array.isArray(out.sourcePaths)) {
              for (const sp of out.sourcePaths) {
                if (typeof sp === 'string' && sp.trim()) recordPath(sp);
                else floor = 'local_only';
              }
            } else {
              floor = 'local_only';
            }
          }
          floor = stricterLocality(floor, parseLocalityOrFailClosed(out.benchmarkLocality));
        }
      }

      walkPayload(payload, (key, str) => {
        if (key === 'matterId') {
          const trimmed = str.trim();
          if (trimmed) matterIds.add(foldSegment(trimmed));
          return;
        }
        if (!str || str.length > 2048 || str.includes('\n') || str.includes('\r')) return;
        let normalized: string;
        try {
          normalized = normalizeWorkspacePath(str);
        } catch {
          return;
        }
        const folded = normalized.normalize('NFKC').toLowerCase();
        if (!KNOWLEDGE_PREFIXES.some(prefix => folded.startsWith(prefix))) return;
        try {
          const info = workspace.classifyPath(normalized);
          if (info.kind === 'matter' && info.matterId) {
            matterIds.add(info.matterId);
          } else if (
            (info.kind === 'practice' || info.kind === 'counterparty') &&
            ((key !== null && PATH_FIELD_KEYS.has(key) && payload.name !== 'propose_update') ||
              workspace.exists(normalized))
          ) {
            paths.add(normalized);
          }
        } catch {
          /* string that only looks like a path */
        }
      });
    }

    // Legacy fallback: older threads (or turns created before prompt_context events) injected
    // practice/practice.md and the thread matter's counterparty dossier directly into the system prompt.
    const hasLegacyTurn =
      !hasAnyPromptContext || [...seenRunIds].some(rid => !runsWithPromptContext.has(rid));
    if (hasLegacyTurn) {
      if (workspace.exists('practice/practice.md')) {
        recordPath('practice/practice.md');
      }
      if (thread.matterId) {
        for (const cp of extractMatterCounterparties(db, workspace, thread.matterId)) {
          const dossierPath = counterpartyDossierPath(cp);
          if (workspace.exists(dossierPath)) recordPath(dossierPath);
        }
      }
    }
  }

  // ── 2. Process run sources (`run.json` + `provenance.json` + legacy practice fallback) ──
  if (input.processRun) {
    const proc = input.processRun;
    const normalizedArtifacts = new Set<string>();
    let inferredMatterId: string | null = proc.matterId ? foldSegment(proc.matterId) : null;
    let inferredRunId: string | null = proc.runId?.trim() || null;

    for (const rawArt of proc.artifactPaths ?? []) {
      if (!rawArt.trim()) continue;
      recordPath(rawArt);
      try {
        const norm = normalizeWorkspacePath(rawArt);
        normalizedArtifacts.add(norm);
        const m = PROCESS_RUN_PATH_RE.exec(norm);
        if (m) {
          if (!inferredMatterId) inferredMatterId = foldSegment(m[1]!);
          if (!inferredRunId) inferredRunId = m[2]!;
        }
      } catch {
        floor = 'local_only';
      }
    }

    if (!inferredRunId && proc.proposalId) {
      const colon = proc.proposalId.indexOf(':');
      if (colon > 0) inferredRunId = proc.proposalId.slice(0, colon);
    }

    let recordedExactRunSources = false;
    if (inferredMatterId && inferredRunId && !/[/\\\0]/.test(inferredRunId) && inferredRunId !== '.' && inferredRunId !== '..') {
      const runJsonPath = `matters/${inferredMatterId}/processes/${inferredRunId}/run.json`;
      if (workspace.exists(runJsonPath)) {
        try {
          const parsed = JSON.parse(workspace.readText(runJsonPath)) as {
            run?: {
              effectiveLocality?: unknown;
              sourceFileDigests?: unknown;
              sourcePaths?: unknown;
            };
          };
          const runObj = parsed?.run;
          if (!runObj || typeof runObj !== 'object') {
            floor = 'local_only';
          } else {
            if (runObj.effectiveLocality !== undefined) {
              floor = stricterLocality(floor, parseLocalityOrFailClosed(runObj.effectiveLocality));
            }
            if (runObj.sourceFileDigests && typeof runObj.sourceFileDigests === 'object') {
              for (const digestPath of Object.keys(runObj.sourceFileDigests as Record<string, unknown>)) {
                recordPath(digestPath);
              }
            }
            if (runObj.sourcePaths !== undefined) {
              if (!Array.isArray(runObj.sourcePaths)) {
                floor = 'local_only';
              } else {
                recordedExactRunSources = true;
                for (const sp of runObj.sourcePaths) {
                  if (typeof sp === 'string' && sp.trim()) recordPath(sp);
                  else floor = 'local_only';
                }
              }
            }
          }
        } catch {
          floor = 'local_only';
        }
      }
    }

    // Legacy process runs (no run.json or older run.json without sourcePaths): conservatively track practice/practice.md.
    if (!recordedExactRunSources && workspace.exists('practice/practice.md')) {
      recordPath('practice/practice.md');
    }

    // Also inspect matter provenance receipts for the process artifacts to pick up matterLocality & sourceInputs.
    if (inferredMatterId) {
      const provPath = `matters/${inferredMatterId}/provenance.json`;
      if (workspace.exists(provPath)) {
        try {
          const parsed = JSON.parse(workspace.readText(provPath)) as {
            receipts?: Array<{
              artifactPath?: unknown;
              matterLocality?: unknown;
              sourceInputs?: Array<{ path?: unknown }>;
            }>;
          };
          if (Array.isArray(parsed?.receipts)) {
            for (const receipt of parsed.receipts) {
              if (typeof receipt?.artifactPath !== 'string') continue;
              let normReceiptPath: string;
              try {
                normReceiptPath = normalizeWorkspacePath(receipt.artifactPath);
              } catch {
                continue;
              }
              if (!normalizedArtifacts.has(normReceiptPath)) continue;
              if (receipt.matterLocality !== undefined) {
                floor = stricterLocality(floor, parseLocalityOrFailClosed(receipt.matterLocality));
              }
              if (Array.isArray(receipt.sourceInputs)) {
                for (const src of receipt.sourceInputs) {
                  if (typeof src?.path === 'string' && src.path.trim()) recordPath(src.path);
                }
              }
            }
          }
        } catch {
          floor = 'local_only';
        }
      }
    }
  }

  return { matterIds: [...matterIds], paths: [...paths], floor };
}
