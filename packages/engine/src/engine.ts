import { randomUUID } from 'node:crypto';
import {
  PrivacyViolationError,
  type ApprovalRequest,
  type InteractionMode,
  type MatterLocality,
  type MatterPolicy,
  type ReasoningEffort,
  type RunEvent,
  type TaskId,
} from '@counsel-os/contracts';
import { ConnectorRegistry } from '@counsel-os/connectors';
import { assembleSystemPrompt } from '@counsel-os/methodology';
import {
  DirectDriver,
  ProviderRouter,
  isProviderAllowedByLocality,
  refreshOllamaDriverLocality,
  refreshOllamaDriversLocality,
  runVerifiedDriverTurn,
  verifyDriverLocality,
  type ImageAttachment,
  type ProviderDriver,
  type ToolExecutionContext,
  type TurnMessage,
} from '@counsel-os/providers';
import {
  StateDb,
  WorkspaceStore,
  parseDocumentPrivacyPolicy,
  parseFrontmatter,
  stricterLocality,
  stricterMode,
  sweepDocket,
  withoutPolicyKeys,
  type DocketReport,
  type MatterRecord,
  type RunRecord,
  type ThreadRecord,
} from '@counsel-os/storage';
import { classifyTaskByRules } from './classify';
import {
  buildEngineTools,
  hasStricterReadableCounterpartyFiles,
  hasStricterReadablePracticeFiles,
  type PolicyScopedTool,
} from './tools';
import {
  LOCALITY_RANK,
  counterpartyDossierPath,
  localityLabel,
  resolveCounterpartyPolicy,
  resolveMatterPolicyLive,
  resolvePracticePathPolicy,
} from './locality';

export interface EngineNotification {
  event: string;
  payload: unknown;
}

export type EngineListener = (notification: EngineNotification) => void;

export interface EngineOptions {
  workspaceRoot: string;
  drivers?: ProviderDriver[];
  defaultProviderId?: string;
  defaultReasoningEffort?: ReasoningEffort;
  connectors?: ConnectorRegistry;
  workspaceLocality?: MatterLocality;
  stepTimeoutMs?: number;
  skipReconcileOnStart?: boolean;
  extraTools?: () => PolicyScopedTool[];
}

export interface RunTurnInput {
  threadId: string;
  message: string;
  images?: ImageAttachment[];
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  task?: TaskId;
  parentRunId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BatchSubtaskInput {
  parentThreadId: string;
  parentRunId?: string;
  items: Array<{ label: string; prompt: string; task?: TaskId }>;
  concurrency?: number;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
}

export interface BatchSubtaskResult {
  label: string;
  threadId?: string;
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  output: unknown;
  error?: string;
}

interface ActiveRunEntry {
  ac: AbortController;
  matterId: string | null;
}

/** Updates (or inserts) YAML frontmatter keys in a matter markdown file cleanly without losing stricter policy keys. */
function upsertMatterFrontmatter(
  text: string,
  updates: Record<string, string>,
): string {
  const { frontmatter, body } = parseFrontmatter(text);
  const existingPolicy = parseDocumentPrivacyPolicy(text);
  const kept = withoutPolicyKeys(frontmatter, 'locality', 'stays_local', 'interaction_mode');
  const effectiveLocality = updates['locality'] ?? existingPolicy.locality;
  const effectiveMode = updates['interaction_mode'] ?? existingPolicy.interactionMode;
  const merged: Record<string, unknown> = { ...kept, ...updates };
  if (effectiveLocality) merged['locality'] = effectiveLocality;
  if (effectiveLocality === 'local_only') merged['stays_local'] = true;
  if (effectiveMode) merged['interaction_mode'] = effectiveMode;
  const yaml = Bun.YAML.stringify(merged).trimEnd();
  return `---\n${yaml}\n---\n${body.startsWith('\n') ? body : `\n${body}`}`;
}

/** Races an async iterator `.next()` call against an `AbortSignal` so even a hung driver stops immediately (H5). */
function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('run aborted'));
  }
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('run aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      res => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Core event-sourced Counsel OS v2 engine.
 * Single source of truth for Desktop UI, CLI, Daemon, and public MCP server.
 */
export class CounselEngine {
  readonly workspace: WorkspaceStore;
  readonly db: StateDb;
  readonly router: ProviderRouter;
  readonly connectors: ConnectorRegistry;
  private workspaceLocality: MatterLocality;
  private reasoningEffort: ReasoningEffort;
  private readonly defaultStepTimeoutMs: number;
  private readonly extraToolsProvider?: () => PolicyScopedTool[];
  private readonly listeners = new Set<EngineListener>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();

  constructor(opts: EngineOptions) {
    this.workspace = new WorkspaceStore(opts.workspaceRoot);
    this.workspace.ensureLayout();
    this.db = StateDb.forWorkspace(this.workspace.root);
    this.connectors = opts.connectors ?? new ConnectorRegistry();
    this.workspaceLocality = opts.workspaceLocality ?? 'standard';
    this.reasoningEffort = opts.defaultReasoningEffort ?? 'default';
    if (!opts.skipReconcileOnStart) {
      this.db.reconcileStaleRuns();
    }
    this.db.syncMattersFromWorkspace(this.workspace, this.workspaceLocality);
    this.router = new ProviderRouter(opts.drivers ?? [], opts.defaultProviderId);
    this.defaultStepTimeoutMs = opts.stepTimeoutMs ?? 300_000;
    this.extraToolsProvider = opts.extraTools;
  }

  getWorkspaceLocality(): MatterLocality {
    return this.workspaceLocality;
  }

  getReasoningEffort(): ReasoningEffort {
    return this.reasoningEffort;
  }

  setReasoningEffort(effort: ReasoningEffort): void {
    this.reasoningEffort = effort;
  }

  close(): void {
    for (const entry of this.activeRuns.values()) entry.ac.abort(new Error('engine closing'));
    this.activeRuns.clear();
    this.db.close();
  }

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: string, payload: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener({ event, payload });
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  setWorkspaceLocality(locality: MatterLocality): void {
    const prev = this.workspaceLocality;
    this.workspaceLocality = locality;
    if (LOCALITY_RANK[locality] > LOCALITY_RANK[prev]) {
      for (const entry of this.activeRuns.values()) {
        entry.ac.abort(new Error(`workspace privacy tightened to ${locality}`));
      }
    }
  }

  async reindex(): Promise<{ indexed: number; removed: number; failed: number }> {
    const res = await this.db.indexWorkspace(this.workspace);
    this.emit('workspace.indexed', res);
    return res;
  }

  // ── Matters ──────────────────────────────────────────────────────────────

  createMatter(input: {
    title: string;
    counterparty?: string;
    locality?: MatterLocality;
    interactionMode?: InteractionMode;
  }): MatterRecord {
    // Vault/workspace defaultLocality acts as an unbreakable floor: no matter can be weaker.
    const effectiveLocality = stricterLocality(input.locality ?? this.workspaceLocality, this.workspaceLocality);
    const effectiveMode = input.interactionMode ?? 'working';
    const matter = this.db.createMatter({
      title: input.title,
      counterparty: input.counterparty,
      locality: effectiveLocality,
      interactionMode: effectiveMode,
    });
    const matterMdPath = `matters/${matter.id}/matter.md`;
    if (!this.workspace.exists(matterMdPath)) {
      this.workspace.writeText(
        matterMdPath,
        [
          '---',
          `title: "${matter.title.replace(/"/g, '\\"')}"`,
          `stage: ${matter.stage}`,
          `locality: ${matter.locality}`,
          `interaction_mode: ${matter.interactionMode}`,
          ...(matter.locality === 'local_only' ? ['stays_local: true'] : []),
          ...(matter.counterparty ? [`counterparty: "${matter.counterparty.replace(/"/g, '\\"')}"`] : []),
          '---',
          '',
          `# ${matter.title}`,
          '',
          '## Summary',
          '',
          '## Key Issues & Decisions',
          '',
        ].join('\n'),
      );
    }
    this.emit('matter.created', matter);
    return matter;
  }

  /**
   * Persists policy changes durably to BOTH `matters/<id>/matter.md` AND SQLite,
   * and aborts active runs on that matter whenever policy tightens (H1 / M4).
   */
  updateMatterPolicy(
    matterId: string,
    patch: { locality?: MatterLocality; interactionMode?: InteractionMode; stage?: MatterRecord['stage'] },
  ): MatterRecord {
    const before = this.db.getMatter(matterId);
    if (!before) throw new Error(`unknown matter: ${matterId}`);
    if (patch.locality && LOCALITY_RANK[patch.locality] < LOCALITY_RANK[this.workspaceLocality]) {
      throw new Error(
        `Cannot set matter locality to "${patch.locality}" because this vault enforces a "${this.workspaceLocality}" privacy floor.`,
      );
    }
    const updated = this.db.updateMatterPolicy(matterId, patch);

    // Keep `matter.md` in sync so deleting/rebuilding `.counsel/state.db` never loses privacy posture (H1).
    const matterMdPath = `matters/${matterId}/matter.md`;
    const existingText = this.workspace.exists(matterMdPath)
      ? this.workspace.readText(matterMdPath)
      : `# ${updated.title}\n`;
    const diskPolicy = parseDocumentPrivacyPolicy(existingText);
    // If the caller did not explicitly change locality or interactionMode (e.g. only updated stage),
    // preserve any stricter on-disk policy (including duplicate keys) rather than overwriting with stale DB state.
    const nextLocality = patch.locality
      ? updated.locality
      : stricterLocality(updated.locality, diskPolicy.locality ?? 'standard');
    const nextMode = patch.interactionMode
      ? updated.interactionMode
      : stricterMode(updated.interactionMode, diskPolicy.interactionMode ?? 'working');
    const finalRecord =
      nextLocality !== updated.locality || nextMode !== updated.interactionMode
        ? this.db.updateMatterPolicy(matterId, { locality: nextLocality, interactionMode: nextMode })
        : updated;
    const nextText = upsertMatterFrontmatter(existingText, {
      title: finalRecord.title,
      stage: finalRecord.stage,
      locality: finalRecord.locality,
      interaction_mode: finalRecord.interactionMode,
    });
    this.workspace.writeText(matterMdPath, nextText);

    // Abort in-flight runs on this matter when policy tightens (M4).
    const tightened =
      (finalRecord.locality !== before.locality) ||
      (finalRecord.interactionMode !== before.interactionMode);
    if (tightened) {
      for (const entry of this.activeRuns.values()) {
        if (entry.matterId === matterId) {
          entry.ac.abort(new Error(`matter policy updated to ${finalRecord.locality} / ${finalRecord.interactionMode}`));
        }
      }
    }

    this.emit('matter.updated', finalRecord);
    return finalRecord;
  }

  docket(windowDays = 60): DocketReport {
    return sweepDocket(this.workspace, { windowDays });
  }

  // ── Threads & Approvals ──────────────────────────────────────────────────

  createThread(input: { title?: string; matterId?: string; task?: TaskId; reasoningEffort?: ReasoningEffort } = {}): ThreadRecord {
    if (input.matterId && !this.db.getMatter(input.matterId)) {
      throw new Error(`unknown matter: ${input.matterId}`);
    }
    const thread = this.db.createThread(input);
    this.emit('thread.created', thread);
    return thread;
  }

  listApprovals(status?: ApprovalRequest['status']): ApprovalRequest[] {
    return this.db.listApprovals(status);
  }

  async decideApproval(id: string, decision: 'approve' | 'reject', opts?: { editedContent?: string }) {
    const result = this.db.decideApproval(id, decision, this.workspace, opts);
    this.emit('approval.decided', result);
    if (result.approval.status === 'approved') {
      await this.reindex();
    }
    return result;
  }

  cancelRun(runId: string): boolean {
    const entry = this.activeRuns.get(runId);
    if (!entry) return false;
    entry.ac.abort(new Error('cancelled by user'));
    return true;
  }

  /** Aborts every currently running turn (e.g. when vault credential scope changes). */
  abortAllRuns(reason: string): number {
    let count = 0;
    for (const entry of this.activeRuns.values()) {
      entry.ac.abort(new Error(reason));
      count += 1;
    }
    return count;
  }

  // ── Turn Execution ───────────────────────────────────────────────────────

  /**
   * Resolves the live dispatch policy for a thread, combining the matter/workspace
   * policy with the strictest persisted locality from earlier turns in the same thread (G1).
   */
  resolveThreadDispatchPolicy(threadId: string): {
    basePolicy: MatterPolicy;
    historyLocality: MatterLocality;
    dispatchPolicy: MatterPolicy;
  } {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error(`unknown thread: ${threadId}`);
    const basePolicy =
      thread.matterId !== null
        ? resolveMatterPolicyLive(this.db, this.workspace, thread.matterId, this.workspaceLocality)
        : this.db.policyForMatter(null, this.workspaceLocality, this.workspace);
    const historyLocality = this.db.strictestThreadLocality(thread.id);
    const effectiveLoc = stricterLocality(basePolicy.locality, historyLocality);
    const dispatchPolicy =
      effectiveLoc === basePolicy.locality ? basePolicy : { ...basePolicy, locality: effectiveLoc };
    return { basePolicy, historyLocality, dispatchPolicy };
  }

  /**
   * Validates and routes a provider for a thread, enforcing both live matter/workspace
   * locality and persisted thread-history locality (G1).
   */
  routeForThread(
    threadId: string,
    opts: { requestedId?: string; task?: TaskId } = {},
  ): {
    routed: ReturnType<ProviderRouter['route']>;
    basePolicy: MatterPolicy;
    historyLocality: MatterLocality;
    dispatchPolicy: MatterPolicy;
  } {
    const { basePolicy, historyLocality, dispatchPolicy } = this.resolveThreadDispatchPolicy(threadId);
    const scores = opts.task ? this.db.scoresForTask(opts.task) : undefined;
    try {
      const routed = this.router.route({
        requestedId: opts.requestedId,
        task: opts.task,
        locality: dispatchPolicy.locality,
        ...(scores ? { scores } : {}),
      });
      return { routed, basePolicy, historyLocality, dispatchPolicy };
    } catch (err) {
      if (
        err instanceof PrivacyViolationError &&
        LOCALITY_RANK[historyLocality] > LOCALITY_RANK[basePolicy.locality]
      ) {
        const locLabel = historyLocality === 'local_only' ? 'Local Only' : 'Enterprise Cloud Only';
        const allowedModels =
          historyLocality === 'local_only' ? 'a local model' : 'a local or enterprise model';
        const targetDesc = opts.requestedId ? `"${opts.requestedId}"` : 'a cloud model';
        throw new PrivacyViolationError(
          `This thread contains ${locLabel} content from an earlier turn, so it cannot be sent to ${targetDesc}. Switch to ${allowedModels} or start a new thread.`,
        );
      }
      if (err instanceof PrivacyViolationError && basePolicy.warnings?.length) {
        throw new PrivacyViolationError(`${err.message} ${basePolicy.warnings.join(' ')}`);
      }
      throw err;
    }
  }

  async *runTurn(input: RunTurnInput): AsyncIterable<RunEvent & { runId: string }> {
    const thread = this.db.getThread(input.threadId);
    if (!thread) {
      const errId = randomUUID();
      yield { type: 'error', message: `unknown thread: ${input.threadId}`, runId: errId };
      return;
    }

    const task: TaskId = input.task ?? thread.task ?? classifyTaskByRules(input.message);

    // Pre-dispatch policy & provider routing — happens BEFORE user message persistence
    // so a refused `local_only` / thread-history-locked step leaves no unanswered user prompt (G1).
    let routed;
    let basePolicy: MatterPolicy;
    let policy: MatterPolicy;
    try {
      let res;
      try {
        res = this.routeForThread(thread.id, { requestedId: input.providerId, task });
      } catch (routeErr) {
        // M2/late-start Ollama: if a local/enterprise route was refused while an Ollama or
        // custom loopback driver is cached as 'cloud', re-inspect live before failing closed.
        const hasRefreshableDriver = this.router
          .list()
          .some(
            d =>
              d instanceof DirectDriver &&
              (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
          );
        if (routeErr instanceof PrivacyViolationError && hasRefreshableDriver) {
          const changed = await refreshOllamaDriversLocality(this.router);
          if (changed) {
            res = this.routeForThread(thread.id, { requestedId: input.providerId, task });
          } else {
            throw routeErr;
          }
        } else {
          throw routeErr;
        }
      }
      routed = res.routed;
      basePolicy = res.basePolicy;
      policy = res.dispatchPolicy;
      // M2: Verify live Ollama model metadata & per-machine loopback attestation before creating run.
      // Even on a standard thread, a driver cached as 'local' could load local_only practice,
      // counterparty, or matter files during prompt assembly or tool calls. Re-verify live whenever
      // the cached locality is 'local': if re-aliased or revoked, downgrade the driver to 'cloud'
      // in the router (refusing local_only/enterprise_only turns, or continuing standard turns with
      // local_only resources blocked).
      if (routed.driver instanceof DirectDriver && routed.driver.capabilities.locality === 'local') {
        try {
          await verifyDriverLocality(
            routed.driver,
            policy.locality === 'standard' ? 'local_only' : policy.locality,
          );
        } catch (verifyErr) {
          if (verifyErr instanceof PrivacyViolationError) {
            const downgraded = routed.driver.withVerifiedLocality('cloud');
            this.router.register(downgraded);
            if (!isProviderAllowedByLocality(downgraded, policy.locality)) {
              throw verifyErr;
            }
            routed = { ...routed, driver: downgraded };
          } else {
            throw verifyErr;
          }
        }
      } else if (
        policy.locality === 'standard' &&
        routed.driver instanceof DirectDriver &&
        routed.driver.capabilities.locality === 'cloud' &&
        (routed.driver.vendor === 'ollama' || Boolean(routed.driver.checkLoopbackAttestation))
      ) {
        // M2: Recover from a transient /api/show failure or late-starting Ollama/attested loopback
        // gateway on standard turns so local_only Practice/counterparty context isn't stuck omitted
        // until the next providers.probe. Still fails closed to 'cloud' if unreachable or cloud-aliased.
        const refreshed = await refreshOllamaDriverLocality(routed.driver);
        if (refreshed !== routed.driver) {
          this.router.register(refreshed);
          routed = { ...routed, driver: refreshed };
        }
      } else {
        await verifyDriverLocality(routed.driver, policy.locality);
      }
    } catch (err) {
      const runId = randomUUID();
      const message = err instanceof Error ? err.message : String(err);
      yield { type: 'error', message, runId };
      return;
    }

    const run = this.db.createRun({
      parentRunId: input.parentRunId,
      threadId: thread.id,
      providerId: routed.driver.id,
      task,
      routeReason: routed.reason,
      policyLocality: policy.locality,
    });
    const runId = run.id;

    const ac = new AbortController();
    const onParentAbort = () => ac.abort(input.signal?.reason ?? new Error('parent cancelled'));
    if (input.signal) {
      if (input.signal.aborted) onParentAbort();
      else input.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    this.activeRuns.set(runId, { ac, matterId: thread.matterId });
    const timeoutMs = input.timeoutMs ?? this.defaultStepTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`step timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    let assistantText = '';
    let finalized = false;
    let iterator: AsyncIterator<RunEvent> | null = null;
    let effectivePolicy = policy;

    // Single try/finally immediately after createRun so setup failures never orphan a 'running' record (M3).
    try {
      this.db.appendEvent(thread.id, 'user', { content: input.message }, runId);
      this.emit('run.started', run);

      const history = this.buildTurnMessages(thread.id, input.images, routed.driver);

      const emittedWarnings = new Set<string>();
      const recordWarning = (message: string): RunEvent | null => {
        if (emittedWarnings.has(message)) return null;
        emittedWarnings.add(message);
        const ev: RunEvent = { type: 'warning', message };
        this.db.appendRunEvent(thread.id, runId, ev);
        this.emit('run.event', { threadId: thread.id, runId, event: ev });
        return ev;
      };

      // Enforce practice/practice.md frontmatter locality before loading into the system prompt (F1).
      const practicePolicy = resolvePracticePathPolicy(
        this.workspace,
        'practice/practice.md',
        this.workspaceLocality,
      );
      const practiceLoc = practicePolicy.locality;
      const practiceAllowedForDriver = isProviderAllowedByLocality(routed.driver, practiceLoc);
      let practiceText: string | null = null;
      const extraSections: Array<{ heading: string; body: string }> = [];

      for (const message of practicePolicy.warnings) {
        const ev = recordWarning(message);
        if (ev) yield { ...ev, runId };
      }

      if (practiceAllowedForDriver) {
        if (this.workspace.exists('practice/practice.md')) {
          practiceText = this.workspace.readText('practice/practice.md');
        }
        // If Practice is stricter than the thread policy (e.g. local model on a general chat with
        // local_only Practice), tighten the turn's tool policy AND persist on the run record so
        // later turns in this thread cannot switch to a cloud model (F1, G1).
        const tightenedLoc = stricterLocality(policy.locality, practiceLoc);
        if (tightenedLoc !== policy.locality) {
          effectivePolicy = { ...policy, locality: tightenedLoc };
          this.db.tightenRunLocality(runId, tightenedLoc);
        }
      } else if (this.workspace.exists('practice/practice.md')) {
        const locLabel = practiceLoc === 'local_only' ? 'Local Only' : 'Enterprise Cloud Only';
        const ev = recordWarning(
          `Your Practice (practice/practice.md) is marked ${locLabel} and was omitted from this ${routed.driver.capabilities.locality} turn. Switch to a ${practiceLoc === 'local_only' ? 'local' : 'local or enterprise'} model to apply your Practice standards (once loaded, this thread stays ${locLabel}).`,
        );
        if (ev) yield { ...ev, runId };
        extraSections.push({
          heading: 'Your Practice (Withheld for Privacy)',
          body: `\`practice/practice.md\` is marked \`${practiceLoc}\` and was intentionally omitted from this ${routed.driver.capabilities.locality} model turn. Do not claim to have read Your Practice; tell the lawyer they can switch to a ${practiceLoc === 'local_only' ? 'local' : 'local or enterprise'} model to apply their Practice standards.`,
        });
      }

      // A policy value that is not valid, duplicated, or conflicting fails closed. Tell the lawyer (H3).
      for (const message of policy.warnings ?? []) {
        const ev = recordWarning(message);
        if (ev) yield { ...ev, runId };
      }

      let matterText: string | null = null;
      let counterpartyText: string | null = null;
      let injectedCounterpartyPath: string | null = null;
      if (thread.matterId) {
        const matterPath = `matters/${thread.matterId}/matter.md`;
        if (this.workspace.exists(matterPath)) matterText = this.workspace.readText(matterPath);
        const matter = this.db.getMatter(thread.matterId);
        if (matter?.counterparty) {
          const cpPath = counterpartyDossierPath(matter.counterparty);
          if (this.workspace.exists(cpPath)) {
            // A dossier can hold facts from a stricter matter with the same counterparty (H2).
            const cpPolicy = resolveCounterpartyPolicy(this.workspace, this.db, cpPath, this.workspaceLocality);
            const cpLoc = cpPolicy.locality;
            for (const message of cpPolicy.warnings) {
              const ev = recordWarning(message);
              if (ev) yield { ...ev, runId };
            }
            if (isProviderAllowedByLocality(routed.driver, cpLoc)) {
              counterpartyText = this.workspace.readText(cpPath);
              injectedCounterpartyPath = cpPath;
              const tightenedLoc = stricterLocality(effectivePolicy.locality, cpLoc);
              if (tightenedLoc !== effectivePolicy.locality) {
                effectivePolicy = { ...effectivePolicy, locality: tightenedLoc };
                this.db.tightenRunLocality(runId, tightenedLoc);
              }
            } else {
              const allowedModel = cpLoc === 'local_only' ? 'local' : 'local or enterprise';
              const ev = recordWarning(
                `The counterparty file (${cpPath}) is ${localityLabel(cpLoc)} and was omitted from this ${routed.driver.capabilities.locality} turn. Switch to a ${allowedModel} model to use it (once loaded, this thread stays ${localityLabel(cpLoc)}).`,
              );
              if (ev) yield { ...ev, runId };
              extraSections.push({
                heading: 'Counterparty File (Withheld for Privacy)',
                body: `The dossier for this counterparty is \`${cpLoc}\` and was intentionally omitted from this ${routed.driver.capabilities.locality} model turn. Do not claim to have read it, and do not say that no dossier exists. Tell the lawyer to switch to a ${allowedModel} model to use it.`,
              });
            }
          }
        }
      }

      // Record exact files injected into the system prompt so usage evals track policy changes on them.
      const injectedPaths: string[] = [];
      if (practiceText !== null) injectedPaths.push('practice/practice.md');
      if (matterText !== null && thread.matterId) injectedPaths.push(`matters/${thread.matterId}/matter.md`);
      if (counterpartyText !== null && injectedCounterpartyPath) injectedPaths.push(injectedCounterpartyPath);
      this.db.appendEvent(thread.id, 'prompt_context', { paths: injectedPaths }, runId);

      const synthesizedEvents: RunEvent[] = [];
      const tools = buildEngineTools({
        workspace: this.workspace,
        db: this.db,
        driver: routed.driver,
        policy: effectivePolicy,
        basePolicy,
        workspaceLocality: this.workspaceLocality,
        connectors: this.connectors,
        activeMatterId: thread.matterId,
        threadId: thread.id,
        runId,
        extraTools: this.extraToolsProvider?.(),
        onApprovalRequested: approval => {
          synthesizedEvents.push({ type: 'approval_requested', approval });
          this.emit('approval.created', approval);
        },
        onArtifactProduced: artifact => {
          synthesizedEvents.push({ type: 'artifact', ...artifact });
          this.emit('artifact.created', { threadId: thread.id, runId, ...artifact });
        },
        onCitation: citation => {
          synthesizedEvents.push({ type: 'citation', ...citation });
        },
        onCard: card => {
          synthesizedEvents.push({ type: 'card', ...card });
        },
        onLedgerUpdated: info => {
          this.emit('ledger.updated', info);
        },
        onWarning: message => {
          if (emittedWarnings.has(message)) return;
          emittedWarnings.add(message);
          synthesizedEvents.push({ type: 'warning', message });
        },
        onLocalityTightened: newLocality => {
          const prevLoc = effectivePolicy.locality;
          const nextLoc = stricterLocality(prevLoc, newLocality);
          if (nextLoc !== prevLoc) {
            effectivePolicy = { ...effectivePolicy, locality: nextLoc };
            this.db.tightenRunLocality(runId, nextLoc);
            const locLabel = nextLoc === 'local_only' ? 'Local Only' : 'Enterprise Cloud Only';
            synthesizedEvents.push({
              type: 'warning',
              message: `This thread loaded ${locLabel} content and is now locked to ${locLabel} (cloud tools and weaker models are blocked for this thread).`,
            });
          }
        },
      });

      const system = assembleSystemPrompt({
        practiceText,
        matterText,
        counterpartyText,
        policy: effectivePolicy,
        availableTools: tools.map(t => t.name),
        ...(extraSections.length > 0 ? { extraSections } : {}),
      });

      const allowNativeWebSearch =
        effectivePolicy.locality === 'standard' &&
        !hasStricterReadablePracticeFiles(
          this.workspace,
          routed.driver,
          this.workspaceLocality,
          effectivePolicy.locality,
        ) &&
        !hasStricterReadableCounterpartyFiles(
          this.workspace,
          this.db,
          routed.driver,
          this.workspaceLocality,
          effectivePolicy.locality,
        );

      const effectiveEffort: ReasoningEffort =
        input.reasoningEffort ?? thread.reasoningEffort ?? this.reasoningEffort;
      if (input.reasoningEffort && input.reasoningEffort !== thread.reasoningEffort) {
        this.db.setThreadReasoningEffort(thread.id, input.reasoningEffort);
      }

      // M2: Guard mid-turn tool results too — if a tool tightens effectivePolicy to local_only or
      // enterprise_only (or runs inside a non-standard turn), re-verify live Ollama metadata &
      // loopback attestation BEFORE returning the tool output to the model's next step, aborting on
      // violation so zero protected content can be sent even on a mid-turn re-alias or revocation.
      const guardedTools =
        routed.driver instanceof DirectDriver
          ? tools.map(t => ({
              ...t,
              execute: async (toolInput: unknown, toolCtx: ToolExecutionContext) => {
                const result = await t.execute(toolInput, toolCtx);
                if (effectivePolicy.locality !== 'standard') {
                  try {
                    await verifyDriverLocality(routed.driver, effectivePolicy.locality);
                  } catch (verifyErr) {
                    if (verifyErr instanceof PrivacyViolationError && routed.driver instanceof DirectDriver) {
                      this.router.register(routed.driver.withVerifiedLocality('cloud'));
                    }
                    ac.abort(verifyErr);
                    throw verifyErr;
                  }
                }
                return result;
              },
            }))
          : tools;

      const stream = runVerifiedDriverTurn(routed.driver, effectivePolicy.locality, {
        system,
        messages: history,
        tools: guardedTools,
        enableWebSearch: allowNativeWebSearch,
        reasoningEffort: effectiveEffort,
        signal: ac.signal,
      });
      iterator = stream[Symbol.asyncIterator]();

      while (true) {
        if (ac.signal.aborted) {
          throw ac.signal.reason instanceof Error ? ac.signal.reason : new Error('run cancelled');
        }
        const next = await nextWithAbort(iterator, ac.signal);
        if (next.done) break;
        const ev = next.value;

        if (ac.signal.aborted) {
          throw ac.signal.reason instanceof Error ? ac.signal.reason : new Error('run cancelled');
        }

        if (ev.type === 'text') {
          assistantText += ev.text;
          this.emit('run.event', { threadId: thread.id, runId, event: ev });
          yield { ...ev, runId };
          continue;
        }

        if (ev.type === 'tool_result') {
          this.db.appendRunEvent(thread.id, runId, ev);
          this.emit('run.event', { threadId: thread.id, runId, event: ev });
          yield { ...ev, runId };
          while (synthesizedEvents.length > 0) {
            const synth = synthesizedEvents.shift()!;
            this.db.appendRunEvent(thread.id, runId, synth);
            this.emit('run.event', { threadId: thread.id, runId, event: synth });
            yield { ...synth, runId };
          }
          continue;
        }

        if (ev.type === 'done') {
          while (synthesizedEvents.length > 0) {
            const synth = synthesizedEvents.shift()!;
            this.db.appendRunEvent(thread.id, runId, synth);
            this.emit('run.event', { threadId: thread.id, runId, event: synth });
            yield { ...synth, runId };
          }
          if (assistantText) {
            this.db.appendEvent(thread.id, 'assistant', { content: assistantText }, runId, effectivePolicy.locality);
          }
          this.db.appendRunEvent(thread.id, runId, ev);
          const finished = this.db.updateRun(runId, {
            status: 'completed',
            inputTokens: ev.usage.inputTokens,
            outputTokens: ev.usage.outputTokens,
            ...(ev.usage.costUsd !== undefined ? { costUsd: ev.usage.costUsd } : {}),
            finishedAt: new Date().toISOString(),
          });
          finalized = true;
          this.emit('run.finished', finished);
          yield { ...ev, runId };
          return;
        }

        if (ev.type === 'error') {
          if (assistantText) {
            this.db.appendEvent(
              thread.id,
              'assistant',
              { content: assistantText, partial: true },
              runId,
              effectivePolicy.locality,
            );
          }
          this.db.appendRunEvent(thread.id, runId, ev);
          this.emit('run.event', { threadId: thread.id, runId, event: ev });
          const status = ac.signal.aborted ? 'cancelled' : 'failed';
          const finished = this.db.updateRun(runId, {
            status,
            error: ev.message,
            finishedAt: new Date().toISOString(),
          });
          finalized = true;
          this.emit('run.finished', finished);
          yield { ...ev, runId };
          return;
        }

        this.db.appendRunEvent(thread.id, runId, ev);
        this.emit('run.event', { threadId: thread.id, runId, event: ev });
        yield { ...ev, runId };
      }

      if (!finalized) {
        if (assistantText) {
          this.db.appendEvent(
            thread.id,
            'assistant',
            { content: assistantText, partial: true },
            runId,
            effectivePolicy.locality,
          );
        }
        const msg = ac.signal.aborted
          ? ac.signal.reason instanceof Error
            ? ac.signal.reason.message
            : 'run cancelled'
          : 'provider stream ended without terminal event';
        const status = ac.signal.aborted ? 'cancelled' : 'failed';
        const errEv: RunEvent = { type: 'error', message: msg };
        this.db.appendRunEvent(thread.id, runId, errEv);
        this.emit('run.event', { threadId: thread.id, runId, event: errEv });
        const finished = this.db.updateRun(runId, { status, error: msg, finishedAt: new Date().toISOString() });
        finalized = true;
        this.emit('run.finished', finished);
        yield { ...errEv, runId };
      }
    } catch (err) {
      if (assistantText) {
        this.db.appendEvent(
          thread.id,
          'assistant',
          { content: assistantText, partial: true },
          runId,
          effectivePolicy.locality,
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status = ac.signal.aborted && !timedOut ? 'cancelled' : 'failed';
      const errEv: RunEvent = { type: 'error', message: msg };
      this.db.appendRunEvent(thread.id, runId, errEv);
      this.emit('run.event', { threadId: thread.id, runId, event: errEv });
      const finished = this.db.updateRun(runId, { status, error: msg, finishedAt: new Date().toISOString() });
      finalized = true;
      this.emit('run.finished', finished);
      yield { ...errEv, runId };
    } finally {
      clearTimeout(timer);
      if (input.signal) input.signal.removeEventListener('abort', onParentAbort);
      // Always abort on consumer disconnect / unwind so in-flight SDK & tools stop immediately (H5).
      if (!finalized && !ac.signal.aborted) {
        ac.abort(new Error('consumer disconnected'));
      }
      if (iterator && typeof iterator.return === 'function') {
        void Promise.resolve(iterator.return()).catch(() => {});
      }
      this.activeRuns.delete(runId);
      if (!finalized) {
        if (assistantText) {
          this.db.appendEvent(
            thread.id,
            'assistant',
            { content: assistantText, partial: true },
            runId,
            effectivePolicy.locality,
          );
        }
        const finished = this.db.updateRun(runId, {
          status: 'cancelled',
          error: 'consumer disconnected',
          finishedAt: new Date().toISOString(),
        });
        this.emit('run.finished', finished);
      }
    }
  }

  /**
   * Runs parallel child subtasks (e.g., batch NDA triage or parallel multi-law checks)
   * inheriting the parent thread's matter & privacy policy, with full cancellation and
   * per-item error isolation (M10).
   */
  async runBatchSubtasks(
    input: BatchSubtaskInput & {
      onItemComplete?: (item: BatchSubtaskResult, completed: number, total: number) => void;
    },
  ): Promise<BatchSubtaskResult[]> {
    const parentThread = this.db.getThread(input.parentThreadId);
    if (!parentThread) throw new Error(`unknown parent thread: ${input.parentThreadId}`);

    // Pre-check matter + thread-history policy + provider routing BEFORE creating any child threads
    // so a refused local_only / history-locked batch creates 0 empty threads (M5, G1).
    this.routeForThread(parentThread.id, {
      requestedId: input.providerId,
      task: input.items[0]?.task,
    });

    const validParentRunId =
      input.parentRunId && this.db.getRun(input.parentRunId) ? input.parentRunId : undefined;
    const concurrency = Math.max(1, Math.min(input.concurrency ?? 4, 10));
    const results: BatchSubtaskResult[] = new Array(input.items.length);
    let nextIdx = 0;
    let completedCount = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= input.items.length) return;
        const item = input.items[idx]!;
        if (input.signal?.aborted) {
          results[idx] = { label: item.label, runId: '', status: 'cancelled', output: null, error: 'batch cancelled' };
          completedCount++;
          input.onItemComplete?.(results[idx]!, completedCount, input.items.length);
          continue;
        }
        let childThreadId: string | null = null;
        let runId = '';
        try {
          const childThread = this.createThread({
            title: item.label,
            matterId: parentThread.matterId ?? undefined,
            task: item.task,
          });
          childThreadId = childThread.id;
          let status: 'completed' | 'failed' | 'cancelled' = 'failed';
          let output: unknown = null;
          let error: string | undefined;

          for await (const ev of this.runTurn({
            threadId: childThread.id,
            message: item.prompt,
            task: item.task,
            parentRunId: validParentRunId,
            providerId: input.providerId,
            reasoningEffort: input.reasoningEffort ?? parentThread.reasoningEffort ?? undefined,
            signal: input.signal,
          })) {
            runId = ev.runId;
            if (ev.type === 'done') {
              status = 'completed';
              output = ev.output;
            } else if (ev.type === 'error') {
              const rec = runId ? this.db.getRun(runId) : null;
              status = input.signal?.aborted || rec?.status === 'cancelled' ? 'cancelled' : 'failed';
              error = ev.message;
            }
          }
          results[idx] = {
            label: item.label,
            ...(childThreadId ? { threadId: childThreadId } : {}),
            runId,
            status,
            output,
            ...(error ? { error } : {}),
          };
        } catch (err) {
          results[idx] = {
            label: item.label,
            ...(childThreadId ? { threadId: childThreadId } : {}),
            runId,
            status: input.signal?.aborted ? 'cancelled' : 'failed',
            output: null,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          // Propagate the strictest locality of every child thread (including failed/cancelled runs)
          // onto the parent thread BEFORE any batch summary can be appended or replayed (H1).
          if (childThreadId) {
            let childLoc = this.db.strictestThreadLocality(childThreadId);
            if (runId) {
              const rec = this.db.getRun(runId);
              childLoc = stricterLocality(childLoc, rec ? rec.policyLocality : 'local_only');
            }
            this.db.tightenThreadLocality(parentThread.id, childLoc);
          }
        }
        completedCount++;
        input.onItemComplete?.(results[idx]!, completedCount, input.items.length);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, input.items.length) }, () => worker()));
    return results;
  }

  /**
   * Rebuilds clean alternating user/assistant history without consecutive duplicate user roles (M8).
   * Defense-in-depth (H1): fails closed if any historical assistant event has a stricter locality
   * than `driver` (or lacks both `policyLocality` and a valid `runId`).
   */
  private buildTurnMessages(
    threadId: string,
    latestImages?: ImageAttachment[],
    driver?: ProviderDriver,
  ): TurnMessage[] {
    const events = this.db.listEvents(threadId);
    const messages: TurnMessage[] = [];
    for (const ev of events) {
      if (ev.type === 'user') {
        const content = String((ev.payload as { content?: string }).content ?? '');
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'user') {
          prev.content = `${prev.content}\n\n${content}`;
        } else {
          messages.push({ role: 'user', content });
        }
      } else if (ev.type === 'assistant') {
        if (driver) {
          let evLoc: MatterLocality;
          if (ev.policyLocality) {
            evLoc = ev.policyLocality;
          } else if (ev.runId) {
            const rec = this.db.getRun(ev.runId);
            evLoc = rec ? rec.policyLocality : 'local_only';
          } else {
            evLoc = 'local_only';
          }
          if (!isProviderAllowedByLocality(driver, evLoc)) {
            const locLabel = evLoc === 'local_only' ? 'Local Only' : 'Enterprise Cloud Only';
            throw new PrivacyViolationError(
              `This thread contains ${locLabel} content from an earlier turn, so it cannot be sent to "${driver.id}". Switch to a ${evLoc === 'local_only' ? 'local' : 'local or enterprise'} model or start a new thread.`,
            );
          }
        }
        const content = String((ev.payload as { content?: string }).content ?? '');
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          prev.content = `${prev.content}\n\n${content}`;
        } else {
          messages.push({ role: 'assistant', content });
        }
      }
    }
    if (latestImages && latestImages.length > 0 && messages.length > 0) {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') last.images = latestImages;
    }
    return messages;
  }
}

export type { RunRecord };
