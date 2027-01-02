import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalCase, EvalRunReport, EvalSettings, EvalSuite } from '@counsel-os/contracts';
import { applyRedlines, createSampleMutualNdaDocx, openDocx } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { getRedlineSnapshot, recordGeneratedRedlineSnapshot } from '@counsel-os/engine';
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
    const thread = engine.createThread({ matterId });
    engine.db.appendEvent(thread.id, 'user', { content: 'Propose a Practice update from this review.' });
    const approval = engine.db.createApproval({
      threadId: thread.id,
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

  for (const caller of ['matters.learnFromEdit', 'learn_from_sent_doc'] as const) {
    for (const decision of ['reject', 'edit', 'approve'] as const) {
      test(`PRIVACY (P1-I): Review Slip from Word edit in a different thread preserves redline sources (${caller}, ${decision})`, async () => {
        const CANARY = 'SYNTHETIC-BETA-SUPERCAP-9M';
        const { engine } = daemon;
        const ws = engine.workspace;
        ws.writeText('practice/practice.md', '# Your Practice\n\n- Keep language clear.\n');
        const alpha = engine.createMatter({ title: 'Alpha Deal', locality: 'standard' });
        const beta = engine.createMatter({ title: 'Beta Deal', locality: 'standard' });
        const orig = `matters/${alpha.id}/originals/msa.docx`;
        const betaDoc = `matters/${beta.id}/originals/b.md`;
        ws.writeBytesExclusive(orig, buildDocx({ blocks: [{ runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] }] }));
        ws.writeText(betaDoc, `Liability is capped at nine (9) months of Fees with the ${CANARY} clause.`);

        // Thread T1 in alpha reads beta and redlines alpha's MSA with beta's text.
        const steps = [
          {
            toolCalls: [
              { id: 'c1', name: 'document_read', input: { path: betaDoc } },
              {
                id: 'c2',
                name: 'docx_apply_redlines',
                input: {
                  original: orig,
                  items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} clause` }],
                  track: true,
                  author: 'Counsel OS',
                },
              },
            ],
            finalText: 'Applied redline.',
          },
        ];
        const scripted = new FakeDriver(steps, { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } });
        engine.router.register(scripted);
        const t1 = engine.createThread({ title: 'T1', matterId: alpha.id });
        for await (const ev of engine.runTurn({ threadId: t1.id, message: 'Apply the beta cap to this MSA.', task: 'redline' })) {
          if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
        }
        const outPath = (
          engine.db.listEvents(t1.id).find(e => e.type === 'tool_result' && (e.payload as { name?: string }).name === 'docx_apply_redlines')!
            .payload as { output: { output: string } }
        ).output.output;

        // Lawyer edits the redline in Word.
        const pkg = openDocx(ws.readBytes(outPath));
        applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
        await Bun.write(ws.resolveSafe(outPath).abs, pkg.save());

        // Lawyer learns from the Word edit while a DIFFERENT thread T2 is open.
        const t2 = engine.createThread({ title: 'T2', matterId: alpha.id });
        if (caller === 'learn_from_sent_doc') {
          const learnDriver = new FakeDriver(
            [
              {
                toolCalls: [
                  {
                    id: 'd1',
                    name: 'learn_from_sent_doc',
                    input: { lawyerFinalPath: outPath, proposePracticeUpdate: true, saveToBenchmarks: false },
                  },
                ],
                finalText: 'Captured your Word edit into a Review Slip.',
              },
            ],
            { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
          );
          engine.router.register(learnDriver);
          for await (const ev of engine.runTurn({ threadId: t2.id, message: 'Learn from my Word edits in this redline.', task: 'draft' })) {
            if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
          }
        } else {
          const learned = await rpc<{ report: { sourceMatterIds: string[] } }>('matters.learnFromEdit', {
            matterId: alpha.id,
            lawyerFinalPath: outPath,
            threadId: t2.id,
            proposePracticeUpdate: true,
            saveToBenchmarks: false,
          });
          expect(learned.ok).toBe(true);
          expect(learned.result!.report.sourceMatterIds.sort()).toEqual([alpha.id, beta.id].sort());
        }

        const slip = engine.db.listApprovals('pending')[0]!;
        expect(slip.threadId).toBe(t2.id);
        expect(slip.proposedContent).toContain(CANARY);

        // Decide the slip -> auto-capture creates the usage case carrying both alpha and beta.
        const decided = await rpc<{ judgment: { id: string } }>(
          'approvals.decide',
          decision === 'edit'
            ? {
                id: slip.id,
                decision: 'approve',
                editedContent: '# Your Practice\n\n- Keep language clear.\n\n- Liability is limited to eighteen (18) months of fees with a confidentiality carveout.\n',
              }
            : { id: slip.id, decision },
        );
        expect(decided.ok).toBe(true);
        const targetOrigins = new Set([`judgment:${decided.result!.judgment.id}`, `approval:${slip.id}`]);
        const captured = await waitFor(async () => (await usage()).find(c => c.originId && targetOrigins.has(c.originId)));
        expect(captured.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());

        // Lock beta -> cloud benchmark must not dispatch a single request containing beta's text.
        const checkDriver = new FakeDriver([{ text: 'ok' }], { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } });
        engine.router.register(checkDriver);
        await rpc('matters.updatePolicy', { id: beta.id, locality: 'local_only' });
        const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [captured.id] });
        expect(report.results.map(r => r.status)).toEqual(['skipped_privacy']);
        expect(checkDriver.recordedRequests).toHaveLength(0);
      });
    }
  }

  for (const decision of ['reject', 'edit', 'approve'] as const) {
    test(`PRIVACY (P1-J): older snapshot without threadId fails closed for Review Slip (${decision}) and golden benchmark case`, async () => {
      const CANARY = 'SYNTHETIC-LEGACY-BETA-CAP';
      const { engine } = daemon;
      const ws = engine.workspace;
      ws.writeText('practice/practice.md', '# Your Practice\n\n- Keep language clear.\n');
      const alpha = engine.createMatter({ title: 'Alpha Legacy', locality: 'standard' });
      const beta = engine.createMatter({ title: 'Beta Legacy', locality: 'standard' });
      const orig = `matters/${alpha.id}/originals/msa.docx`;
      const betaDoc = `matters/${beta.id}/originals/b.md`;
      ws.writeBytesExclusive(orig, buildDocx({ blocks: [{ runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] }] }));
      ws.writeText(betaDoc, `Liability is capped at nine (9) months of Fees with the ${CANARY} clause.`);

      const scripted = new FakeDriver(
        [
          {
            toolCalls: [
              { id: 'c1', name: 'document_read', input: { path: betaDoc } },
              {
                id: 'c2',
                name: 'docx_apply_redlines',
                input: {
                  original: orig,
                  items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} clause` }],
                  track: true,
                  author: 'Counsel OS',
                },
              },
            ],
            finalText: 'Applied redline.',
          },
        ],
        { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
      );
      engine.router.register(scripted);
      const t1 = engine.createThread({ title: 'T1', matterId: alpha.id });
      for await (const ev of engine.runTurn({ threadId: t1.id, message: 'Apply the beta cap to this MSA.', task: 'redline' })) {
        if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
      }
      const outPath = (
        engine.db.listEvents(t1.id).find(e => e.type === 'tool_result' && (e.payload as { name?: string }).name === 'docx_apply_redlines')!
          .payload as { output: { output: string } }
      ).output.output;

      // Simulate Word edit + rewrite snapshot without threadId (pre-PR snapshot format).
      const snapBytes = ws.readBytes(outPath);
      const pkg = openDocx(snapBytes);
      applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
      await Bun.write(ws.resolveSafe(outPath).abs, pkg.save());
      recordGeneratedRedlineSnapshot(ws, outPath, snapBytes, { matterId: alpha.id, basePath: orig });
      expect(getRedlineSnapshot(ws, outPath)!.entry.threadId).toBeUndefined();

      // Learn via chat tool with saveToBenchmarks:true (saves golden custom case + creates Review Slip).
      const t2 = engine.createThread({ title: 'T2', matterId: alpha.id });
      const learnDriver = new FakeDriver(
        [
          {
            toolCalls: [
              {
                id: 'd1',
                name: 'learn_from_sent_doc',
                input: { lawyerFinalPath: outPath, proposePracticeUpdate: true, saveToBenchmarks: true },
              },
            ],
            finalText: 'Captured your Word edit and saved a golden benchmark case.',
          },
        ],
        { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
      );
      engine.router.register(learnDriver);
      for await (const ev of engine.runTurn({ threadId: t2.id, message: 'Learn from my Word edits in this redline.', task: 'draft' })) {
        if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
      }

      // Older standard redline can still propose a Practice Review Slip (canProposePracticeUpdate stays true).
      const slip = engine.db.listApprovals('pending')[0]!;
      expect(slip.proposedContent).toContain(CANARY);

      const decided = await rpc<{ judgment: { id: string } }>(
        'approvals.decide',
        decision === 'edit'
          ? {
              id: slip.id,
              decision: 'approve',
              editedContent: '# Your Practice\n\n- Keep language clear.\n\n- Liability is limited to eighteen (18) months of fees with a confidentiality carveout.\n',
            }
          : { id: slip.id, decision },
      );
      expect(decided.ok).toBe(true);

      const targetOrigins = new Set([`judgment:${decided.result!.judgment.id}`, `approval:${slip.id}`]);
      const slipCase = await waitFor(async () => (await usage()).find(c => c.originId && targetOrigins.has(c.originId)));
      const goldenCase = (await rpc<{ suite: EvalSuite }>('evals.suite')).result!.suite.cases.find(c => c.source === 'custom')!;
      expect(goldenCase).toBeDefined();
      expect(slipCase.locality).toBe('local_only');
      expect(goldenCase.locality).toBe('local_only');

      const checkDriver = new FakeDriver([{ text: 'ok' }], { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } });
      engine.router.register(checkDriver);
      const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [slipCase.id, goldenCase.id] });
      expect(report.results.map(r => r.status)).toEqual(['skipped_privacy', 'skipped_privacy']);
      expect(checkDriver.recordedRequests).toHaveLength(0);
    });
  }

  test('PRIVACY (P1-K): daemon learnFromEdit + learn_from_sent_doc preserve ancestor thread sources across chained redlines', async () => {
    const CANARY = 'SYNTHETIC-DAEMON-CHAIN-BETA';
    const { engine } = daemon;
    const ws = engine.workspace;
    const alpha = engine.createMatter({ title: 'Alpha Chain RPC', locality: 'standard' });
    const beta = engine.createMatter({ title: 'Beta Chain RPC', locality: 'standard' });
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

    // Thread 1 reads beta and creates redline 1.
    const d1 = new FakeDriver(
      [
        {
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
          finalText: 'Done round 1.',
        },
      ],
      { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
    );
    engine.router.register(d1);
    const t1 = engine.createThread({ title: 'Chain T1', matterId: alpha.id });
    for await (const ev of engine.runTurn({ threadId: t1.id, message: 'Apply beta cap.', task: 'redline' })) {
      if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
    }
    const out1 = (
      engine.db.listEvents(t1.id).find(e => e.type === 'tool_result' && (e.payload as { name?: string }).name === 'docx_apply_redlines')!
        .payload as { output: { output: string } }
    ).output.output;

    // Thread 2 creates redline 2 on top of redline 1.
    const d2 = new FakeDriver(
      [
        {
          toolCalls: [
            {
              id: 'c3',
              name: 'docx_apply_redlines',
              input: {
                original: out1,
                items: [{ current: 'thirty (30) days', proposed: 'forty-five (45) days' }],
                track: true,
                author: 'Counsel OS',
              },
            },
          ],
          finalText: 'Done round 2.',
        },
      ],
      { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
    );
    engine.router.register(d2);
    const t2 = engine.createThread({ title: 'Chain T2', matterId: alpha.id });
    for await (const ev of engine.runTurn({ threadId: t2.id, message: 'Update payment term.', task: 'redline' })) {
      if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
    }
    const out2 = (
      engine.db.listEvents(t2.id).find(e => e.type === 'tool_result' && (e.payload as { name?: string }).name === 'docx_apply_redlines')!
        .payload as { output: { output: string } }
    ).output.output;

    // Lawyer edits beta's clause in redline 2.
    const pkg = openDocx(ws.readBytes(out2));
    applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], { track: false, defaultAuthor: 'Jordan Lee' });
    await Bun.write(ws.resolveSafe(out2).abs, pkg.save());

    // 1. learnFromEdit captures disengagement case with both alpha and beta.
    const learned = await rpc<{ report: { sourceMatterIds: string[]; goldenEvalCase: EvalCase | null } }>('matters.learnFromEdit', {
      matterId: alpha.id,
      lawyerFinalPath: out2,
      proposePracticeUpdate: false,
      saveToBenchmarks: true,
    });
    expect(learned.ok).toBe(true);
    expect(learned.result!.report.sourceMatterIds.sort()).toEqual([alpha.id, beta.id].sort());
    expect(learned.result!.report.goldenEvalCase?.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());

    // 2. Also save golden custom case via learn_from_sent_doc to verify both case types in the suite.
    const d3 = new FakeDriver(
      [
        {
          toolCalls: [
            {
              id: 'c4',
              name: 'learn_from_sent_doc',
              input: { lawyerFinalPath: out2, proposePracticeUpdate: false, saveToBenchmarks: true },
            },
          ],
          finalText: 'Saved golden case.',
        },
      ],
      { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } },
    );
    engine.router.register(d3);
    const t3 = engine.createThread({ title: 'Chain T3', matterId: alpha.id });
    for await (const ev of engine.runTurn({ threadId: t3.id, message: 'Save golden case from redline 2.', task: 'draft' })) {
      if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
    }

    const suiteCases = (await rpc<{ suite: EvalSuite }>('evals.suite')).result!.suite.cases;
    const disCase = suiteCases.find(c => c.source === 'disengagement')!;
    const goldenCase = suiteCases.find(c => c.source === 'custom')!;
    expect(disCase.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());
    expect(goldenCase.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());

    // Lock beta -> cloud benchmark skips both cases with zero requests.
    const checkDriver = new FakeDriver([{ text: 'ok' }], { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } });
    engine.router.register(checkDriver);
    await rpc('matters.updatePolicy', { id: beta.id, locality: 'local_only' });
    const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [disCase.id, goldenCase.id] });
    expect(report.results.map(r => r.status)).toEqual(['skipped_privacy', 'skipped_privacy']);
    expect(checkDriver.recordedRequests).toHaveLength(0);
  });

  for (const mode of ['direct-read', 'batch'] as const) {
    for (const decision of ['edit', 'reject', 'approve'] as const) {
      test(`PRIVACY (P1-L): runs.batch summary propagates child thread source matters (${mode} / ${decision})`, async () => {
        const CANARY = 'SYNTHETIC-BATCH-BETA';
        const { engine } = daemon;
        const alpha = engine.createMatter({ title: 'Alpha Batch', locality: 'standard' });
        const beta = engine.createMatter({ title: 'Beta Batch', locality: 'standard' });
        const betaDoc = `matters/${beta.id}/originals/b.md`;
        engine.workspace.writeText(
          betaDoc,
          `Liability is capped at nine (9) months of fees with the ${CANARY} supercap.`,
        );
        const mk = (script: ConstructorParameters<typeof FakeDriver>[0]) =>
          new FakeDriver(script, { id: 'fake/cloud', capabilities: { locality: 'cloud', auth: 'apikey' } });

        const parent = engine.createThread({ title: 'Parent', matterId: alpha.id });
        engine.router.register(
          mk([
            {
              toolCalls: [{ id: 'c1', name: 'document_read', input: { path: betaDoc } }],
              finalText: `YELLOW. Cap is nine (9) months of fees with the ${CANARY} supercap.`,
            },
          ]),
        );

        if (mode === 'batch') {
          const started = await rpc('runs.batch', {
            parentThreadId: parent.id,
            expectedMatterId: alpha.id,
            providerId: 'fake/cloud',
            items: [{ label: 'b.md', prompt: `Use document_read to read "${betaDoc}" and triage it.`, task: 'review' }],
          });
          expect(started.ok).toBe(true);
          await waitFor(async () => engine.db.listEvents(parent.id).some(e => e.type === 'assistant'));
          const batchEvent = engine.db.listEvents(parent.id).find(e => e.type === 'assistant')!;
          const batchPayload = batchEvent.payload as { batchId?: string; childThreadIds?: string[] };
          expect(batchPayload.batchId).toBeTruthy();
          expect(batchPayload.childThreadIds).toHaveLength(1);
        } else {
          for await (const _ of engine.runTurn({ threadId: parent.id, message: 'Read the beta document.', task: 'review' })) {
            /* consume */
          }
        }

        const parentAssistantText = JSON.stringify(engine.db.listEvents(parent.id).filter(e => e.type === 'assistant'));
        expect(parentAssistantText).toContain(CANARY);

        // Next parent turn proposes a Practice update containing the child text.
        engine.router.register(
          mk([
            {
              toolCalls: [
                {
                  id: 'c2',
                  name: 'propose_update',
                  input: {
                    path: 'practice/library/caps.md',
                    content: `- Section 9 liability is capped at nine (9) months of fees with the ${CANARY} supercap.\n`,
                    rationale: 'From batch',
                    expectedVersion: null,
                  },
                },
              ],
              finalText: 'Proposed.',
            },
          ]),
        );
        for await (const ev of engine.runTurn({
          threadId: parent.id,
          message: 'Propose a Practice update from the triage result.',
          task: 'draft',
        })) {
          if (ev.type === 'tool_result') expect(ev.isError ?? false).toBe(false);
        }

        const approval = engine.db.listApprovals().find(a => a.threadId === parent.id)!;
        const decided = await rpc<{ judgment: { id: string } }>(
          'approvals.decide',
          decision === 'edit'
            ? {
                id: approval.id,
                decision: 'approve',
                editedContent: '- Section 9 liability is capped at twelve (12) months of fees under California law.\n',
              }
            : { id: approval.id, decision },
        );
        expect(decided.ok).toBe(true);
        await rpc('evals.syncFromUsage');

        const targetOrigins = new Set([`judgment:${decided.result!.judgment.id}`, `approval:${approval.id}`]);
        const captured = (await usage()).find(c => c.originId && targetOrigins.has(c.originId))!;
        expect(captured).toBeDefined();
        expect(captured.sourceMatterIds?.sort()).toEqual([alpha.id, beta.id].sort());
        expect(captured.locality).toBe('standard');

        // Lock beta -> UI suite immediately shows local_only and cloud benchmark sends zero requests.
        await rpc('matters.updatePolicy', { id: beta.id, locality: 'local_only' });
        const afterLock = (await usage()).find(c => c.id === captured.id)!;
        expect(afterLock.locality).toBe('local_only');

        const checkDriver = mk([{ text: 'x'.repeat(60) }]);
        engine.router.register(checkDriver);
        const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [captured.id] });
        expect(report.results.map(r => r.status)).toEqual(['skipped_privacy']);
        expect(checkDriver.recordedRequests).toHaveLength(0);
        expect(JSON.stringify(checkDriver.recordedRequests)).not.toContain(CANARY);
      });
    }
  }

  test('PRIVACY (P1-L): legacy batch summary without childThreadIds and stale pre-fix suite case fail closed without Refresh', async () => {
    const CANARY = 'SYNTHETIC-LEGACY-BATCH-BETA';
    const { engine } = daemon;
    const alpha = engine.createMatter({ title: 'Alpha Legacy Batch', locality: 'standard' });
    const parent = engine.createThread({ title: 'Legacy Batch Parent', matterId: alpha.id });

    // Simulate a pre-fix DB containing a runs.batch summary with batchId but NO childThreadIds and NO runId.
    engine.db.appendEvent(
      parent.id,
      'assistant',
      { content: `Batch Triage (1 items):\n• b.md [completed]: Cap is nine (9) months with ${CANARY}.`, batchId: 'legacy-batch-1' },
      undefined,
      'standard',
    );
    const approval = engine.db.createApproval({
      threadId: parent.id,
      kind: 'practice_update',
      targetPath: 'practice/library/legacy-batch.md',
      rationale: 'From legacy batch',
      proposedContent: `- Liability is capped at nine (9) months with ${CANARY}.\n`,
      expectedVersion: null,
    });
    const decided = await rpc<{ judgment: { id: string } }>('approvals.decide', {
      id: approval.id,
      decision: 'approve',
      editedContent: '- Liability is capped at twelve (12) months under California law.\n',
    });
    expect(decided.ok).toBe(true);
    const originId = `judgment:${decided.result!.judgment.id}`;
    const captured = await waitFor(async () => (await usage()).find(c => c.originId === originId));
    expect(captured.locality).toBe('local_only');

    // Now simulate a stale suite.json captured BEFORE this fix (locality: standard, sourceMatterIds: [alpha.id]).
    const rawSuite = JSON.parse(engine.workspace.readText('evals/suite.json')) as EvalSuite;
    const tamperedSuite: EvalSuite = {
      ...rawSuite,
      cases: rawSuite.cases.map(c =>
        c.id === captured.id ? { ...c, locality: 'standard', sourceMatterIds: [alpha.id] } : c,
      ),
    };
    engine.workspace.writeText('evals/suite.json', JSON.stringify(tamperedSuite, null, 2));

    // WITHOUT calling evals.syncFromUsage, both evals.suite and evals.run must fail closed to local_only.
    const liveCase = (await usage()).find(c => c.id === captured.id)!;
    expect(liveCase.locality).toBe('local_only');

    const checkDriver = new FakeDriver([{ text: 'x'.repeat(60) }], {
      id: 'fake/cloud',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    engine.router.register(checkDriver);
    const report = await benchmark({ targets: [{ providerId: 'fake/cloud' }], caseIds: [captured.id] });
    expect(report.results.map(r => r.status)).toEqual(['skipped_privacy']);
    expect(checkDriver.recordedRequests).toHaveLength(0);
  });
});
