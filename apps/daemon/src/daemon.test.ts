import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDocx } from '@counsel-os/documents/testing';
import { memoryStore } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

let root: string;
let daemon: RunningDaemon;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-'));
  daemon = await startDaemon({
    workspaceRoot: root,
    drivers: [new FakeDriver([{ text: 'Reviewed NDA cleanly.' }])],
    secrets: memoryStore(),
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/daemon', () => {
  test('enforces bearer authentication and serves RPC, uploads, downloads, and Practice edits', async () => {
    const health = await fetch(`${daemon.url}/health`);
    expect(health.status).toBe(200);

    // Unauthenticated RPC is rejected
    const unauth = await fetch(`${daemon.url}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '1', method: 'matters.list' }),
    });
    expect(unauth.status).toBe(401);

    const authHeaders = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    // Create a matter over RPC
    const createRes = (await (
      await fetch(`${daemon.url}/rpc`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: '2', method: 'matters.create', params: { title: 'Acme MSA', locality: 'local_only' } }),
      })
    ).json()) as { ok: boolean; result: { id: string } };
    expect(createRes.ok).toBe(true);
    const matterId = createRes.result.id;

    // Upload a .docx into the matter and download it back
    const docx = buildDocx({ blocks: [{ runs: ['Confidentiality lasts 3 years.'] }] });
    const upload = (await (
      await fetch(`${daemon.url}/files/upload?matterId=${encodeURIComponent(matterId)}&name=nda.docx`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}` },
        body: docx,
      })
    ).json()) as { path: string };
    expect(upload.path).toBe(`matters/${matterId}/originals/nda.docx`);

    const dl = await fetch(`${daemon.url}/files/download?path=${encodeURIComponent(upload.path)}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer()).byteLength).toBe(docx.byteLength);

    // Update Practice doc via REST with optimistic lock
    const p1 = (await (await fetch(`${daemon.url}/practice`, { headers: { Authorization: `Bearer ${daemon.token}` } })).json()) as { version: string | null };
    const put = await fetch(`${daemon.url}/practice`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: '# Your Practice\nCap: 12 months.\n', expectedVersion: p1.version }),
    });
    expect(put.status).toBe(200);
  });

  test('streams live run events over authenticated WebSocket RPC', async () => {
    const ws = new WebSocket(daemon.wsUrl);
    const messages: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token: daemon.token }));
      };
      ws.onerror = reject;
      ws.onmessage = ev => {
        const data = JSON.parse(String(ev.data)) as Record<string, unknown>;
        messages.push(data);
        if (data.event === 'auth.ok') {
          ws.send(JSON.stringify({ id: 't1', method: 'threads.create', params: { title: 'Live Thread' } }));
        } else if (data.id === 't1' && data.ok) {
          const threadId = (data.result as { id: string }).id;
          ws.send(JSON.stringify({ id: 'r1', method: 'runs.start', params: { threadId, message: 'Review NDA' } }));
        } else if (data.event === 'run.finished') {
          resolve();
        }
      };
    });

    ws.close();
    expect(messages.some(m => m.event === 'run.finished')).toBe(true);
    expect(
      messages.some(m => m.event === 'run.event' && (m.payload as { event?: { text?: string } }).event?.text === 'Reviewed NDA cleanly.'),
    ).toBe(true);
  });

  test('H4, H5, H7 regressions: persisted providers survive restart and connectors.toggle persists', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'counsel-v2-home-'));
    const env = { COUNSEL_OS_HOME: homeDir };
    const secrets = memoryStore();
    const d1 = await startDaemon({ workspaceRoot: root, secrets, env });
    try {
      const headers = { Authorization: `Bearer ${d1.token}`, 'Content-Type': 'application/json' };
      const cfgRes = (await (
        await fetch(`${d1.url}/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: 'p1',
            method: 'providers.configure',
            params: { id: 'openai/gpt-5', apiKey: 'sk-test-123', makeDefault: true },
          }),
        })
      ).json()) as { ok: boolean };
      expect(cfgRes.ok).toBe(true);

      const togRes = (await (
        await fetch(`${d1.url}/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: 'c1', method: 'connectors.toggle', params: { id: 'edgar', enabled: false } }),
        })
      ).json()) as { ok: boolean };
      expect(togRes.ok).toBe(true);
    } finally {
      await d1.stop();
    }

    // Restart daemon against same COUNSEL_OS_HOME — provider and connector toggle survive!
    const d2 = await startDaemon({ workspaceRoot: root, secrets, env });
    try {
      expect(d2.engine.router.get('openai/gpt-5')).toBeDefined();
      expect(d2.connectors.isEnabled('edgar')).toBe(false);
    } finally {
      await d2.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
