import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryStore, saveVaultManifest } from '@counsel-os/platform';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

/** K6: `process.preflight`, `process.run` with a model, and `process.decide`. All data is synthetic. */

interface RunView {
  run: {
    runId: string;
    status: string;
    itemDecisions?: Array<{ targetId: string; decision: string }>;
    semanticExtraction?: { status: string; providerId?: string };
    matrix: { findings: Array<{ id: string; status: string; citations?: Array<{ quote: string }> }> };
  };
  clocks: Array<{ id: string; computedDeadline: string; metadata?: Record<string, unknown> }>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const MSA = 'SYNTHETIC MSA.\nThis Agreement expires on 2027-10-01 and renews unless a party gives 60 days prior notice.';
const cite = (quote: string) => ({ factId: 'x', sourceUri: 'msa.md', quote });
const OUTPUT = {
  agreementType: 'MSA',
  intakeVerdict: 'YELLOW',
  checksEvaluated: 6,
  yellowTriggers: [
    { id: 'renewal', rule: 'Auto-renewal', explanation: 'The term renews.', citation: cite('60 days prior notice') },
  ],
  obligations: {
    hasAutoRenewal: true,
    expirationDates: [
      {
        rawDateText: '2027-10-01',
        citation: cite('This Agreement expires on 2027-10-01'),
        noticeWindows: [
          { value: 60, unit: 'days', appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', citation: cite('60 days prior notice') },
        ],
      },
    ],
  },
};

const local = () => new FakeDriver([{ output: OUTPUT }], { id: 'ollama/synthetic' });
const cloud = () =>
  new FakeDriver([{ output: OUTPUT }], { id: 'openai/synthetic', capabilities: { locality: 'cloud', auth: 'apikey' } });

async function boot(drivers: ProviderDriver[], locality: 'standard' | 'local_only') {
  const root = mkdtempSync(join(tmpdir(), 'counsel-k6-rpc-'));
  const home = mkdtempSync(join(tmpdir(), 'counsel-k6-rpc-home-'));
  saveVaultManifest(root, {
    version: 1,
    id: 'k6-rpc',
    name: 'Synthetic Client Vault',
    kind: 'client',
    principal: 'Synthetic Principal LLC',
    defaultLocality: 'standard',
    autonomyCeiling: 'L2',
    defaultActor: { name: 'Alex Morgan', role: 'Counsel', jurisdiction: 'US-DE' },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  });
  const daemon = await startDaemon({
    workspaceRoot: root,
    port: 0,
    drivers,
    secrets: memoryStore(),
    env: { ...process.env, COUNSEL_OS_HOME: home },
  });
  cleanups.push(async () => {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const matter = daemon.engine.createMatter({ title: 'Synthetic Deal', locality });
  daemon.engine.workspace.writeText(`matters/${matter.id}/msa.md`, MSA);
  return { daemon, matterId: matter.id };
}

async function rpc<T = unknown>(daemon: RunningDaemon, method: string, params: unknown) {
  const res = await fetch(`${daemon.url}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
}

describe('K6 process RPCs', () => {
  test('process.preflight names the permitted model, and process.run refuses a blocked model', async () => {
    const cloudDriver = cloud();
    const { daemon, matterId } = await boot([cloudDriver, local()], 'local_only');

    const check = await rpc(daemon, 'process.preflight', { matterId });
    expect(check.result).toMatchObject({
      code: 'ready',
      effectiveLocality: 'local_only',
      selected: { id: 'ollama/synthetic', locality: 'local' },
      localServerReachable: null,
    });

    const refused = await rpc(daemon, 'process.run', {
      processId: 'deal.commercial',
      matterId,
      providerId: cloudDriver.id,
    });
    expect(refused).toMatchObject({ ok: false, code: 'privacy_violation' });
    expect(cloudDriver.recordedRequests).toHaveLength(0);
  });

  test('process.preflight reports a local server that does not answer', async () => {
    const stopped = Object.assign(local(), { baseURL: 'http://127.0.0.1:9' });
    const { daemon, matterId } = await boot([stopped], 'local_only');
    const check = await rpc(daemon, 'process.preflight', { matterId });
    expect(check.result).toMatchObject({ code: 'ready', localServerReachable: false });
  });

  test('process.decide records findings and clocks, and the Disengagement rate changes at once', async () => {
    const { daemon, matterId } = await boot([local()], 'standard');
    const started = await rpc<RunView>(daemon, 'process.run', { processId: 'deal.commercial', matterId });
    const { run, clocks } = started.result!;
    expect(run.semanticExtraction).toMatchObject({ status: 'ok', providerId: 'ollama/synthetic' });
    const finding = run.matrix.findings.find(f => (f.citations?.length ?? 0) > 0)!;
    expect(MSA).toContain(finding.citations![0]!.quote);
    expect(clocks[0]!.metadata?.['dateConfirmed']).not.toBe(true);

    const approved = await rpc<RunView>(daemon, 'process.decide', {
      runId: run.runId,
      matterId,
      targetKind: 'finding',
      targetId: finding.id,
      decision: 'approve',
    });
    expect(approved.ok).toBe(true);
    const corrected = await rpc<RunView>(daemon, 'process.decide', {
      runId: run.runId,
      matterId,
      targetKind: 'clock',
      targetId: clocks[0]!.id,
      decision: 'edit',
      correctedDeadline: '2027-07-30',
      disengagementCategory: 'factual_error',
    });
    expect(corrected.ok).toBe(true);

    const status = await rpc<RunView>(daemon, 'process.status', { runId: run.runId, matterId });
    expect(status.result!.run.itemDecisions).toHaveLength(2);
    expect(status.result!.clocks.find(c => c.id === clocks[0]!.id)).toMatchObject({
      computedDeadline: '2027-07-30',
      metadata: { dateConfirmed: true },
    });
    const rate = await rpc(daemon, 'kernel.disengagementRate', {});
    expect(rate.result).toMatchObject({ totalJudgments: 2, judgedRuns: 1, disengagements: 1, per100Runs: 100 });
  });

  test('an advisory matter is not ready, and process.decide refuses it', async () => {
    const { daemon, matterId } = await boot([local()], 'standard');
    const started = await rpc<RunView>(daemon, 'process.run', { processId: 'deal.commercial', matterId });
    const { run } = started.result!;
    const path = `matters/${matterId}/matter.md`;
    const text = daemon.engine.workspace.readText(path);
    daemon.engine.workspace.writeText(path, text.replace(/^interaction_mode:.*\n/m, '').replace('---\n', '---\ninteraction_mode: advisory\n'));

    const check = await rpc(daemon, 'process.preflight', { matterId });
    expect(check.result).toMatchObject({ code: 'matter_not_permitted', providers: [], localServerReachable: null });
    const refused = await rpc(daemon, 'process.decide', {
      runId: run.runId,
      matterId,
      targetKind: 'finding',
      targetId: run.matrix.findings[0]!.id,
      decision: 'reject',
    });
    expect(refused).toMatchObject({ ok: false, code: 'privacy_violation' });
  });

  test('process.decide rejects an unknown target', async () => {
    const { daemon, matterId } = await boot([local()], 'standard');
    const started = await rpc<RunView>(daemon, 'process.run', { processId: 'deal.commercial', matterId });
    const res = await rpc(daemon, 'process.decide', {
      runId: started.result!.run.runId,
      matterId,
      targetKind: 'finding',
      targetId: 'absent',
      decision: 'approve',
    });
    expect(res.ok).toBe(false);
  });
});
