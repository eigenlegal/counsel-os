import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, type RunningDaemon } from '@counsel-os/daemon';
import { memoryStore } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { CounselClient } from './client';

let root: string;
let daemon: RunningDaemon;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-web-client-'));
  daemon = await startDaemon({
    workspaceRoot: root,
    drivers: [new FakeDriver([{ text: 'Live answer over CounselClient.' }])],
    secrets: memoryStore(),
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(root, { recursive: true, force: true });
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
});
