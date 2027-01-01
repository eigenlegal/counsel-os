import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalCase, EvalRunReport, EvalSettings, EvalSuite } from '@counsel-os/contracts';
import { applyRedlines, createSampleMutualNdaDocx, openDocx } from '@counsel-os/documents';
import { memoryStore, saveVaultManifest } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

const ANSWER =
  'Section 9 limits indemnification to $250,000 in total. Section 4 lets Customer terminate after 90 days of notice. ' +
  'The indemnification limit is low for an infringement claim, so ask for a higher limit before signature.';
const REQUEST =
  'Review this synthetic text. Section 4: Customer can terminate after 90 days of notice. Section 9: Supplier gives ' +
  'indemnification for infringement up to $250,000 in total.';

describe('Daemon usage evals: auto-capture, multi-model targets, and privacy', () => {
  let root: string;
  let home: string;
  let daemon: RunningDaemon;
  let cloud: FakeDriver;
  const secrets = memoryStore();

  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const res = await fetch(`${daemon.url}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
    });
    return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
  };
  const usage = async (): Promise<EvalCase[]> =>
    (await rpc<{ suite: EvalSuite }>('evals.suite')).result!.suite.cases.filter(c => c.originId);
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const value = await read();
      if (value) return value;
      await Bun.sleep(20);
    }
    throw new Error('timed out');
  };
  const benchmark = async (params: Record<string, unknown>): Promise<EvalRunReport> => {
    const started = await rpc<{ runId: string }>('evals.run', params);
    if (!started.ok) throw new Error(started.message);
    return waitFor(async () => {
      const last = (await rpc<{ report: EvalRunReport | null }>('evals.lastRun')).result!;
      return last.report?.runId === started.result!.runId && last.report;
    });
  };
  const decideEditedSlip = async (matterId: string, n: number) => {
    const { engine } = daemon;
    const targetPath = `practice/library/cap-${n}.md`;
    const approval = engine.db.createApproval({
      threadId: engine.createThread({ matterId }).id,
      kind: 'practice_update',
      targetPath,
      rationale: 'Synthetic slip',
      proposedContent: '- Liability is limited to 6 months of fees under Delaware law.\n',
      expectedVersion: null,
    });
    const res = await rpc<{ judgment: { id: string } }>('approvals.decide', {
      id: approval.id,
      decision: 'approve',
      editedContent: '- Liability is limited to 12 months of fees under California law.\n',
    });
    expect(res.ok).toBe(true);
    return res.result!.judgment.id;
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-usage-'));
    home = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-usage-home-'));
    saveVaultManifest(root, {
      version: 1,
      id: 'synth-co',
      name: 'Synthetic Co',
      kind: 'company',
      defaultLocality: 'standard',
      autonomyCeiling: 'L2',
      credentialScope: 'isolated',
      connectors: {},
      mcpServers: [],
    });
    cloud = new FakeDriver([{ text: ANSWER }], {
      id: 'fake/cloud',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    daemon = await startDaemon({ workspaceRoot: root, drivers: [cloud], secrets, env: { COUNSEL_OS_HOME: home } });
  });
  afterEach(async () => {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  test('a decision at a gate and a finished run enter the suite without a request; the toggle stops that', async () => {
    const matter = daemon.engine.createMatter({ title: 'Alpha', locality: 'standard' });
    const judgmentId = await decideEditedSlip(matter.id, 1);
    const [captured] = await usage();
    expect(captured).toMatchObject({
      source: 'disengagement',
      originId: `judgment:${judgmentId}`,
      sourceMatterIds: [matter.id],
    });
    expect(captured!.checks.find(c => c.kind === 'forbidden_terms')!.terms).toContain('6 months');

    const thread = daemon.engine.createThread({ matterId: matter.id });
    await rpc('runs.start', { threadId: thread.id, message: REQUEST, task: 'review' });
    await waitFor(async () => (await usage()).some(c => c.source === 'usage_run'));

    const off = await rpc<{ settings: EvalSettings }>('evals.settings', { autoCapture: false });
    expect(off.result!.settings.autoCapture).toBe(false);
    await decideEditedSlip(matter.id, 2);
    expect(await usage()).toHaveLength(2);

    // An explicit refresh still works, and it adds only the missing case.
    const synced = await rpc<{ added: number }>('evals.syncFromUsage');
    expect(synced.result!.added).toBe(1);
    expect((await rpc<{ added: number }>('evals.syncFromUsage')).result!.added).toBe(0);
  });

  test('a learned Word edit makes one case with the required and the forbidden terms', async () => {
    const { workspace } = daemon.engine;
    const matter = daemon.engine.createMatter({ title: 'Word Edit', locality: 'standard' });
    const original = `matters/${matter.id}/originals/Sample-NDA.docx`;
    workspace.writeBytesExclusive(original, createSampleMutualNdaDocx());
    const redline = await rpc<{ output: string }>('documents.redline', {
      original,
      items: [{ current: 'five (5) years', proposed: 'three (3) years', comment: 'Synthetic' }],
      author: 'Jordan Lee',
    });
    const path = redline.result!.output;
    const pkg = openDocx(workspace.readBytes(path));
    applyRedlines(pkg, [{ current: 'three (3) years', proposed: 'two (2) years' }], { track: false, defaultAuthor: 'Jordan Lee' });
    await Bun.write(workspace.resolveSafe(path).abs, pkg.save());

    for (let i = 0; i < 2; i++) {
      const learned = await rpc<{ benchmarkSaved: boolean }>('matters.learnFromEdit', {
        matterId: matter.id,
        lawyerFinalPath: path,
        proposePracticeUpdate: false,
      });
      expect(learned.result!.benchmarkSaved).toBe(true);
    }
    const suite = (await rpc<{ suite: EvalSuite }>('evals.suite')).result!.suite;
    expect(suite.cases.some(c => c.id.startsWith('learned-'))).toBe(false);
    const cases = suite.cases.filter(c => c.originId);
    expect(cases).toHaveLength(1);
    const terms = (kind: string) => cases[0]!.checks.filter(c => c.kind === kind).flatMap(c => c.terms);
    expect(terms('any_of_terms')).toContain('2 years');
    expect(terms('forbidden_terms')).toContain('3 years');
  });

  test('a matter that becomes Local Only locks its cases in the UI data and in the benchmark', async () => {
    const matter = daemon.engine.createMatter({ title: 'Alpha', locality: 'standard' });
    await decideEditedSlip(matter.id, 1);
    const [before] = await usage();
    expect(before!.locality).toBe('standard');
    await rpc('matters.updatePolicy', { id: matter.id, locality: 'local_only' });
    expect((await usage())[0]!.locality).toBe('local_only');

    const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [before!.id] });
    expect(report.results.map(r => r.status)).toEqual(['skipped_privacy']);
    expect(cloud.recordedRequests).toHaveLength(0);
  });

  test('case controls: disable, delete, restore, and an unknown case', async () => {
    const matter = daemon.engine.createMatter({ title: 'Alpha', locality: 'standard' });
    await decideEditedSlip(matter.id, 1);
    const [c] = await usage();
    await rpc('evals.updateCase', { caseId: c!.id, enabled: false });
    await rpc('evals.syncFromUsage');
    expect((await usage())[0]!.enabled).toBe(false);
    await rpc('evals.deleteCase', { caseId: c!.id });
    await rpc('evals.syncFromUsage');
    await rpc('evals.generate', {});
    expect(await usage()).toHaveLength(0);
    // Restoring deleted cases still works when auto-capture is turned off, and reports the restored count.
    await rpc('evals.settings', { autoCapture: false });
    const restored = await rpc<{ suite: EvalSuite; restoredCount: number }>('evals.generate', { restoreDeleted: true });
    expect(restored.result!.restoredCount).toBe(1);
    expect(restored.result!.suite.dismissedIds).toBeUndefined();
    expect(await usage()).toHaveLength(1);
    expect((await rpc('evals.deleteCase', { caseId: 'none' })).code).toBe('not_found');
  });

  test('two models on one connection run side by side with its endpoint and key, and nothing is saved', async () => {
    const hits: Array<{ model: string; auth: string | null }> = [];
    const gateway = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const { model } = (await req.json()) as { model: string };
        hits.push({ model, auth: req.headers.get('authorization') });
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        return new Response(
          `${chunk({ role: 'assistant', content: `Answer from ${model}: strike the residual knowledge clause.` }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
    });
    try {
      const configured = await rpc('providers.configure', {
        id: 'openai-compatible/model-a',
        baseURL: `http://127.0.0.1:${gateway.port}/v1`,
        apiKey: 'sk-synthetic-key',
      });
      expect(configured.ok).toBe(true);
      const manifestBefore = readFileSync(join(root, '.counsel/vault.json'), 'utf8');

      const report = await benchmark({
        targets: [
          { providerId: 'openai-compatible/model-a' },
          { providerId: 'openai-compatible/model-a', modelId: 'model-b' },
          { providerId: 'openai-compatible/model-a', modelId: 'model-a' },
        ],
        caseIds: ['builtin-nda-issue-spot'],
      });
      expect(report.results.map(r => r.error).filter(Boolean)).toEqual([]);
      expect(report.summaries.map(s => [s.targetKey, s.modelId, s.completedCases])).toEqual([
        ['openai-compatible/model-a', 'model-a', 1],
        ['openai-compatible/model-a:model-b', 'model-b', 1],
      ]);
      expect(hits.map(h => h.model).sort()).toEqual(['model-a', 'model-b']);
      expect(hits.every(h => h.auth === 'Bearer sk-synthetic-key')).toBe(true);
      expect(daemon.engine.router.get('openai-compatible/model-b')).toBeUndefined();
      expect(readFileSync(join(root, '.counsel/vault.json'), 'utf8')).toBe(manifestBefore);

      const unknown = await rpc('evals.run', { targets: [{ providerId: 'openai/none', modelId: 'x' }] });
      expect(unknown).toMatchObject({ ok: false, message: 'Unknown provider: openai/none' });
      // The old parameter still works.
      const legacy = await benchmark({ providerIds: ['fake/cloud'], caseIds: ['builtin-dpa-draft'] });
      expect(legacy.providerIds).toEqual(['fake/cloud']);
    } finally {
      gateway.stop(true);
    }
  });
});
