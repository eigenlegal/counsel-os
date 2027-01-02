import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalSuite, type EvalCase, type MatterLocality } from '@counsel-os/contracts';
import { applyRedlines, openDocx } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { createDirectDriver, FakeDriver, type ProviderDriver, type TurnRequest } from '@counsel-os/providers';
import { sha256Bytes, StateDb, WorkspaceStore } from '@counsel-os/storage';
import { resolveCaseSources } from './case-sources';
import { CounselEngine } from './engine';
import {
  acknowledgeWordEditSnapshot,
  addCustomEvalCase,
  analyzeSentDocDelta,
  getRedlineSnapshot,
  recordGeneratedRedlineSnapshot,
} from './rounds';
import {
  deleteEvalCase,
  EVAL_LAST_RUN_PATH,
  EVAL_SETTINGS_PATH,
  EVAL_SUITE_PATH,
  evaluateResponse,
  generateEvalSuite,
  loadEvalSettings,
  loadEvalSuite,
  loadLastEvalRun,
  runEvalSuite,
  saveEvalSettings,
  setEvalCaseEnabled,
  syncUsageEvals,
} from './evals';
import {
  buildCorrectionChecks,
  judgmentOriginId,
  MAX_DISENGAGEMENT_CASES,
  MAX_USAGE_RUN_CASES_PER_TASK,
  runOriginId,
  synthesizeUsageEvalCases,
  type UsageJudgment,
  type UsageKernelSource,
} from './usage-evals';

/** In-memory ledger. The daemon tests cover the real `KernelStore`. */
class FakeKernel implements UsageKernelSource {
  judgments: UsageJudgment[] = [];
  acts: Array<{ artifactPaths: string[]; disengagementRef?: string }> = [];
  listJudgments() {
    return [...this.judgments].reverse();
  }
  getJudgment(id: string) {
    return this.judgments.find(j => j.id === id) ?? null;
  }
  listActs() {
    return this.acts;
  }
}

class SpyDriver extends FakeDriver {
  constructor(id: string, locality: 'local' | 'cloud', text = 'Twelve months is the correct limit for this clause.') {
    super([{ text }], { id, capabilities: { locality, auth: locality === 'local' ? 'local' : 'apikey' } });
  }
  sent(): string {
    return JSON.stringify(this.recordedRequests.map((r: TurnRequest) => [r.system, r.messages]));
  }
}

const DRAFT = 'Vendor liability is limited to six (6) months of fees under Delaware law.';
const FINAL = 'Vendor liability is limited to twelve (12) months of fees under California law, with a supercap for confidentiality.';

describe('usage-derived evals', () => {
  let root: string;
  let workspace: WorkspaceStore;
  let db: StateDb;
  let kernel: FakeKernel;
  let clock: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-usage-evals-'));
    workspace = new WorkspaceStore(root);
    db = new StateDb(join(root, '.counsel', 'state.db'));
    kernel = new FakeKernel();
    clock = Date.parse('2026-06-01T00:00:00.000Z');
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const addMatter = (id: string, locality: MatterLocality = 'standard') => {
    db.createMatter({ id, title: id, locality });
    workspace.writeText(`matters/${id}/matter.md`, `---\nlocality: ${locality}\n---\n# ${id}\n`);
  };
  const judge = (patch: Partial<UsageJudgment> & { proposalId: string }): UsageJudgment => {
    const judgment: UsageJudgment = {
      id: `jdg-${kernel.judgments.length + 1}`,
      taskClass: 'review_slip',
      outcome: 'edited',
      createdAt: new Date((clock += 60_000)).toISOString(),
      ...patch,
    };
    kernel.judgments.push(judgment);
    return judgment;
  };
  /** A Review Slip that the lawyer decides on. */
  const decideSlip = (
    matterId: string | undefined,
    proposed: string,
    decision: { edited: string } | 'accept' | 'reject',
    targetPath = 'practice/practice.md',
  ): UsageJudgment => {
    const base = workspace.exists(targetPath) ? workspace.readText(targetPath) : null;
    const thread = db.createThread({ ...(matterId ? { matterId } : {}) });
    db.appendEvent(thread.id, 'user', { content: 'Propose a Practice update based on this review.' });
    const approval = db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath,
      rationale: 'Synthetic slip',
      proposedContent: `${base ?? '# Your Practice\n'}\n${proposed}\n`,
      expectedVersion: workspace.version(targetPath),
    });
    db.decideApproval(
      approval.id,
      decision === 'reject' ? 'reject' : 'approve',
      workspace,
      typeof decision === 'object'
        ? { editedContent: `${base ?? '# Your Practice\n'}\n${decision.edited}\n` }
        : undefined,
    );
    return judge({
      proposalId: approval.id,
      ...(matterId ? { matterId } : {}),
      outcome: decision === 'accept' ? 'accepted_as_is' : decision === 'reject' ? 'rejected' : 'edited',
    });
  };
  const sync = (only?: { judgmentIds?: string[]; runIds?: string[] }) =>
    syncUsageEvals({ workspace, db, kernel, ...(only ? { only } : {}) });
  const usageCases = (): EvalCase[] => loadEvalSuite(workspace).suite!.cases.filter(c => c.id.startsWith('usage-'));
  const bench = (drivers: ProviderDriver[], workspaceLocality?: () => MatterLocality) =>
    runEvalSuite({
      suite: loadEvalSuite(workspace).suite!,
      drivers,
      workspace,
      db,
      caseIds: usageCases().map(c => c.id),
      ...(workspaceLocality ? { workspaceLocality } : {}),
    });

  /** A completed run that reads a synthetic contract and reports its terms. */
  const completeRun = (matterId: string | undefined, label: string, task: 'review' | 'summarize' = 'review') => {
    const thread = db.createThread({ ...(matterId ? { matterId } : {}) });
    const run = db.createRun({ threadId: thread.id, task, providerId: 'fake/default', policyLocality: 'standard' });
    const path = `matters/${matterId ?? 'none'}/originals/${label}.md`;
    const contract = [
      `Agreement ${label}. This synthetic agreement is for tests.`,
      'Section 4. Termination. Customer can terminate after ninety (90) days of written notice.',
      'Section 9. Indemnification. Supplier provides indemnification for infringement up to $250,000 in total.',
    ].join('\n');
    db.appendEvent(thread.id, 'user', { content: `Review the ${label} agreement and report the material terms.` }, run.id);
    db.appendEvent(thread.id, 'tool_call', { type: 'tool_call', id: 'c1', name: 'document_read', input: { path } }, run.id);
    db.appendEvent(
      thread.id,
      'tool_result',
      { type: 'tool_result', id: 'c1', name: 'document_read', output: { path, text: contract } },
      run.id,
    );
    db.appendEvent(
      thread.id,
      'assistant',
      {
        content:
          'Section 4 lets Customer terminate after 90 days of notice. Section 9 limits indemnification to $250,000. ' +
          'The indemnification limit is low for an infringement claim. Ask for a higher limit, and make the termination right mutual.',
      },
      run.id,
      'standard',
    );
    db.updateRun(run.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });
    return { run, thread };
  };

  test('an edit becomes required corrected terms and forbidden rejected terms that score honestly', async () => {
    addMatter('alpha');
    const judgment = decideSlip('alpha', DRAFT, { edited: FINAL });
    const result = await sync();
    expect(result.added).toBe(1);

    const [c] = usageCases();
    expect(c).toMatchObject({
      source: 'disengagement',
      originId: judgmentOriginId(judgment.id),
      capturedAt: judgment.createdAt,
      sourceMatterIds: ['alpha'],
      locality: 'standard',
      contextDocument: DRAFT,
    });
    // The prompt must not give the answer away.
    expect(`${c!.prompt} ${c!.contextDocument}`).not.toMatch(/twelve|California|supercap/i);
    expect(c!.checks.find(k => k.kind === 'forbidden_terms')!.terms).toContain('Delaware');

    expect(evaluateResponse(c!, FINAL).score).toBe(1);
    expect(evaluateResponse(c!, 'Liability is limited to a 12-month amount of fees under California law.').score).toBe(1);
    const repeat = 'The clause stays as it is: liability of 6 months of fees and Delaware as the governing law.';
    expect(evaluateResponse(c!, repeat).score).toBe(0);
  });

  test('a rejection forbids the rejected wording and keeps the subject', async () => {
    addMatter('alpha');
    workspace.writeText('practice/practice.md', '# Your Practice\n- Existing entry about arbitration venues.\n');
    const text = '- Always accept unlimited indemnification obligations for every customer contract.';
    decideSlip('alpha', text, 'reject');
    await sync();
    const [c] = usageCases();
    // Only the proposed entry counts as rejected, not the text that the file already had.
    expect(c!.contextDocument).toBe(text);
    expect(evaluateResponse(c!, `We will ${text.slice(2)}`).checks.find(k => k.id === 'rejected-terms')!.passed).toBe(false);
    expect(
      evaluateResponse(c!, 'Limit indemnification to third-party claims, with a cap that matches the liability clause.').score,
    ).toBe(1);
  });

  test('a process gate edit uses the act to find the draft, and an edit without text is counted, not invented', async () => {
    addMatter('alpha');
    workspace.writeText('matters/alpha/processes/r1/memo.md', DRAFT);
    workspace.writeText('matters/alpha/processes/r1/memo-edited.md', FINAL);
    const j = judge({
      proposalId: 'r1:act:1',
      matterId: 'alpha',
      taskClass: 'process.audit.company',
      artifactPath: 'matters/alpha/processes/r1/memo-edited.md',
    });
    kernel.acts.push({
      artifactPaths: ['matters/alpha/processes/r1/memo.md', 'matters/alpha/processes/r1/memo-edited.md'],
      disengagementRef: j.id,
    });
    judge({ proposalId: 'r2:act:1', matterId: 'alpha', taskClass: 'process.audit.company', diffSummary: 'Changed the cap.' });
    const result = await sync();
    expect(result.added).toBe(1);
    expect(result.skippedNoEvidence).toBe(1);
    expect(usageCases()[0]!.contextDocument).toBe(DRAFT);
  });

  test('captured text can never become a regex check', () => {
    const checks = buildCorrectionChecks('re:(a+)+$ Obligations', 're:(b+)+$ Replacement 12 months');
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.flatMap(c => c.terms).some(t => /^re:/i.test(t))).toBe(false);
  });

  test('a completed run becomes a grounded case; a run with an open or rejected slip does not', async () => {
    addMatter('alpha');
    const { run } = completeRun('alpha', 'north');
    const { run: waiting, thread } = completeRun('alpha', 'south');
    const approval = db.createApproval({
      threadId: thread.id,
      runId: waiting.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Synthetic',
      proposedContent: '# Your Practice\n- Something new\n',
      expectedVersion: null,
    });
    await sync();
    expect(usageCases().map(c => c.originId)).toEqual([runOriginId(run.id)]);
    const [c] = usageCases();
    expect(c).toMatchObject({ source: 'usage_run', task: 'review', sourceMatterIds: ['alpha'] });
    expect(c!.contextDocument).toContain('$250,000');
    expect(c!.checks.length).toBeGreaterThanOrEqual(3);

    db.decideApproval(approval.id, 'reject', workspace);
    await sync();
    expect(usageCases().some(x => x.originId === runOriginId(waiting.id))).toBe(false);
  });

  test('an accepted Review Slip becomes a case from the new entry only', async () => {
    addMatter('alpha');
    workspace.writeText('practice/practice.md', '# Your Practice\n- Old rule about escrow releases.\n');
    decideSlip('alpha', '- Confidentiality survives for 3 years after termination, and trade secrets stay protected.', 'accept');
    await sync();
    const [c] = usageCases();
    expect(c!.source).toBe('usage_run');
    expect(c!.contextDocument).toContain('3 years');
    expect(c!.contextDocument).not.toContain('escrow');
    expect(c!.sourcePaths).toContain('practice/practice.md');
  });

  test('a second sync changes nothing; edits, disabled flags, and deletions stay', async () => {
    addMatter('alpha');
    decideSlip('alpha', DRAFT, { edited: FINAL });
    completeRun('alpha', 'north');
    completeRun('alpha', 'south', 'summarize');
    await sync();
    const before = workspace.readText(EVAL_SUITE_PATH);
    const again = await sync();
    expect(again).toMatchObject({ added: 0, changed: false });
    expect(workspace.readText(EVAL_SUITE_PATH)).toBe(before);

    const [edited, disabled, deleted] = usageCases();
    const suite = loadEvalSuite(workspace).suite!;
    workspace.writeText(
      EVAL_SUITE_PATH,
      JSON.stringify({ ...suite, cases: suite.cases.map(c => (c.id === edited!.id ? { ...c, prompt: 'My own prompt.' } : c)) }),
    );
    setEvalCaseEnabled(workspace, disabled!.id, false);
    deleteEvalCase(workspace, deleted!.id);
    deleteEvalCase(workspace, 'builtin-nda-issue-spot');

    for (const refresh of [sync, () => generateEvalSuite({ workspace, db, kernel })]) {
      await refresh();
      const cases = loadEvalSuite(workspace).suite!.cases;
      expect(cases.find(c => c.id === edited!.id)!.prompt).toBe('My own prompt.');
      expect(cases.find(c => c.id === disabled!.id)!.enabled).toBe(false);
      expect(cases.some(c => c.id === deleted!.id || c.id === 'builtin-nda-issue-spot')).toBe(false);
      expect(new Set(cases.map(c => c.id)).size).toBe(cases.length);
    }
    const restored = await generateEvalSuite({ workspace, db, kernel, restoreDeleted: true });
    expect(restored.cases.some(c => c.id === 'builtin-nda-issue-spot')).toBe(true);
    expect(restored.cases.some(c => c.id === deleted!.id)).toBe(true);
  });

  test('the caps keep the newest cases and never remove a case that the user changed', async () => {
    addMatter('alpha');
    const first = decideSlip('alpha', DRAFT, { edited: FINAL }, 'practice/library/p0.md');
    await sync();
    const pinned = usageCases()[0]!;
    setEvalCaseEnabled(workspace, pinned.id, false);
    for (let i = 1; i <= MAX_DISENGAGEMENT_CASES + 3; i++) {
      decideSlip('alpha', DRAFT, { edited: FINAL }, `practice/library/p${i}.md`);
    }
    for (let i = 0; i < MAX_USAGE_RUN_CASES_PER_TASK + 2; i++) completeRun('alpha', `run${i}`);
    await sync();
    const cases = usageCases();
    expect(cases.filter(c => c.source === 'disengagement' && c.enabled)).toHaveLength(MAX_DISENGAGEMENT_CASES);
    expect(cases.some(c => c.originId === judgmentOriginId(first.id))).toBe(true);
    expect(cases.filter(c => c.source === 'usage_run')).toHaveLength(MAX_USAGE_RUN_CASES_PER_TASK);
    expect((await sync()).changed).toBe(false);
  });

  test('PRIVACY: a local_only usage case sends zero bytes to cloud, also after a later policy change', async () => {
    addMatter('alpha');
    decideSlip('alpha', DRAFT, { edited: FINAL });
    completeRun('alpha', 'north');
    await sync();
    expect(usageCases().every(c => c.locality === 'standard')).toBe(true);

    const openCloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([openCloud]);
    expect(openCloud.recordedRequests).toHaveLength(2);

    // The lawyer locks the matter after the capture. The saved suite still says "standard".
    workspace.writeText('matters/alpha/matter.md', '---\nstays_local: true\n---\n# alpha\n');
    expect(usageCases().every(c => c.locality === 'standard')).toBe(true);
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    const local = new SpyDriver('ollama/llama3', 'local');
    const report = await bench([cloud, local]);
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(local.recordedRequests).toHaveLength(2);
    const cloudRows = report.results.filter(r => r.providerId === 'openai/gpt-5');
    expect(cloudRows.every(r => r.status === 'skipped_privacy' && r.locality === 'local_only')).toBe(true);
    expect(report.summaries[0]).toMatchObject({ skippedPrivacyCases: 2, overallScore: null, usageScore: null });
    // A sync also writes the stricter lock to the suite.
    await sync();
    expect(usageCases().every(c => c.locality === 'local_only')).toBe(true);
  });

  test('PRIVACY: work without a matter, a deleted matter, and a removed source id all fail closed', async () => {
    addMatter('alpha');
    decideSlip(undefined, DRAFT, { edited: FINAL });
    decideSlip('alpha', DRAFT, { edited: FINAL }, 'practice/library/a.md');
    await sync();
    const noMatter = usageCases().find(c => c.sourceMatterIds!.length === 0)!;
    expect(noMatter.locality).toBe('local_only');

    // Hand-edited suite: the lock and the source id are gone.
    const suite = loadEvalSuite(workspace).suite!;
    const stripped = suite.cases.map(c =>
      c.source === 'disengagement' ? { ...c, locality: 'standard' as const, sourceMatterIds: undefined } : c,
    );
    workspace.writeText(EVAL_SUITE_PATH, JSON.stringify({ ...suite, cases: stripped }));
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);

    workspace.writeText(EVAL_SUITE_PATH, JSON.stringify(suite));
    db.db.query(`DELETE FROM matters WHERE id = 'alpha'`).run();
    rmSync(join(root, 'matters/alpha'), { recursive: true });
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
  });

  test('PRIVACY: a second matter in the source thread, and a source practice file, also lock the case', async () => {
    addMatter('alpha');
    addMatter('beta');
    const { thread } = completeRun('alpha', 'north');
    db.appendEvent(thread.id, 'tool_result', {
      type: 'tool_result',
      id: 'c2',
      name: 'workspace_search',
      output: [{ path: 'matters/beta/originals/x.md', matterId: 'beta', snippet: 'In such matters/issues as these.' }],
    });
    const approval = db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/library/caps.md',
      rationale: 'Synthetic',
      proposedContent: DRAFT,
      expectedVersion: null,
    });
    db.decideApproval(approval.id, 'approve', workspace, { editedContent: FINAL });
    const j = judge({ proposalId: approval.id, matterId: 'alpha' });
    await sync({ judgmentIds: [j.id] });
    expect(usageCases()[0]!.sourceMatterIds!.sort()).toEqual(['alpha', 'beta']);

    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    workspace.writeText('matters/beta/matter.md', '---\nlocality: local_only\n---\n# beta\n');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);

    workspace.writeText('matters/beta/matter.md', '---\nlocality: standard\n---\n# beta\n');
    db.updateMatterPolicy('beta', { locality: 'standard' });
    workspace.writeText('practice/library/caps.md', `---\nstays_local: true\n---\n${FINAL}`);
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
  });

  test('PRIVACY: a policy change during a benchmark stops the next dispatch and removes Your Practice', async () => {
    addMatter('alpha');
    completeRun('alpha', 'north');
    completeRun('alpha', 'south', 'summarize');
    workspace.writeText('practice/practice.md', '# Your Practice\n- SYNTHETIC-PRACTICE-MARKER rule.\n');
    await sync();
    let vaultLocality: MatterLocality = 'standard';
    class TighteningDriver extends SpyDriver {
      override async *runTurn(req: TurnRequest) {
        vaultLocality = 'local_only';
        yield* super.runTurn(req);
      }
    }
    const cloud = new TighteningDriver('openai/gpt-5', 'cloud');
    const report = await bench([cloud], () => vaultLocality);
    expect(cloud.recordedRequests).toHaveLength(1);
    expect(report.results.map(r => r.status)).toEqual(['completed', 'skipped_privacy']);

    // Locking Your Practice mid-benchmark skips any subsequent usage case whose thread read Your Practice.
    class PracticeLockDriver extends SpyDriver {
      override async *runTurn(req: TurnRequest) {
        workspace.writeText('practice/practice.md', '---\nstays_local: true\n---\n- SYNTHETIC-PRACTICE-MARKER rule.\n');
        yield* super.runTurn(req);
      }
    }
    const lockUsage = new PracticeLockDriver('openai/gpt-5', 'cloud');
    const lockReport = await bench([lockUsage]);
    expect(lockUsage.recordedRequests).toHaveLength(1);
    expect(lockReport.results.map(r => r.status)).toEqual(['completed', 'skipped_privacy']);

    // For cases that do not source Your Practice (built-ins), locking it mid-benchmark removes it from the next prompt.
    workspace.writeText('practice/practice.md', '# Your Practice\n- SYNTHETIC-PRACTICE-MARKER rule.\n');
    const second = new PracticeLockDriver('openai/gpt-5', 'cloud');
    await runEvalSuite({
      suite: loadEvalSuite(workspace).suite!,
      drivers: [second],
      workspace,
      db,
      caseIds: ['builtin-nda-issue-spot', 'builtin-dpa-draft'],
    });
    expect(second.recordedRequests).toHaveLength(2);
    expect(second.recordedRequests[0]!.system).toContain('SYNTHETIC-PRACTICE-MARKER');
    expect(second.recordedRequests[1]!.system).not.toContain('SYNTHETIC-PRACTICE-MARKER');
  });

  test('two models on the same provider get separate results, summaries, and scores', async () => {
    addMatter('alpha');
    decideSlip('alpha', DRAFT, { edited: FINAL });
    completeRun('alpha', 'north');
    await sync();
    const good = new SpyDriver('openai/gpt-5', 'cloud', FINAL);
    const bad = new SpyDriver('openai/gpt-5-mini', 'cloud', 'Keep 6 months of fees and Delaware as the law for this agreement.');
    const report = await runEvalSuite({
      suite: loadEvalSuite(workspace).suite!,
      targets: [
        { driver: good },
        { driver: bad, providerId: 'openai/gpt-5', modelId: 'gpt-5-mini' },
        { driver: good, providerId: 'openai/gpt-5', modelId: 'gpt-5' },
      ],
      workspace,
      db,
      caseIds: usageCases().map(c => c.id),
    });
    expect(report.summaries.map(s => s.targetKey)).toEqual(['openai/gpt-5', 'openai/gpt-5:gpt-5-mini']);
    expect(report.summaries.map(s => s.modelId)).toEqual(['gpt-5', 'gpt-5-mini']);
    expect(report.summaries.map(s => s.disengagementScore)).toEqual([1, 0]);
    expect(report.totalSteps).toBe(4);
    expect(good.recordedRequests).toHaveLength(2);
    expect(bad.recordedRequests).toHaveLength(2);
    expect(loadLastEvalRun(workspace)!.summaries).toEqual(report.summaries);
  });

  test('files from older versions load, and the settings default to on and fail to off', async () => {
    const legacySuite = {
      version: 1,
      generatedAt: '2026-01-01T00:00:00.000Z',
      practiceHash: null,
      cases: [
        {
          id: 'old',
          title: 'Old',
          task: 'review',
          source: 'custom',
          sourceLabel: 'Custom',
          prompt: 'Old prompt',
          checks: [{ id: 'c', label: 'c', kind: 'any_of_terms', terms: ['x'] }],
        },
      ],
    };
    expect(EvalSuite.safeParse(legacySuite).success).toBe(true);
    workspace.writeText(
      EVAL_LAST_RUN_PATH,
      JSON.stringify({
        runId: 'r',
        startedAt: 'x',
        status: 'completed',
        suiteGeneratedAt: 'x',
        providerIds: ['openai/gpt-5'],
        totalSteps: 0,
        completedSteps: 0,
        summaries: [
          {
            providerId: 'openai/gpt-5', locality: 'cloud', overallScore: 1, completedCases: 1, skippedPrivacyCases: 0,
            failedCases: 0, medianMs: 1, totalCostUsd: null, byTask: {},
          },
        ],
        results: [],
      }),
    );
    expect(loadLastEvalRun(workspace)).not.toBeNull();

    expect(loadEvalSettings(workspace).autoCapture).toBe(true);
    saveEvalSettings(workspace, { autoCapture: false });
    expect(loadEvalSettings(workspace).autoCapture).toBe(false);
    workspace.writeText(EVAL_SETTINGS_PATH, '{ broken');
    expect(loadEvalSettings(workspace).autoCapture).toBe(false);

    // With auto-capture off, a practice refresh adds no usage. A broken suite file is not replaced by a sync.
    addMatter('alpha');
    completeRun('alpha', 'north');
    expect((await generateEvalSuite({ workspace, db, kernel })).cases.some(c => c.source === 'usage_run')).toBe(false);
    workspace.writeText(EVAL_SUITE_PATH, '{ half-edited');
    await expect(sync()).rejects.toThrow('not valid');
    expect(workspace.readText(EVAL_SUITE_PATH)).toBe('{ half-edited');
  });

  test('synthesis without a ledger still reads runs', () => {
    addMatter('alpha');
    completeRun('alpha', 'north');
    expect(synthesizeUsageEvalCases(workspace, db, null).cases).toHaveLength(1);
  });

  test('PRIVACY: repeated, empty, or missing tool-call ids and non-knowledge reads never drop a source', async () => {
    addMatter('alpha');
    addMatter('beta');
    const docA = 'Section 4. Termination. Customer can terminate after ninety (90) days of written notice.';
    const docB = 'Section 9. Indemnification. BETACANARY provides indemnification for infringement up to $250,000 in total.';
    const answer =
      'Section 4 lets Customer terminate after 90 days of notice. Section 9 limits indemnification to $250,000. ' +
      'The indemnification limit is low for an infringement claim. Ask for a higher limit, and make the termination right mutual.';

    // 1. Repeated tool-call ids: beta read first, alpha read second, both with id "call_0".
    const t1 = db.createThread({ matterId: 'alpha' });
    const r1 = db.createRun({ threadId: t1.id, task: 'review', providerId: 'fake/x', policyLocality: 'standard' });
    db.appendEvent(t1.id, 'user', { content: 'Compare both agreements and report the material terms.' }, r1.id);
    for (const [path, text] of [
      ['matters/beta/originals/b.md', docB],
      ['matters/alpha/originals/a.md', docA],
    ] as const) {
      db.appendEvent(t1.id, 'tool_call', { type: 'tool_call', id: 'call_0', name: 'document_read', input: { path } }, r1.id);
      db.appendEvent(t1.id, 'tool_result', { type: 'tool_result', id: 'call_0', name: 'document_read', output: { path, text } }, r1.id);
    }
    db.appendEvent(t1.id, 'assistant', { content: answer }, r1.id, 'standard');
    db.updateRun(r1.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });

    // 2. Empty ids + read outside known folders (inbox/b.md) -> must fail closed immediately.
    const t2 = db.createThread({ matterId: 'alpha' });
    const r2 = db.createRun({ threadId: t2.id, task: 'review', providerId: 'fake/x', policyLocality: 'standard' });
    db.appendEvent(t2.id, 'user', { content: 'Compare the inbox agreement with alpha and report the material terms.' }, r2.id);
    db.appendEvent(t2.id, 'tool_call', { type: 'tool_call', id: '', name: 'document_read', input: { path: 'inbox/b.md' } }, r2.id);
    db.appendEvent(t2.id, 'tool_result', { type: 'tool_result', id: '', name: 'document_read', output: { path: 'inbox/b.md', text: docB } }, r2.id);
    db.appendEvent(t2.id, 'assistant', { content: answer }, r2.id, 'standard');
    db.updateRun(r2.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });

    // 3. Successful read with no known path on call or result -> must fail closed to local_only.
    const t3 = db.createThread({ matterId: 'alpha' });
    const r3 = db.createRun({ threadId: t3.id, task: 'review', providerId: 'fake/x', policyLocality: 'standard' });
    db.appendEvent(t3.id, 'user', { content: 'Summarize the attached agreement and report the material terms.' }, r3.id);
    db.appendEvent(t3.id, 'tool_call', { type: 'tool_call', id: 'c1', name: 'document_read', input: {} }, r3.id);
    db.appendEvent(t3.id, 'tool_result', { type: 'tool_result', id: 'c1', name: 'document_read', output: { text: docB } }, r3.id);
    db.appendEvent(t3.id, 'assistant', { content: answer }, r3.id, 'standard');
    db.updateRun(r3.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });

    await sync();
    const byOrigin = new Map(usageCases().map(c => [c.originId, c]));
    const repeatedCase = byOrigin.get(runOriginId(r1.id))!;
    const inboxCase = byOrigin.get(runOriginId(r2.id))!;
    const unknownPathCase = byOrigin.get(runOriginId(r3.id))!;

    expect(repeatedCase.sourceMatterIds!.sort()).toEqual(['alpha', 'beta']);
    expect(inboxCase.locality).toBe('local_only');
    expect(unknownPathCase.locality).toBe('local_only');

    // Lock beta after capture: repeatedCase must also be blocked from cloud.
    workspace.writeText('matters/beta/matter.md', '---\nstays_local: true\n---\n# beta\n');
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(cloud.sent()).not.toContain('BETACANARY');
  });

  test('PRIVACY: end-to-end direct driver with repeated tool-call ids keeps all source matters', async () => {
    const e2eRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-e2e-ids-'));
    let step = 0;
    let callPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        const n = step++;
        const delta =
          n < 2
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'document_read', arguments: JSON.stringify({ path: callPaths[n] }) },
                  },
                ],
              }
            : {
                role: 'assistant',
                content:
                  'Section 4 lets Customer terminate after 90 days of notice. Section 9 limits indemnification to $250,000. ' +
                  'The indemnification limit is low for an infringement claim. Ask for a higher limit, and make the termination right mutual.',
              };
        const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm' };
        const body =
          [
            { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
            {
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: n < 2 ? 'tool_calls' : 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
          ]
            .map(c => `data: ${JSON.stringify(c)}\n\n`)
            .join('') + 'data: [DONE]\n\n';
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const driver = createDirectDriver('openai-compatible/m', {
      baseURL: `http://127.0.0.1:${server.port}/v1`,
      apiKey: 'synthetic',
    });
    const engine = new CounselEngine({ workspaceRoot: e2eRoot, drivers: [driver] });
    try {
      const a = engine.createMatter({ title: 'alpha', locality: 'standard' });
      const b = engine.createMatter({ title: 'beta', locality: 'standard' });
      callPaths = [`matters/${b.id}/originals/b.md`, `matters/${a.id}/originals/a.md`];
      engine.workspace.writeText(callPaths[1]!, 'Section 4. Termination. Customer can terminate after ninety (90) days of written notice.');
      engine.workspace.writeText(callPaths[0]!, 'Section 9. Indemnification. BETACANARY provides indemnification for infringement up to $250,000 in total.');
      const thread = engine.createThread({ title: 'T', matterId: a.id });
      for await (const _ev of engine.runTurn({
        threadId: thread.id,
        message: 'Review and compare both agreements and report the material terms.',
        task: 'review',
      })) {
        /* drain */
      }
      await syncUsageEvals({ workspace: engine.workspace, db: engine.db, kernel: null });
      const captured = loadEvalSuite(engine.workspace).suite!.cases.find(c => c.source === 'usage_run')!;
      expect(captured.sourceMatterIds!.sort()).toEqual([a.id, b.id].sort());

      engine.db.updateMatterPolicy(b.id, { locality: 'local_only' });
      const cloud = new SpyDriver('openai/gpt-5', 'cloud');
      await runEvalSuite({
        suite: loadEvalSuite(engine.workspace).suite!,
        drivers: [cloud],
        workspace: engine.workspace,
        db: engine.db,
        caseIds: [captured.id],
      });
      expect(cloud.recordedRequests).toHaveLength(0);
      expect(cloud.sent()).not.toContain('BETACANARY');
    } finally {
      engine.close();
      server.stop(true);
      rmSync(e2eRoot, { recursive: true, force: true });
    }
  });

  test('PRIVACY: relative, duplicate-slash, parent-normalized, and mixed-case matter paths are all captured', async () => {
    addMatter('alpha');
    addMatter('beta');
    workspace.writeText('matters/beta/originals/b.md', 'BETACANARY');

    const variants = [
      './matters/beta/originals/b.md',
      'matters//beta/originals/b.md',
      'practice/../matters/beta/originals/b.md',
      'Matters/Beta/originals/b.md',
    ];
    for (let i = 0; i < variants.length; i++) {
      const readPath = variants[i]!;
      const t = db.createThread({ matterId: 'alpha' });
      db.appendEvent(t.id, 'tool_call', { type: 'tool_call', id: 'x', name: 'workspace_read', input: { path: readPath } });
      db.appendEvent(t.id, 'tool_result', {
        type: 'tool_result',
        id: 'x',
        name: 'workspace_read',
        output: { path: readPath, content: 'BETACANARY' },
      });
      const a = db.createApproval({
        threadId: t.id,
        kind: 'practice_update',
        targetPath: `practice/library/v-${i}.md`,
        rationale: 'Synthetic',
        proposedContent: `Vendor liability is limited to six (6) months under BETACANARY rule ${i}.`,
        expectedVersion: null,
      });
      db.decideApproval(a.id, 'approve', workspace, { editedContent: FINAL });
      judge({ proposalId: a.id, matterId: 'alpha' });
    }

    await sync();
    const cases = usageCases();
    expect(cases).toHaveLength(variants.length);
    for (const c of cases) {
      expect(c.sourceMatterIds!.sort()).toEqual(['alpha', 'beta']);
    }
    workspace.writeText('matters/beta/matter.md', '---\nstays_local: true\n---\n# beta\n');
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(cloud.sent()).not.toContain('BETACANARY');
  });

  test('PRIVACY: an earlier turn reading another matter locks a later run in the same thread', async () => {
    addMatter('alpha');
    addMatter('beta');
    const thread = db.createThread({ matterId: 'alpha' });

    // Turn 1 reads beta.
    const r1 = db.createRun({ threadId: thread.id, task: 'review', providerId: 'fake/x', policyLocality: 'standard' });
    db.appendEvent(thread.id, 'user', { content: 'Read the beta agreement first.' }, r1.id);
    db.appendEvent(thread.id, 'tool_call', { type: 'tool_call', id: 't1', name: 'document_read', input: { path: './matters/beta/originals/b.md' } }, r1.id);
    db.appendEvent(thread.id, 'tool_result', {
      type: 'tool_result',
      id: 't1',
      name: 'document_read',
      output: { path: './matters/beta/originals/b.md', text: 'Section 9. BETACANARY cap is $250,000.' },
    }, r1.id);
    db.appendEvent(thread.id, 'assistant', { content: 'Read beta.' }, r1.id, 'standard');
    db.updateRun(r1.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });

    // Turn 2 quotes beta in the user message with no tool calls of its own.
    const r2 = db.createRun({ threadId: thread.id, task: 'review', providerId: 'fake/x', policyLocality: 'standard' });
    db.appendEvent(thread.id, 'user', {
      content: 'Analyze this clause from the earlier turn: Section 9 limits BETACANARY indemnification for infringement to $250,000 and Section 4 sets 90 days notice.',
    }, r2.id);
    db.appendEvent(thread.id, 'assistant', {
      content:
        'Section 9 limits BETACANARY indemnification to $250,000 and Section 4 requires 90 days notice. ' +
        'That infringement indemnification limit is too low for enterprise exposure; counter with a higher cap and mutual termination notice.',
    }, r2.id, 'standard');
    db.updateRun(r2.id, { status: 'completed', finishedAt: new Date((clock += 60_000)).toISOString() });

    await sync();
    const c = usageCases().find(x => x.originId === runOriginId(r2.id))!;
    expect(c.sourceMatterIds!.sort()).toEqual(['alpha', 'beta']);

    workspace.writeText('matters/beta/matter.md', '---\nstays_local: true\n---\n# beta\n');
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(cloud.sent()).not.toContain('BETACANARY');
  });

  test('PRIVACY: a renamed or deleted source practice file fails closed to local_only', async () => {
    addMatter('alpha');
    decideSlip('alpha', DRAFT, { edited: FINAL }, 'practice/library/caps.md');
    await sync();
    const [c] = usageCases();
    expect(c!.sourcePaths).toContain('practice/library/caps.md');
    expect(c!.locality).toBe('standard');

    // Rename caps.md to caps2.md and mark the new file stays_local: true.
    rmSync(join(root, 'practice/library/caps.md'));
    workspace.writeText('practice/library/caps2.md', `---\nstays_local: true\n---\n${FINAL}`);

    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    const report = await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(report.results.every(r => r.status === 'skipped_privacy' && r.locality === 'local_only')).toBe(true);
  });

  test('restoreDeleted restores deleted usage cases even with auto-capture off without capturing new work, and deleting custom cases does not pollute dismissedIds', async () => {
    addMatter('alpha');
    const first = decideSlip('alpha', DRAFT, { edited: FINAL }, 'practice/library/p1.md');
    await sync();
    const [captured] = usageCases();
    expect(captured!.originId).toBe(judgmentOriginId(first.id));

    deleteEvalCase(workspace, captured!.id);
    saveEvalSettings(workspace, { autoCapture: false });

    // New work while auto-capture is off should NOT be auto-captured on restore.
    const second = decideSlip('alpha', DRAFT, { edited: FINAL }, 'practice/library/p2.md');

    const restored = await generateEvalSuite({ workspace, db, kernel, restoreDeleted: true });
    expect(restored.restoredCount).toBe(1);
    expect(restored.dismissedIds).toBeUndefined();
    expect(restored.cases.some(c => c.originId === judgmentOriginId(first.id))).toBe(true);
    expect(restored.cases.some(c => c.originId === judgmentOriginId(second.id))).toBe(false);

    // Deleting a custom case should not add to dismissedIds because custom cases cannot be restored.
    const suite = loadEvalSuite(workspace).suite!;
    const customCase: EvalCase = {
      id: 'custom-one',
      title: 'My Custom Case',
      task: 'review',
      source: 'custom',
      sourceLabel: 'Custom',
      locality: 'standard',
      prompt: 'Check this synthetic clause.',
      checks: [{ id: 'c1', label: 'c1', kind: 'any_of_terms', terms: ['clause'], weight: 1 }],
      enabled: true,
    };
    workspace.writeText(EVAL_SUITE_PATH, JSON.stringify({ ...suite, cases: [...suite.cases, customCase] }));
    const afterDelete = deleteEvalCase(workspace, 'custom-one')!;
    expect(afterDelete.cases.some(c => c.id === 'custom-one')).toBe(false);
    expect(afterDelete.dismissedIds).toBeUndefined();
  });

  // ── Round-2 privacy matrix across all 5 capture branches ──────────────────

  const CANARY = 'MATRIXCANARY';

  for (const branch of ['slip_edit', 'slip_reject', 'slip_accept', 'run', 'redline', 'exec_pkg'] as const) {
    for (const sourceKind of ['second_matter', 'injected_practice', 'injected_dossier', 'dossier_new_matter'] as const) {
      test(`PRIVACY MATRIX [${branch}] locks cloud dispatch when ${sourceKind} becomes Local Only`, async () => {
        const e2eRoot = mkdtempSync(join(tmpdir(), `counsel-matrix-${branch}-`));
        const steps: Array<{ toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>; finalText?: string; text?: string }> = [];
        const driver = new FakeDriver(steps, { id: 'openai/gpt-5', capabilities: { locality: 'cloud', auth: 'apikey' } });
        const engine = new CounselEngine({ workspaceRoot: e2eRoot, drivers: [driver] });
        try {
          const ws = engine.workspace;
          const a = engine.createMatter({ title: 'alpha', counterparty: 'Globex', locality: 'standard' });
          const b = engine.createMatter({ title: 'beta', locality: 'standard' });

          const betaPath = `matters/${b.id}/originals/beta.md`;
          const practicePath = 'practice/practice.md';
          const dossierPath = 'counterparties/globex.md';
          const origDocx = `matters/${a.id}/originals/msa.docx`;

          ws.writeText(betaPath, `Section 9. Liability is capped at nine (9) months of Fees under ${CANARY} supercap ($250,000).`);
          ws.writeText(practicePath, `# Your Practice\n\nAccepts nine (9) months of Fees with the ${CANARY} supercap ($250,000).\n`);
          ws.writeText(dossierPath, `# Globex\n\nPrefers nine (9) months of Fees with the ${CANARY} supercap ($250,000).\n`);
          ws.writeBytesExclusive(
            origDocx,
            buildDocx({ blocks: [{ runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] }] }),
          );

          const extraRead =
            sourceKind === 'second_matter'
              ? [{ id: 'read-beta', name: 'document_read', input: { path: betaPath } }]
              : [];

          let createdRedlinePath = '';
          const slipTarget = sourceKind === 'injected_practice' ? 'counterparties/initech.md' : 'practice/library/caps.md';
          const slipDraft = `# Caps\n\n- Vendor liability is capped at nine (9) months of Fees with the ${CANARY} supercap and Delaware venue.\n`;
          const slipEdit = '# Caps\n\n- Vendor liability is capped at twelve (12) months of Fees with a confidentiality carveout.\n';

          if (branch === 'slip_edit' || branch === 'slip_reject' || branch === 'slip_accept') {
            steps.push({
              toolCalls: [
                ...extraRead,
                { id: 'c1', name: 'propose_update', input: { path: slipTarget, content: slipDraft, rationale: 'Synthetic', expectedVersion: null } },
              ],
              finalText: 'Proposed update.',
            });
          } else if (branch === 'redline') {
            steps.push({
              toolCalls: [
                ...extraRead,
                {
                  id: 'c1',
                  name: 'docx_apply_redlines',
                  input: {
                    original: origDocx,
                    items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} supercap` }],
                    track: true,
                    author: 'Counsel OS',
                  },
                },
              ],
              finalText: 'Redline saved.',
            });
          } else if (branch === 'exec_pkg') {
            steps.push({
              toolCalls: [
                ...extraRead,
                {
                  id: 'c1',
                  name: 'docx_create_execution_package',
                  input: {
                    original: origDocx,
                    items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} supercap` }],
                    author: 'Counsel OS',
                  },
                },
              ],
              finalText: 'Execution package saved.',
            });
          } else {
            steps.push({
              toolCalls: extraRead,
              finalText:
                `Section 9 limits ${CANARY} liability to 9 months of Fees and $250,000 in total. ` +
                'Section 2 governs the liability cap in the MSA. Counter with a twelve-month liability cap and a mutual confidentiality carve-out before signature.',
            });
          }

          const thread = engine.createThread({ title: 'Matrix Thread', matterId: a.id });
          const message =
            branch === 'run'
              ? `Review Section 9 and Section 2 for the ${CANARY} 9 months / $250,000 cap and summarize the material risks.`
              : 'Apply the applicable liability cap standard.';
          for await (const ev of engine.runTurn({ threadId: thread.id, message, task: branch === 'run' ? 'review' : 'redline' })) {
            if (ev.type === 'tool_result') {
              expect(ev.isError ?? false).toBe(false);
              const out = ev.output as { output?: string; redlinePath?: string } | undefined;
              if (out?.output) createdRedlinePath = out.output;
              if (out?.redlinePath) createdRedlinePath = out.redlinePath;
            }
          }

          const localKernel = new FakeKernel();
          if (branch === 'slip_edit' || branch === 'slip_reject' || branch === 'slip_accept') {
            const ap = engine.db.listApprovals()[0]!;
            engine.db.decideApproval(
              ap.id,
              branch === 'slip_reject' ? 'reject' : 'approve',
              ws,
              branch === 'slip_edit' ? { editedContent: slipEdit } : undefined,
            );
            localKernel.judgments.push({
              id: `jdg:matrix:${branch}`,
              proposalId: ap.id,
              matterId: a.id,
              taskClass: 'review_slip',
              outcome: branch === 'slip_edit' ? 'edited' : branch === 'slip_reject' ? 'rejected' : 'accepted_as_is',
              createdAt: new Date().toISOString(),
            });
          } else if (branch === 'redline' || branch === 'exec_pkg') {
            expect(createdRedlinePath).toBeTruthy();
            expect(getRedlineSnapshot(ws, createdRedlinePath)?.entry.threadId).toBe(thread.id);
            const pkg = openDocx(ws.readBytes(createdRedlinePath));
            applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
            const editedBytes = pkg.save();
            await Bun.write(ws.resolveSafe(createdRedlinePath).abs, editedBytes);
            localKernel.judgments.push({
              id: `jdg:redline:matrix:${sha256Bytes(editedBytes).slice(0, 16)}`,
              proposalId: 'redline:matrix',
              matterId: a.id,
              taskClass: 'redline',
              outcome: 'edited',
              artifactPath: createdRedlinePath,
              createdAt: new Date().toISOString(),
            });
          }

          await syncUsageEvals({ workspace: ws, db: engine.db, kernel: localKernel });
          const captured = loadEvalSuite(ws).suite!.cases.find(c =>
            branch === 'run' || branch === 'slip_accept' ? c.source === 'usage_run' : c.source === 'disengagement',
          );
          expect(captured).toBeDefined();

          // Before tightening: cloud benchmark can dispatch.
          const beforeCloud = new SpyDriver('openai/gpt-5', 'cloud');
          await runEvalSuite({
            suite: loadEvalSuite(ws).suite!,
            drivers: [beforeCloud],
            workspace: ws,
            db: engine.db,
            caseIds: [captured!.id],
          });
          expect(beforeCloud.recordedRequests).toHaveLength(1);

          // Tighten the tested source.
          if (sourceKind === 'second_matter') {
            engine.db.updateMatterPolicy(b.id, { locality: 'local_only' });
          } else if (sourceKind === 'injected_practice') {
            ws.writeText(practicePath, `---\nstays_local: true\n---\n# Your Practice\n${CANARY}\n`);
          } else if (sourceKind === 'injected_dossier') {
            ws.writeText(dossierPath, `---\nstays_local: true\n---\n# Globex\n${CANARY}\n`);
          } else {
            engine.createMatter({ title: 'gamma', counterparty: 'Globex', locality: 'local_only' });
          }

          const afterCloud = new SpyDriver('openai/gpt-5', 'cloud');
          const afterReport = await runEvalSuite({
            suite: loadEvalSuite(ws).suite!,
            drivers: [afterCloud],
            workspace: ws,
            db: engine.db,
            caseIds: [captured!.id],
          });
          expect(afterCloud.recordedRequests).toHaveLength(0);
          expect(afterCloud.sent()).not.toContain(CANARY);
          expect(afterReport.results[0]?.status).toBe('skipped_privacy');
        } finally {
          engine.close();
          rmSync(e2eRoot, { recursive: true, force: true });
        }
      });
    }
  }

  test('PRIVACY: legacy/UI redline snapshots without threadId fail closed to local_only, and acknowledgeWordEditSnapshot preserves threadId', async () => {
    addMatter('alpha');
    const origPath = 'matters/alpha/originals/msa.docx';
    const redlinePath = 'matters/alpha/msa-redline-legacy.docx';
    const origBytes = buildDocx({ blocks: [{ runs: ['2. Cap. Three (3) months of Fees.'] }] });
    workspace.writeBytesExclusive(origPath, origBytes);
    const pkg = openDocx(origBytes);
    applyRedlines(pkg, [{ current: 'Three (3) months', proposed: 'Six (6) months' }], { track: true, defaultAuthor: 'Counsel OS' });
    const aiBytes = pkg.save();
    workspace.writeBytesExclusive(redlinePath, aiBytes);
    // Legacy or direct UI/RPC snapshot with NO threadId.
    recordGeneratedRedlineSnapshot(workspace, redlinePath, aiBytes, { matterId: 'alpha', basePath: origPath });

    const editedPkg = openDocx(aiBytes);
    applyRedlines(editedPkg, [{ current: 'Six (6) months', proposed: 'Twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
    const editedBytes = editedPkg.save();
    await Bun.write(workspace.resolveSafe(redlinePath).abs, editedBytes);
    judge({
      id: `jdg:redline:legacy:${sha256Bytes(editedBytes).slice(0, 16)}`,
      proposalId: 'redline:legacy',
      matterId: 'alpha',
      taskClass: 'redline',
      outcome: 'edited',
      artifactPath: redlinePath,
    });

    await sync();
    const [legacyCase] = usageCases();
    expect(legacyCase!.locality).toBe('local_only');
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);

    // Acknowledging a thread-linked snapshot preserves its threadId.
    const thread = db.createThread({ matterId: 'alpha' });
    const trackedPath = 'matters/alpha/msa-redline-tracked.docx';
    workspace.writeBytesExclusive(trackedPath, aiBytes);
    recordGeneratedRedlineSnapshot(workspace, trackedPath, aiBytes, {
      matterId: 'alpha',
      basePath: origPath,
      threadId: thread.id,
    });
    acknowledgeWordEditSnapshot(workspace, trackedPath);
    expect(getRedlineSnapshot(workspace, trackedPath)?.entry.threadId).toBe(thread.id);
  });

  test('PRIVACY: legacy threads without prompt_context events fall back to tracking practice.md and matter counterparty dossier', async () => {
    db.createMatter({ id: 'alpha', title: 'Alpha', counterparty: 'Globex', locality: 'standard' });
    workspace.writeText('matters/alpha/matter.md', '---\nlocality: standard\ncounterparty: Globex\n---\n# Alpha\n');
    workspace.writeText('practice/practice.md', '# Your Practice\n- Legacy standard.\n');
    workspace.writeText('counterparties/globex.md', '# Globex\n- Prefers 9-month cap.\n');

    // Legacy thread created directly in SQLite (no prompt_context event).
    completeRun('alpha', 'legacy-run');
    await sync();
    const [c] = usageCases();
    expect(c!.sourcePaths).toContain('practice/practice.md');
    expect(c!.sourcePaths).toContain('counterparties/globex.md');

    workspace.writeText('counterparties/globex.md', '---\nstays_local: true\n---\n# Globex\n- Prefers 9-month cap.\n');
    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
  });

  test('PRIVACY: process gate corrections track run.json sourcePaths, second matter digests, and effectiveLocality floor', async () => {
    addMatter('alpha');
    addMatter('beta');
    workspace.writeText('practice/practice.md', '# Your Practice\n- Standard cap 12 months.\n');

    // Case 1: Process run with practice.md in sourcePaths and beta in sourceFileDigests.
    workspace.writeText('matters/alpha/processes/run-std/memo.md', DRAFT);
    workspace.writeText('matters/alpha/processes/run-std/memo-edited.md', FINAL);
    workspace.writeText(
      'matters/alpha/processes/run-std/run.json',
      JSON.stringify({
        version: 1,
        run: {
          runId: 'run-std',
          effectiveLocality: 'standard',
          sourcePaths: ['practice/practice.md'],
          sourceFileDigests: {
            'matters/alpha/originals/a.md': 'a'.repeat(64),
            'matters/beta/originals/b.md': 'b'.repeat(64),
          },
        },
        events: [],
      }),
    );
    const j1 = judge({
      proposalId: 'run-std:act:1',
      runId: 'run-std',
      matterId: 'alpha',
      taskClass: 'process.deal.commercial',
      artifactPath: 'matters/alpha/processes/run-std/memo-edited.md',
    });
    kernel.acts.push({
      artifactPaths: ['matters/alpha/processes/run-std/memo.md', 'matters/alpha/processes/run-std/memo-edited.md'],
      disengagementRef: j1.id,
    });

    // Case 2: Process run whose effectiveLocality was tightened to local_only during execution.
    workspace.writeText('matters/alpha/processes/run-locked/memo.md', DRAFT);
    workspace.writeText(
      'matters/alpha/processes/run-locked/run.json',
      JSON.stringify({
        version: 1,
        run: {
          runId: 'run-locked',
          effectiveLocality: 'local_only',
          sourcePaths: ['practice/practice.md'],
          sourceFileDigests: { 'matters/alpha/originals/a.md': 'a'.repeat(64) },
        },
        events: [],
      }),
    );
    judge({
      proposalId: 'run-locked:act:1',
      runId: 'run-locked',
      matterId: 'alpha',
      taskClass: 'process.deal.commercial',
      outcome: 'rejected',
      artifactPath: 'matters/alpha/processes/run-locked/memo.md',
    });

    await sync();
    const cases = usageCases();
    const c1 = cases.find(c => c.originId === judgmentOriginId(j1.id))!;
    const c2 = cases.find(c => c.originId !== judgmentOriginId(j1.id))!;
    expect(c1.sourceMatterIds!.sort()).toEqual(['alpha', 'beta']);
    expect(c1.sourcePaths).toContain('practice/practice.md');
    expect(c1.locality).toBe('standard');
    expect(c2.locality).toBe('local_only');

    // Locking beta blocks c1; loosening beta and locking practice.md ALSO blocks c1.
    db.updateMatterPolicy('beta', { locality: 'local_only' });
    const cloud1 = new SpyDriver('openai/gpt-5', 'cloud');
    await runEvalSuite({ suite: loadEvalSuite(workspace).suite!, drivers: [cloud1], workspace, db, caseIds: [c1.id, c2.id] });
    expect(cloud1.recordedRequests).toHaveLength(0);

    db.updateMatterPolicy('beta', { locality: 'standard' });
    workspace.writeText('practice/practice.md', '---\nstays_local: true\n---\n# Your Practice\n');
    const cloud2 = new SpyDriver('openai/gpt-5', 'cloud');
    await runEvalSuite({ suite: loadEvalSuite(workspace).suite!, drivers: [cloud2], workspace, db, caseIds: [c1.id, c2.id] });
    expect(cloud2.recordedRequests).toHaveLength(0);
  });

  test('PRIVACY: corrupt approval source_context_json fails closed and older SQLite approvals migrate cleanly', async () => {
    const { Database } = await import('bun:sqlite');
    const legacyDir = mkdtempSync(join(tmpdir(), 'counsel-legacy-db-'));
    try {
      const dbPath = join(legacyDir, 'state.db');
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE matters (id TEXT PRIMARY KEY, title TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'working', locality TEXT NOT NULL DEFAULT 'standard', interaction_mode TEXT NOT NULL DEFAULT 'working', counterparty TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE threads (id TEXT PRIMARY KEY, matter_id TEXT, title TEXT NOT NULL DEFAULT 'New', task TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE runs (id TEXT PRIMARY KEY, parent_run_id TEXT, thread_id TEXT NOT NULL, status TEXT NOT NULL, provider_id TEXT, task TEXT NOT NULL, route_reason TEXT, policy_locality TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL, error TEXT, started_at TEXT NOT NULL, finished_at TEXT);
        CREATE TABLE thread_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, run_id TEXT, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, target_path TEXT, rationale TEXT NOT NULL, proposed_content TEXT, expected_version TEXT, created_at TEXT NOT NULL, decided_at TEXT);
        INSERT INTO matters VALUES ('alpha', 'Alpha', 'working', 'standard', 'working', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO threads VALUES ('t-old', 'alpha', 'Old', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO approvals VALUES ('a-old', 't-old', NULL, 'practice_update', 'approved', 'practice/practice.md', 'Old slip', '- Cap is 12 months', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z');
      `);
      raw.close();

      const migrated = new StateDb(dbPath);
      const ev = migrated.getApprovalEvidence('a-old');
      expect(ev?.approval.id).toBe('a-old');
      expect(ev?.sourceContext).toBeNull();

      // Corrupt source_context_json must fail closed to local_only on read.
      const corruptWriter = new Database(dbPath);
      corruptWriter.query(`UPDATE approvals SET source_context_json = ? WHERE id = ?`).run('{not-valid-json', 'a-old');
      corruptWriter.close();
      expect(migrated.getApprovalEvidence('a-old')?.sourceContext).toEqual({ floor: 'local_only' });
      migrated.close();
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  test('PRIVACY (P1-J): zero-event threads fail closed to local_only for Review Slips and legacy MCP redline snapshots', async () => {
    addMatter('alpha');
    const emptyThread = db.createThread({ matterId: 'alpha' });

    // 1. Review Slip attached to a thread with zero events fails closed to local_only.
    const approval = db.createApproval({
      threadId: emptyThread.id,
      kind: 'practice_update',
      targetPath: 'practice/library/caps.md',
      rationale: 'Unlogged session slip',
      proposedContent: DRAFT,
      expectedVersion: null,
    });
    db.decideApproval(approval.id, 'approve', workspace, { editedContent: FINAL });
    const slipJudgment = judge({ proposalId: approval.id, matterId: 'alpha', taskClass: 'review_slip' });

    // 2. Redline snapshot pointing to a thread with zero events (e.g. pre-fix MCP snapshot) fails closed.
    const origPath = 'matters/alpha/originals/msa.docx';
    const redlinePath = 'matters/alpha/msa-redline-empty-thread.docx';
    const origBytes = buildDocx({
      blocks: [{ runs: ['2. Liability Cap. Aggregate liability is capped at three (3) months of Fees under this Agreement.'] }],
    });
    workspace.writeBytesExclusive(origPath, origBytes);
    const pkg = openDocx(origBytes);
    applyRedlines(pkg, [{ current: 'three (3) months', proposed: 'nine (9) months' }], { track: true, defaultAuthor: 'Counsel OS' });
    const aiBytes = pkg.save();
    workspace.writeBytesExclusive(redlinePath, aiBytes);
    recordGeneratedRedlineSnapshot(workspace, redlinePath, aiBytes, {
      matterId: 'alpha',
      basePath: origPath,
      threadId: emptyThread.id,
    });
    const editedPkg = openDocx(aiBytes);
    applyRedlines(editedPkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
    const editedBytes = editedPkg.save();
    await Bun.write(workspace.resolveSafe(redlinePath).abs, editedBytes);
    const redlineJudgment = judge({
      id: `jdg:redline:empty:${sha256Bytes(editedBytes).slice(0, 16)}`,
      proposalId: 'redline:empty',
      matterId: 'alpha',
      taskClass: 'redline',
      outcome: 'edited',
      artifactPath: redlinePath,
    });

    const delta = analyzeSentDocDelta({ workspace, db, lawyerFinalPath: redlinePath });
    expect(delta.benchmarkLocality).toBe('local_only');
    expect(delta.goldenEvalCase?.locality).toBe('local_only');

    await sync({ judgmentIds: [slipJudgment.id, redlineJudgment.id] });
    const cases = usageCases();
    expect(cases).toHaveLength(2);
    expect(cases.every(c => c.locality === 'local_only')).toBe(true);

    const cloud = new SpyDriver('openai/gpt-5', 'cloud');
    await bench([cloud]);
    expect(cloud.recordedRequests).toHaveLength(0);
  });

  test('PRIVACY (P1-K): two-thread chained redline merges ancestor thread sources for both disengagement and golden custom cases', async () => {
    const CANARY = 'SYNTHETIC-CHAIN-BETA-SUPERCAP';
    const e2eRoot = mkdtempSync(join(tmpdir(), 'counsel-chain-e2e-'));
    const steps: Array<{ toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>; finalText?: string }> = [];
    const driver = new FakeDriver(steps, { id: 'openai/gpt-5', capabilities: { locality: 'cloud', auth: 'apikey' } });
    const engine = new CounselEngine({ workspaceRoot: e2eRoot, drivers: [driver] });
    try {
      const ws = engine.workspace;
      const alpha = engine.createMatter({ title: 'Alpha Chain', locality: 'standard' });
      const beta = engine.createMatter({ title: 'Beta Chain', locality: 'standard' });
      const orig = `matters/${alpha.id}/originals/msa.docx`;
      const betaDoc = `matters/${beta.id}/originals/b.md`;
      ws.writeBytesExclusive(
        orig,
        buildDocx({
          blocks: [
            { runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] },
            { runs: ['3. Payment. Invoices are due in thirty (30) days.'] },
          ],
        }),
      );
      ws.writeText(betaDoc, `Liability is capped at nine (9) months of Fees with the ${CANARY} supercap.`);

      // Thread 1 in alpha reads beta and produces redline 1 containing beta's text.
      steps.push({
        toolCalls: [
          { id: 'c1', name: 'document_read', input: { path: betaDoc } },
          {
            id: 'c2',
            name: 'docx_apply_redlines',
            input: {
              original: orig,
              items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} supercap` }],
              track: true,
              author: 'Counsel OS',
            },
          },
        ],
        finalText: 'Created first redline.',
      });
      const t1 = engine.createThread({ title: 'Round 1', matterId: alpha.id });
      let out1 = '';
      for await (const ev of engine.runTurn({ threadId: t1.id, message: 'Apply beta liability cap to alpha MSA.', task: 'redline' })) {
        if (ev.type === 'tool_result') {
          expect(ev.isError ?? false).toBe(false);
          const out = (ev.output as { output?: string } | undefined)?.output;
          if (out) out1 = out;
        }
      }
      expect(out1).toBeTruthy();

      // Thread 2 in alpha produces redline 2 on top of redline 1, changing only the payment clause.
      steps.push({
        toolCalls: [
          {
            id: 'd1',
            name: 'docx_apply_redlines',
            input: {
              original: out1,
              items: [{ current: 'thirty (30) days', proposed: 'forty-five (45) days' }],
              track: true,
              author: 'Counsel OS',
            },
          },
        ],
        finalText: 'Created second redline.',
      });
      const t2 = engine.createThread({ title: 'Round 2', matterId: alpha.id });
      let out2 = '';
      for await (const ev of engine.runTurn({ threadId: t2.id, message: 'Extend payment term to 45 days on redline 1.', task: 'redline' })) {
        if (ev.type === 'tool_result') {
          expect(ev.isError ?? false).toBe(false);
          const out = (ev.output as { output?: string } | undefined)?.output;
          if (out) out2 = out;
        }
      }
      expect(out2).toBeTruthy();

      // Lawyer edits beta's clause in redline 2.
      const pkg = openDocx(ws.readBytes(out2));
      applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
      const finalBytes = pkg.save();
      await Bun.write(ws.resolveSafe(out2).abs, finalBytes);

      // Verify golden custom case from analyzeSentDocDelta carries BOTH alpha and beta.
      const delta = analyzeSentDocDelta({ workspace: ws, db: engine.db, lawyerFinalPath: out2 });
      expect(delta.snapshotThreadIds).toEqual([t2.id, t1.id]);
      expect(delta.sourceMatterIds.sort()).toEqual([alpha.id, beta.id].sort());
      expect(delta.goldenEvalCase).not.toBeNull();
      expect(delta.goldenEvalCase!.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());
      await addCustomEvalCase({ workspace: ws, db: engine.db, evalCase: delta.goldenEvalCase! });

      // Verify disengagement case from syncUsageEvals also carries BOTH alpha and beta.
      const j: UsageJudgment = {
        id: `jdg:redline:chain:${sha256Bytes(finalBytes).slice(0, 16)}`,
        proposalId: 'redline:chain',
        matterId: alpha.id,
        taskClass: 'redline',
        outcome: 'edited',
        artifactPath: out2,
        createdAt: new Date().toISOString(),
      };
      const fakeK: UsageKernelSource = { listJudgments: () => [j], getJudgment: () => j, listActs: () => [] };
      await syncUsageEvals({ workspace: ws, db: engine.db, kernel: fakeK });

      const suite = loadEvalSuite(ws).suite!;
      const disCase = suite.cases.find(c => c.source === 'disengagement')!;
      const goldenCase = suite.cases.find(c => c.id === delta.goldenEvalCase!.id)!;
      expect(disCase.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());
      expect(goldenCase.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());

      // Lock beta -> NEITHER the disengagement case NOR the golden custom case may leak to cloud.
      engine.db.updateMatterPolicy(beta.id, { locality: 'local_only' });
      const cloud = new SpyDriver('openai/gpt-5', 'cloud');
      const report = await runEvalSuite({
        suite: loadEvalSuite(ws).suite!,
        drivers: [cloud],
        workspace: ws,
        db: engine.db,
        caseIds: [disCase.id, goldenCase.id],
      });
      expect(cloud.recordedRequests).toHaveLength(0);
      expect(cloud.sent()).not.toContain(CANARY);
      expect(report.results.map(r => r.status)).toEqual(['skipped_privacy', 'skipped_privacy']);
    } finally {
      engine.close();
      rmSync(e2eRoot, { recursive: true, force: true });
    }
  });

  test('PRIVACY (P1-K): chained redline with untracked ancestor or cyclic snapshot manifest fails closed to local_only', async () => {
    addMatter('alpha');
    const orig = 'matters/alpha/originals/msa.docx';
    const r1 = 'matters/alpha/msa-redline-1.docx';
    const r2 = 'matters/alpha/msa-redline-2.docx';
    const origBytes = buildDocx({
      blocks: [
        { runs: ['2. Liability Cap. Aggregate liability is capped at three (3) months of Fees under this Agreement.'] },
        { runs: ['3. Payment. Invoices are due in thirty (30) days after receipt.'] },
      ],
    });
    workspace.writeBytesExclusive(orig, origBytes);

    const p1 = openDocx(origBytes);
    applyRedlines(p1, [{ current: 'three (3) months', proposed: 'nine (9) months' }], { track: true, defaultAuthor: 'Counsel OS' });
    const r1Bytes = p1.save();
    workspace.writeBytesExclusive(r1, r1Bytes);
    // Ancestor r1 has NO threadId (e.g. MCP or direct RPC redline).
    recordGeneratedRedlineSnapshot(workspace, r1, r1Bytes, { matterId: 'alpha', basePath: orig });

    const p2 = openDocx(r1Bytes);
    applyRedlines(p2, [{ current: 'thirty (30) days', proposed: 'forty-five (45) days' }], { track: true, defaultAuthor: 'Counsel OS' });
    const r2Bytes = p2.save();
    workspace.writeBytesExclusive(r2, r2Bytes);
    const t2 = db.createThread({ matterId: 'alpha' });
    db.appendEvent(t2.id, 'user', { content: 'Revise payment term on r1.' });
    recordGeneratedRedlineSnapshot(workspace, r2, r2Bytes, { matterId: 'alpha', basePath: r1, threadId: t2.id });

    const finalPkg = openDocx(r2Bytes);
    applyRedlines(finalPkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
    const finalBytes = finalPkg.save();
    await Bun.write(workspace.resolveSafe(r2).abs, finalBytes);

    // 1. Ancestor missing threadId -> both golden custom case and disengagement case fail closed to local_only.
    const delta = analyzeSentDocDelta({ workspace, db, lawyerFinalPath: r2 });
    expect(delta.benchmarkLocality).toBe('local_only');
    expect(delta.goldenEvalCase?.locality).toBe('local_only');
    const j = judge({
      id: `jdg:redline:untracked-anc:${sha256Bytes(finalBytes).slice(0, 16)}`,
      proposalId: 'redline:untracked-anc',
      matterId: 'alpha',
      taskClass: 'redline',
      outcome: 'edited',
      artifactPath: r2,
    });
    await sync({ judgmentIds: [j.id] });
    expect(usageCases()[0]!.locality).toBe('local_only');

    // 2. Cyclic snapshot manifest (r1.basePath = r2, r2.basePath = r1) -> terminates cleanly and fails closed.
    const t1 = db.createThread({ matterId: 'alpha' });
    db.appendEvent(t1.id, 'user', { content: 'Cycle thread 1.' });
    recordGeneratedRedlineSnapshot(workspace, r1, r1Bytes, { matterId: 'alpha', basePath: r2, threadId: t1.id });
    const cyclicDelta = analyzeSentDocDelta({ workspace, db, lawyerFinalPath: r2 });
    expect(cyclicDelta.benchmarkLocality).toBe('local_only');
    expect(cyclicDelta.goldenEvalCase?.locality).toBe('local_only');
  });

  test('P1-L unit: resolveCaseSources walks childThreadIds (nested, cyclic, missing/empty, legacy) and syncUsageEvals merges newly discovered sources', async () => {
    addMatter('alpha');
    addMatter('beta');
    addMatter('gamma');
    workspace.writeText('practice/library/special.md', '# Special Rule\n- Cap at 12 months.\n');
    workspace.writeText('matters/beta/originals/b.md', 'Beta cap is 9 months.');
    workspace.writeText('matters/gamma/originals/g.md', 'Gamma indemnity is $500,000.');

    // 1. Nested batch childThreadIds propagate grandchild matter + practice path cleanly.
    const grandChild = db.createThread({ matterId: 'alpha' });
    const gcRun = db.createRun({ threadId: grandChild.id, providerId: 'fake/cloud', task: 'review', routeReason: 'test', policyLocality: 'standard' });
    db.appendEvent(grandChild.id, 'prompt_context', { paths: [] }, gcRun.id);
    db.appendEvent(grandChild.id, 'tool_call', { type: 'tool_call', id: 'g1', name: 'document_read', input: { path: 'matters/gamma/originals/g.md' } }, gcRun.id);
    db.appendEvent(grandChild.id, 'tool_result', { type: 'tool_result', id: 'g1', name: 'document_read', output: { path: 'matters/gamma/originals/g.md', text: 'Gamma' } }, gcRun.id);
    db.appendEvent(grandChild.id, 'assistant', { content: 'Gamma summary' }, gcRun.id, 'standard');

    const child = db.createThread({ matterId: 'alpha' });
    const cRun = db.createRun({ threadId: child.id, providerId: 'fake/cloud', task: 'review', routeReason: 'test', policyLocality: 'standard' });
    db.appendEvent(child.id, 'prompt_context', { paths: ['practice/library/special.md'] }, cRun.id);
    db.appendEvent(child.id, 'tool_call', { type: 'tool_call', id: 'b1', name: 'document_read', input: { path: 'matters/beta/originals/b.md' } }, cRun.id);
    db.appendEvent(child.id, 'tool_result', { type: 'tool_result', id: 'b1', name: 'document_read', output: { path: 'matters/beta/originals/b.md', text: 'Beta' } }, cRun.id);
    db.appendEvent(child.id, 'assistant', { content: 'Nested batch', batchId: 'b-nested', childThreadIds: [grandChild.id] }, undefined, 'standard');

    const parent = db.createThread({ matterId: 'alpha' });
    const pRun = db.createRun({ threadId: parent.id, providerId: 'fake/cloud', task: 'review', routeReason: 'test', policyLocality: 'standard' });
    db.appendEvent(parent.id, 'prompt_context', { paths: [] }, pRun.id);
    db.appendEvent(parent.id, 'assistant', { content: 'Parent batch', batchId: 'b-parent', childThreadIds: [child.id] }, undefined, 'standard');

    const nested = resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: parent.id, requireThread: true });
    expect(nested.floor).toBe('standard');
    expect(nested.matterIds.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(nested.paths).toContain('practice/library/special.md');

    // 2. Cyclic childThreadIds terminate cleanly without hanging.
    const cycA = db.createThread({ matterId: 'alpha' });
    const cycB = db.createThread({ matterId: 'beta' });
    db.appendEvent(cycA.id, 'assistant', { content: 'A', batchId: 'ba', childThreadIds: [cycB.id] }, undefined, 'standard');
    db.appendEvent(cycB.id, 'assistant', { content: 'B', batchId: 'bb', childThreadIds: [cycA.id] }, undefined, 'standard');
    const cyclic = resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: cycA.id, requireThread: true });
    expect(cyclic.matterIds.sort()).toEqual(['alpha', 'beta']);

    // 3. Missing child thread, empty child thread, empty childThreadIds, or legacy batch summary -> all fail closed.
    const missingChildParent = db.createThread({ matterId: 'alpha' });
    db.appendEvent(missingChildParent.id, 'assistant', { content: 'Missing child', batchId: 'b1', childThreadIds: ['nonexistent-thread'] }, undefined, 'standard');
    expect(resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: missingChildParent.id, requireThread: true }).floor).toBe('local_only');

    const emptyChild = db.createThread({ matterId: 'alpha' });
    const emptyChildParent = db.createThread({ matterId: 'alpha' });
    db.appendEvent(emptyChildParent.id, 'assistant', { content: 'Empty child', batchId: 'b2', childThreadIds: [emptyChild.id] }, undefined, 'standard');
    expect(resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: emptyChildParent.id, requireThread: true }).floor).toBe('local_only');

    const emptyListParent = db.createThread({ matterId: 'alpha' });
    db.appendEvent(emptyListParent.id, 'assistant', { content: 'Cancelled batch', batchId: 'b3', childThreadIds: [] }, undefined, 'standard');
    expect(resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: emptyListParent.id, requireThread: true }).floor).toBe('local_only');

    const legacyParent = db.createThread({ matterId: 'alpha' });
    db.appendEvent(legacyParent.id, 'assistant', { content: 'Legacy batch', batchId: 'b4' }, undefined, 'standard');
    expect(resolveCaseSources({ db, workspace, wsLocality: 'standard', threadId: legacyParent.id, requireThread: true }).floor).toBe('local_only');

    // 4. Refresh (syncUsageEvals) unions newly discovered sourceMatterIds onto an existing saved case while keeping edits.
    const slip = db.createApproval({
      threadId: parent.id,
      kind: 'practice_update',
      targetPath: 'practice/library/cap-merge.md',
      rationale: 'From nested batch',
      proposedContent: '- Liability is limited to 6 months of fees under Delaware law.\n',
      expectedVersion: null,
    });
    db.decideApproval(slip.id, 'approve', workspace, {
      editedContent: '- Liability is limited to 12 months of fees under California law.\n',
    });
    const j = judge({ proposalId: slip.id, matterId: 'alpha', taskClass: 'draft', outcome: 'edited' });
    await sync({ judgmentIds: [j.id] });
    const saved = usageCases()[0]!;
    expect(saved.sourceMatterIds?.sort()).toEqual(['alpha', 'beta', 'gamma']);

    // Simulate pre-fix suite.json missing beta/gamma + custom user title + disabled flag.
    const suite = loadEvalSuite(workspace).suite!;
    workspace.writeText(
      'evals/suite.json',
      JSON.stringify(
        {
          ...suite,
          cases: suite.cases.map(c =>
            c.id === saved.id
              ? { ...c, title: 'My custom title', enabled: false, sourceMatterIds: ['alpha'], sourcePaths: [] }
              : c,
          ),
        },
        null,
        2,
      ),
    );
    await sync();
    const refreshed = usageCases().find(c => c.id === saved.id)!;
    expect(refreshed.title).toBe('My custom title');
    expect(refreshed.enabled).toBe(false);
    expect(refreshed.sourceMatterIds?.sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(refreshed.sourcePaths).toContain('practice/library/special.md');
  });
});
