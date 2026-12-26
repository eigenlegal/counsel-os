import { randomUUID } from 'node:crypto';
import type {
  ApprovalRequest,
  InteractionMode,
  MatterLocality,
  RunEvent,
  TaskId,
} from '@counsel-os/contracts';
import { assembleSystemPrompt } from '@counsel-os/methodology';
import {
  ProviderRouter,
  type ImageAttachment,
  type ProviderDriver,
  type TurnMessage,
} from '@counsel-os/providers';
import {
  StateDb,
  WorkspaceStore,
  sweepDocket,
  type DocketReport,
  type MatterRecord,
  type RunRecord,
  type ThreadRecord,
} from '@counsel-os/storage';
import { classifyTaskByRules } from './classify';
import { buildEngineTools, type PolicyScopedTool } from './tools';

export interface EngineNotification {
  event: string;
  payload: unknown;
}

export type EngineListener = (notification: EngineNotification) => void;

export interface EngineOptions {
  workspaceRoot: string;
  drivers?: ProviderDriver[];
  defaultProviderId?: string;
  workspaceLocality?: MatterLocality;
  stepTimeoutMs?: number;
  extraTools?: () => PolicyScopedTool[];
}

export interface RunTurnInput {
  threadId: string;
  message: string;
  images?: ImageAttachment[];
  providerId?: string;
  task?: TaskId;
  parentRunId?: string;
  timeoutMs?: number;
}

export interface BatchSubtaskInput {
  parentThreadId: string;
  parentRunId?: string;
  items: Array<{ label: string; prompt: string; task?: TaskId }>;
  concurrency?: number;
  providerId?: string;
}

export interface BatchSubtaskResult {
  label: string;
  runId: string;
  status: 'completed' | 'failed';
  output: unknown;
  error?: string;
}

/**
 * Core event-sourced Counsel OS v2 engine.
 * Single source of truth for Desktop UI, CLI, Daemon, and public MCP server.
 */
export class CounselEngine {
  readonly workspace: WorkspaceStore;
  readonly db: StateDb;
  readonly router: ProviderRouter;
  private workspaceLocality: MatterLocality;
  private readonly defaultStepTimeoutMs: number;
  private readonly extraToolsProvider?: () => PolicyScopedTool[];
  private readonly listeners = new Set<EngineListener>();
  private readonly activeRuns = new Map<string, AbortController>();

  constructor(opts: EngineOptions) {
    this.workspace = new WorkspaceStore(opts.workspaceRoot);
    this.workspace.ensureLayout();
    this.db = StateDb.forWorkspace(this.workspace.root);
    this.router = new ProviderRouter(opts.drivers ?? [], opts.defaultProviderId);
    this.workspaceLocality = opts.workspaceLocality ?? 'standard';
    this.defaultStepTimeoutMs = opts.stepTimeoutMs ?? 300_000;
    this.extraToolsProvider = opts.extraTools;
  }

  close(): void {
    for (const ac of this.activeRuns.values()) ac.abort(new Error('engine closing'));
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
    this.workspaceLocality = locality;
  }

  async reindex(): Promise<{ indexed: number; removed: number }> {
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
    const matter = this.db.createMatter(input);
    const matterMdPath = `matters/${matter.id}/matter.md`;
    if (!this.workspace.exists(matterMdPath)) {
      this.workspace.writeText(
        matterMdPath,
        [
          '---',
          `title: "${matter.title.replace(/"/g, '\\"')}"`,
          `stage: ${matter.stage}`,
          `locality: ${matter.locality}`,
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

  updateMatterPolicy(
    matterId: string,
    patch: { locality?: MatterLocality; interactionMode?: InteractionMode; stage?: MatterRecord['stage'] },
  ): MatterRecord {
    const updated = this.db.updateMatterPolicy(matterId, patch);
    this.emit('matter.updated', updated);
    return updated;
  }

  docket(windowDays = 60): DocketReport {
    return sweepDocket(this.workspace, { windowDays });
  }

  // ── Threads & Approvals ──────────────────────────────────────────────────

  createThread(input: { title?: string; matterId?: string; task?: TaskId } = {}): ThreadRecord {
    const thread = this.db.createThread(input);
    this.emit('thread.created', thread);
    return thread;
  }

  listApprovals(status?: ApprovalRequest['status']): ApprovalRequest[] {
    return this.db.listApprovals(status);
  }

  async decideApproval(id: string, decision: 'approve' | 'reject') {
    const result = this.db.decideApproval(id, decision, this.workspace);
    this.emit('approval.decided', result);
    if (result.approval.status === 'approved') {
      await this.reindex();
    }
    return result;
  }

  cancelRun(runId: string): boolean {
    const ac = this.activeRuns.get(runId);
    if (!ac) return false;
    ac.abort(new Error('cancelled by user'));
    return true;
  }

  // ── Turn Execution ───────────────────────────────────────────────────────

  async *runTurn(input: RunTurnInput): AsyncIterable<RunEvent & { runId: string }> {
    const thread = this.db.getThread(input.threadId);
    if (!thread) {
      const errId = randomUUID();
      yield { type: 'error', message: `unknown thread: ${input.threadId}`, runId: errId };
      return;
    }

    const policy = this.db.policyForMatter(thread.matterId, this.workspaceLocality);
    const task: TaskId = input.task ?? thread.task ?? classifyTaskByRules(input.message);

    // Pre-dispatch policy & provider routing — happens BEFORE user message persistence
    // so a refused `local_only` step leaves no unanswered user prompt.
    let routed;
    try {
      const scores = this.db.scoresForTask(task);
      routed = this.router.route({
        requestedId: input.providerId,
        task,
        locality: policy.locality,
        scores,
      });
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

    // Persist user message event
    this.db.appendEvent(thread.id, 'user', { content: input.message }, runId);
    this.emit('run.started', run);

    // Reconstruct conversation history from persisted events
    const history = this.buildTurnMessages(thread.id, input.images);

    // Assemble host-agnostic system prompt with Practice, Matter, and Counterparty context
    const practiceText = this.workspace.exists('practice/practice.md')
      ? this.workspace.readText('practice/practice.md')
      : null;
    let matterText: string | null = null;
    let counterpartyText: string | null = null;
    if (thread.matterId) {
      const matterPath = `matters/${thread.matterId}/matter.md`;
      if (this.workspace.exists(matterPath)) matterText = this.workspace.readText(matterPath);
      const matter = this.db.getMatter(thread.matterId);
      if (matter?.counterparty) {
        const slug = matter.counterparty.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const cpPath = `counterparties/${slug}.md`;
        if (this.workspace.exists(cpPath)) counterpartyText = this.workspace.readText(cpPath);
      }
    }

    const synthesizedEvents: RunEvent[] = [];
    const tools = buildEngineTools({
      workspace: this.workspace,
      db: this.db,
      policy,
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
    });

    const system = assembleSystemPrompt({
      practiceText,
      matterText,
      counterpartyText,
      policy,
      availableTools: tools.map(t => t.name),
    });

    const ac = new AbortController();
    this.activeRuns.set(runId, ac);
    const timeoutMs = input.timeoutMs ?? this.defaultStepTimeoutMs;
    const timer = setTimeout(() => ac.abort(new Error(`step timed out after ${timeoutMs}ms`)), timeoutMs);

    let assistantText = '';
    let finalized = false;

    try {
      const stream = routed.driver.runTurn({
        system,
        messages: history,
        tools,
        enableWebSearch: policy.locality !== 'local_only',
        signal: ac.signal,
      });

      for await (const ev of stream) {
        if (ev.type === 'text') {
          assistantText += ev.text;
          this.emit('run.event', { threadId: thread.id, runId, event: ev });
          yield { ...ev, runId };
          continue;
        }

        // Flush any events synthesized during a tool call right after its tool_result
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
          if (assistantText) {
            this.db.appendEvent(thread.id, 'assistant', { content: assistantText }, runId);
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
          this.db.appendRunEvent(thread.id, runId, ev);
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
        const msg = ac.signal.aborted
          ? ac.signal.reason instanceof Error
            ? ac.signal.reason.message
            : 'run cancelled'
          : 'provider stream ended without terminal event';
        const status = ac.signal.aborted ? 'cancelled' : 'failed';
        const errEv: RunEvent = { type: 'error', message: msg };
        this.db.appendRunEvent(thread.id, runId, errEv);
        const finished = this.db.updateRun(runId, { status, error: msg, finishedAt: new Date().toISOString() });
        finalized = true;
        this.emit('run.finished', finished);
        yield { ...errEv, runId };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = ac.signal.aborted ? 'cancelled' : 'failed';
      const errEv: RunEvent = { type: 'error', message: msg };
      this.db.appendRunEvent(thread.id, runId, errEv);
      const finished = this.db.updateRun(runId, { status, error: msg, finishedAt: new Date().toISOString() });
      finalized = true;
      this.emit('run.finished', finished);
      yield { ...errEv, runId };
    } finally {
      clearTimeout(timer);
      this.activeRuns.delete(runId);
      if (!finalized) {
        this.db.updateRun(runId, {
          status: 'cancelled',
          error: 'consumer disconnected',
          finishedAt: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * Runs parallel child subtasks (e.g., batch NDA triage or parallel multi-law checks)
   * inheriting the parent thread's matter & privacy policy.
   */
  async runBatchSubtasks(input: BatchSubtaskInput): Promise<BatchSubtaskResult[]> {
    const parentThread = this.db.getThread(input.parentThreadId);
    if (!parentThread) throw new Error(`unknown parent thread: ${input.parentThreadId}`);
    const concurrency = Math.max(1, Math.min(input.concurrency ?? 4, 10));
    const results: BatchSubtaskResult[] = new Array(input.items.length);
    let nextIdx = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= input.items.length) return;
        const item = input.items[idx]!;
        const childThread = this.createThread({
          title: item.label,
          matterId: parentThread.matterId ?? undefined,
          task: item.task,
        });
        let runId = '';
        let status: 'completed' | 'failed' = 'failed';
        let output: unknown = null;
        let error: string | undefined;

        for await (const ev of this.runTurn({
          threadId: childThread.id,
          message: item.prompt,
          task: item.task,
          parentRunId: input.parentRunId,
          providerId: input.providerId,
        })) {
          runId = ev.runId;
          if (ev.type === 'done') {
            status = 'completed';
            output = ev.output;
          } else if (ev.type === 'error') {
            status = 'failed';
            error = ev.message;
          }
        }
        results[idx] = { label: item.label, runId, status, output, ...(error ? { error } : {}) };
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, input.items.length) }, () => worker()));
    return results;
  }

  private buildTurnMessages(threadId: string, latestImages?: ImageAttachment[]): TurnMessage[] {
    const events = this.db.listEvents(threadId);
    const messages: TurnMessage[] = [];
    for (const ev of events) {
      if (ev.type === 'user') {
        const content = String((ev.payload as { content?: string }).content ?? '');
        messages.push({ role: 'user', content });
      } else if (ev.type === 'assistant') {
        const content = String((ev.payload as { content?: string }).content ?? '');
        messages.push({ role: 'assistant', content });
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
