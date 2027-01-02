import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROCESS_RUN_RPC_TIMEOUT_MS, SEMANTIC_EXTRACTION_TIMEOUT_MS } from '@counsel-os/contracts';
import { startDaemon, type RunningDaemon } from '@counsel-os/daemon';
import { memoryStore } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { CounselClient } from './client';

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
let daemon: RunningDaemon;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-web-client-'));
  home = mkdtempSync(join(tmpdir(), 'counsel-v2-web-client-home-'));
  env = { ...process.env, COUNSEL_OS_HOME: home };
  daemon = await startDaemon({
    workspaceRoot: root,
    drivers: [new FakeDriver([{ text: 'Live answer over CounselClient.' }])],
    secrets: memoryStore(),
    env,
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('@counsel-os/web CounselClient', () => {
  test('connects over WS, runs typed RPCs, receives live run notifications, and saves Practice doc', async () => {
    const client = new CounselClient({ url: daemon.url, wsUrl: daemon.wsUrl, token: daemon.token });
    await client.connect();
    try {
      const matter = await client.call<{ id: string; title: string }>('matters.create', { title: 'Beta DPA' });
      expect(matter.title).toBe('Beta DPA');

      const practice = await client.getPractice();
      const saved = await client.savePractice('# Your Practice\nDPA breach notice: 24 hours.\n', practice.version);
      expect(saved.version).toBeTruthy();

      const thread = await client.call<{ id: string }>('threads.create', { matterId: matter.id, title: 'DPA Review' });
      const received: string[] = [];
      const donePromise = new Promise<void>(resolve => {
        client.onNotification(n => {
          if (n.event === 'run.event') {
            const ev = (n.payload as { event?: { type?: string; text?: string } }).event;
            if (ev?.type === 'text' && ev.text) received.push(ev.text);
          } else if (n.event === 'run.finished') {
            resolve();
          }
        });
      });

      const started = await client.call<{ runId: string }>('runs.start', {
        threadId: thread.id,
        message: 'Check DPA',
      });
      expect(started.runId).toBeTruthy();
      await donePromise;
      expect(received.join('')).toContain('Live answer over CounselClient.');
    } finally {
      client.disconnect();
    }
  });

  test('executes compiled processes via CounselClient process.* RPCs and streams live process notifications', async () => {
    const client = new CounselClient({ url: daemon.url, wsUrl: daemon.wsUrl, token: daemon.token });
    await client.connect();
    try {
      const matter = await client.call<{ id: string }>('matters.create', { title: 'Synthetic Process Web Matter' });
      daemon.engine.workspace.writeText(
        `matters/${matter.id}/agreement.md`,
        'Liability: unlimited liability.\nExpiration Date: 2027-05-01.\nGoverning Law: Delaware.\n',
      );

      const processEvents: string[] = [];
      client.onNotification(n => {
        if (n.event === 'process.event' || n.event === 'process.updated') {
          processEvents.push(n.event);
        }
      });

      const listed = await client.listProcesses<{ processes: Array<{ processId: string }> }>({
        matterId: matter.id,
      });
      expect(listed.processes.some(p => p.processId === 'synthetic.compliance_review')).toBe(true);

      const ran = await client.runProcess<{ run: { runId: string; status: string } }>({
        processId: 'synthetic.compliance_review',
        matterId: matter.id,
      });
      expect(ran.run.status).toBe('awaiting_approval');

      const status = await client.getProcessStatus<{ run: { runId: string; status: string } }>({
        runId: ran.run.runId,
        matterId: matter.id,
      });
      expect(status.run.runId).toBe(ran.run.runId);

      const decided = await client.approveProcessGate<{ outcome: string; run: { status: string } }>({
        runId: ran.run.runId,
        matterId: matter.id,
        decision: 'approve',
      });
      expect(decided.outcome).toBe('accepted_as_is');
      expect(decided.run.status).toBe('completed');

      await new Promise(r => setTimeout(r, 30));
      expect(processEvents).toContain('process.event');
      expect(processEvents).toContain('process.updated');
    } finally {
      client.disconnect();
    }
  });

  test('process.run waits longer than the default RPC timeout over WebSocket and HTTP, and a repeat joins the run', async () => {
    let calls = 0;
    const slowRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-web-slow-'));
    const slow = await startDaemon({
      workspaceRoot: slowRoot,
      drivers: [],
      secrets: memoryStore(),
      env,
      semanticExtractor: {
        id: 'stub/slow',
        kind: 'stub',
        canRunForLocality: () => ({ allowed: true }),
        extract: async () => {
          calls += 1;
          await new Promise(r => setTimeout(r, 900));
          return { status: 'error', reason: 'synthetic slow provider' };
        },
      },
    });
    const conn = { url: slow.url, wsUrl: slow.wsUrl, token: slow.token };
    const ws = new CounselClient(conn, 300);
    const http = new CounselClient(conn, 300);
    try {
      await ws.connect();
      const matter = await ws.call<{ id: string }>('matters.create', { title: 'Synthetic Slow Matter' });
      slow.engine.workspace.writeText(`matters/${matter.id}/msa.md`, 'Synthetic agreement.');
      const request = { processId: 'audit.personal', matterId: matter.id };
      const views = await Promise.all([
        ws.runProcess<{ run: { runId: string; status: string } }>(request),
        http.runProcess<{ run: { runId: string; status: string } }>(request),
      ]);
      expect(views.map(v => v.run.status)).toEqual(['awaiting_approval', 'awaiting_approval']);
      expect(views[0]!.run.runId).toBe(views[1]!.run.runId);
      expect(calls).toBe(1);
      expect(PROCESS_RUN_RPC_TIMEOUT_MS).toBeGreaterThan(SEMANTIC_EXTRACTION_TIMEOUT_MS);
    } finally {
      ws.disconnect();
      await slow.stop();
      rmSync(slowRoot, { recursive: true, force: true });
    }
  });

  test('H6: deduplicates overlapping connect(), settles invalid requests via echoed id, and reconnects after multi-second outage', async () => {
    const fixedPort = daemon.port;
    const token = daemon.token;
    const client = new CounselClient({ url: daemon.url, wsUrl: daemon.wsUrl, token }, 3000);
    const statuses: string[] = [];
    client.onStatusChange(s => statuses.push(s));

    // Overlapping connect() calls share a single WebSocket (no duplicate notifications)
    await Promise.all([client.connect(), client.connect(), client.connect()]);
    expect(client.getStatus()).toBe('connected');

    // Invalid RPC method echoes request id and rejects immediately (no hang)
    await expect(client.call('nonexistent.method' as never)).rejects.toThrow();

    // Simulate >1.5s daemon outage and verify automatic backoff reconnect succeeds
    await daemon.stop();
    await new Promise(r => setTimeout(r, 1200));
    expect(statuses).toContain('reconnecting');

    daemon = await startDaemon({
      workspaceRoot: root,
      port: fixedPort,
      token,
      drivers: [new FakeDriver([{ text: 'Recovered!' }])],
      secrets: memoryStore(),
      env,
    });

    const reconnected = await new Promise<boolean>(resolve => {
      if (client.getStatus() === 'connected') {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), 6000);
      const unsub = client.onStatusChange(s => {
        if (s === 'connected') {
          clearTimeout(timer);
          unsub();
          resolve(true);
        }
      });
    });
    expect(reconnected).toBe(true);
    const info = await client.call<{ version: string }>('workspace.info');
    expect(info.version).toBeTruthy();
    client.disconnect();
  }, 15_000);
});
