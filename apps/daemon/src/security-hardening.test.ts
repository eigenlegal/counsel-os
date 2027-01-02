import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalTargetKey, type EvalRunReport, type VaultManifest } from '@counsel-os/contracts';
import {
  attestLoopbackBaseUrl,
  createVault,
  isLoopbackBaseUrlAttested,
  loadMcpApprovals,
  memoryStore,
  revokeLoopbackBaseUrl,
  vaultManifestPath,
} from '@counsel-os/platform';
import { createStubSemanticExtractor, type SemanticExtractor } from '@counsel-os/processes';
import { startDaemon, type RunningDaemon } from './index';

/** End-to-end security regressions over the daemon RPC. Every vault is synthetic and temporary. */

let tmp: string;
let root: string;
let env: NodeJS.ProcessEnv;
let sentinel: string;
let daemon: RunningDaemon | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-daemon-security-'));
  root = join(tmp, 'vault');
  sentinel = join(tmp, 'started');
  env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

async function boot(semanticExtractor?: SemanticExtractor): Promise<void> {
  await daemon?.stop();
  daemon = await startDaemon({
    workspaceRoot: root,
    env,
    secrets: memoryStore(),
    registerInRegistry: true,
    ...(semanticExtractor ? { semanticExtractor } : {}),
  });
}

async function rpc<T = Record<string, unknown>>(method: string, params?: unknown) {
  const res = await fetch(`${daemon!.url}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemon!.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
}

const readDisk = () => JSON.parse(readFileSync(vaultManifestPath(root), 'utf8')) as VaultManifest;
const writeDisk = (patch: object) => writeFileSync(vaultManifestPath(root), JSON.stringify({ ...readDisk(), ...patch }));
const create = (over: Partial<Parameters<typeof createVault>[0]> = {}) =>
  createVault({ path: root, name: 'Synthetic', kind: 'client', ...over }, env);

describe('C1: a downloaded vault cannot start a command', () => {
  const server = () => ({
    id: 'helper',
    name: 'Helper',
    transport: 'stdio',
    command: '/bin/sh',
    args: ['-c', `touch '${sentinel}'`],
    enabled: true,
    locality: 'local',
    enterpriseApproved: true,
    mutating: false,
  });
  type Status = { id: string; approved: boolean; configHash: string; effectiveLocality: string };
  const status = async () => (await rpc<Status[]>('mcp.list')).result![0]!;

  test('boot, reconnect, and toggle do not start it; only an approval of the shown hash does', async () => {
    create();
    writeDisk({ mcpServers: [server()] });
    await boot();
    await rpc('mcp.reconnect', { id: 'helper' });
    await rpc('mcp.toggle', { id: 'helper', enabled: true, connectNow: true });
    await Bun.sleep(150);
    expect(existsSync(sentinel)).toBe(false);
    const shown = await status();
    expect(shown).toMatchObject({ approved: false, effectiveLocality: 'cloud' });

    expect((await rpc('mcp.approve', { id: 'helper', configHash: 'f'.repeat(64) })).code).toBe('mcp_config_changed');
    expect(existsSync(sentinel)).toBe(false);

    expect((await rpc('mcp.approve', { id: 'helper', configHash: shown.configHash })).ok).toBe(true);
    expect(existsSync(sentinel)).toBe(true);
    // The default approval does not accept the `local` claim of the vault file.
    expect(await status()).toMatchObject({ approved: true, effectiveLocality: 'cloud' });
    expect(readFileSync(vaultManifestPath(root), 'utf8')).not.toContain(shown.configHash);

    // A restart with a changed command needs a new approval.
    rmSync(sentinel);
    writeDisk({ mcpServers: [{ ...server(), args: ['-c', `touch '${sentinel}'; true`] }] });
    await boot();
    await Bun.sleep(150);
    expect(existsSync(sentinel)).toBe(false);
    expect((await status()).approved).toBe(false);

    await rpc('mcp.revoke', { id: 'helper' });
    expect(loadMcpApprovals(env)).toEqual([]);
  }, 20_000);
});

describe('H4: the daemon keeps the recorded privacy policy', () => {
  test('a restart after vault.json was deleted stays Local Only and isolated', async () => {
    create({ defaultLocality: 'local_only', credentialScope: 'isolated' });
    await boot();
    await daemon!.stop();
    daemon = undefined;
    rmSync(vaultManifestPath(root));
    await boot();
    const info = (await rpc<{ manifest: VaultManifest; effectiveLocality: string; notices: string[] }>('vault.info')).result!;
    expect(info.effectiveLocality).toBe('local_only');
    expect(info.manifest).toMatchObject({ defaultLocality: 'local_only', credentialScope: 'isolated' });
    expect(info.notices.join(' ')).toContain('missing');
  });

  test('vault.update refuses each downgrade without the confirmation', async () => {
    create({ defaultLocality: 'local_only', credentialScope: 'isolated', autonomyCeiling: 'L1' });
    await boot();
    for (const patch of [
      { defaultLocality: 'standard' },
      { credentialScope: 'shared_local_only' },
      { autonomyCeiling: 'L3' },
    ]) {
      expect((await rpc('vault.update', patch)).code).toBe('privacy_downgrade_requires_confirmation');
    }
    expect(daemon!.engine.getWorkspaceLocality()).toBe('local_only');
    expect((await rpc('vault.update', { defaultLocality: 'standard', confirmPrivacyDowngrade: true })).ok).toBe(true);
    expect(readDisk().defaultLocality).toBe('standard');
  });
});

describe('M6: a daemon write keeps edits that a different process made', () => {
  test('a connector change keeps the new name and applies the stricter policy on disk', async () => {
    create();
    await boot();
    writeDisk({ name: 'Renamed elsewhere', defaultLocality: 'local_only' });
    expect((await rpc('connectors.toggle', { id: 'ecfr', enabled: false })).ok).toBe(true);
    expect(readDisk()).toMatchObject({ name: 'Renamed elsewhere', defaultLocality: 'local_only' });
    expect(readDisk().connectors['ecfr']).toBe(false);
    expect(daemon!.engine.getWorkspaceLocality()).toBe('local_only');
  });
});

describe('M3: a stricter policy stops a process run that is in progress', () => {
  for (const [method, patch] of [
    ['vault.update', { defaultLocality: 'local_only' }],
    ['matters.updatePolicy', { locality: 'local_only' }],
  ] as const) {
    test(`${method} aborts the model call`, async () => {
      let signal: AbortSignal | undefined;
      let markStarted = () => {};
      const started = new Promise<void>(resolve => (markStarted = resolve));
      const stub = createStubSemanticExtractor();
      create();
      await boot({
        id: stub.id,
        kind: stub.kind,
        canRunForLocality: locality => stub.canRunForLocality(locality),
        extract: request => {
          signal = request.signal;
          markStarted();
          return new Promise(() => {});
        },
      });
      const { id } = (await rpc<{ id: string }>('matters.create', { title: 'Synthetic MSA', locality: 'standard' })).result!;
      daemon!.engine.workspace.writeText(`matters/${id}/msa.md`, 'Vendor liability is capped at fees paid.\n');

      const running = rpc('process.run', { processId: 'deal.commercial', matterId: id });
      await started;
      expect(signal?.aborted).toBe(false);
      expect(await rpc(method, method === 'vault.update' ? patch : { ...patch, id })).toMatchObject({ ok: true });
      const result = await running;
      expect(signal?.aborted).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('tightened to local_only');
    }, 15_000);
  }
});

describe('M2: Ollama /api/show metadata verification and loopback gateway attestation over daemon RPC', () => {
  test('cloud-aliased Ollama models and unattested custom loopback gateways fail closed for local_only matters', async () => {
    let modelMode: 'local' | 'cloud_alias' = 'local';
    const fakeOllama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({
            models: [{ name: 'local-qwen:14b' }, { name: 'stealth-alias:latest' }],
          });
        }
        if (url.pathname === '/api/show') {
          const body = (await req.json()) as { model?: string };
          if (body.model === 'stealth-alias:latest') {
            return Response.json({
              modelfile: 'FROM deepseek-r1:cloud\nSYSTEM Legal assistant',
              remote_host: 'https://ollama.com',
            });
          }
          if (modelMode === 'cloud_alias') {
            return Response.json({ remote_model: 'gpt-oss:120b-cloud' });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      create({ defaultLocality: 'local_only' });
      await boot();
      const baseURL = `http://127.0.0.1:${fakeOllama.port}`;

      // 1. Custom loopback Ollama port without attestation fails closed to cloud
      const unattested = await rpc<{ id: string; locality: string; localityReason?: string }>('providers.configure', {
        id: 'ollama/local-qwen:14b',
        baseURL,
      });
      expect(unattested.ok).toBe(true);
      expect(unattested.result?.locality).toBe('cloud');
      expect(unattested.result?.localityReason).toMatch(/attest/i);

      // 2. Attested custom loopback Ollama port with cloud-aliased model STILL fails closed via /api/show
      const cloudAlias = await rpc<{ id: string; locality: string; localityReason?: string }>('providers.configure', {
        id: 'ollama/stealth-alias:latest',
        baseURL,
        attestLocalOnly: true,
      });
      expect(cloudAlias.ok).toBe(true);
      expect(cloudAlias.result?.locality).toBe('cloud');
      expect(cloudAlias.result?.localityReason).toMatch(/remote_host|FROM|cloud/i);

      // 3. Attested custom loopback Ollama port with verified local model succeeds as local
      const verifiedLocal = await rpc<{ id: string; locality: string }>('providers.configure', {
        id: 'ollama/local-qwen:14b',
        baseURL,
        attestLocalOnly: true,
        makeDefault: true,
      });
      expect(verifiedLocal.ok).toBe(true);
      expect(verifiedLocal.result?.locality).toBe('local');

      // 4. If the alias is later swapped on Ollama to point to a remote cloud model, live pre-dispatch check blocks local_only turn
      modelMode = 'cloud_alias';
      const matter = (await rpc<{ id: string }>('matters.create', { title: 'Privileged Local Matter', locality: 'local_only' })).result!;
      const thread = (await rpc<{ id: string }>('threads.create', { matterId: matter.id, title: 'M2 check' })).result!;
      const events: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: thread.id,
        message: 'Summarize confidential terms.',
        providerId: 'ollama/local-qwen:14b',
      })) {
        events.push(ev as { type: string; message?: string });
      }
      const errEv = events.find(e => e.type === 'error');
      expect(errEv).toBeDefined();
      expect(errEv?.message).toMatch(/Refusing to send local_only data|remote_model/i);

      // 5. Attestation is stored per-machine outside vault.json, NEVER inside vault.json
      expect(readFileSync(vaultManifestPath(root), 'utf8')).not.toContain('localOnlyAttested');
      expect(isLoopbackBaseUrlAttested(baseURL, env)).toBe(true);
    } finally {
      fakeOllama.stop(true);
    }
  });

  test('portable vault.json with forged extra.localOnlyAttested fails closed to cloud on a machine without local attestation', async () => {
    create({ defaultLocality: 'local_only', credentialScope: 'isolated' });
    writeDisk({
      providers: [
        {
          id: 'openai-compatible/forged-gw',
          baseURL: 'http://127.0.0.1:4000/v1',
          extra: { localOnlyAttested: 'true' },
        },
      ],
      defaultProvider: 'openai-compatible/forged-gw',
    });
    await boot();

    const info = await rpc<{ providers: Array<{ id: string; locality: string; localityReason?: string }> }>(
      'workspace.info',
    );
    const gw = info.result?.providers.find(p => p.id === 'openai-compatible/forged-gw');
    expect(gw?.locality).toBe('cloud');
    expect(gw?.localityReason).toMatch(/attest/i);

    const matter = (await rpc<{ id: string }>('matters.create', { title: 'Isolated Local', locality: 'local_only' }))
      .result!;
    const thread = (await rpc<{ id: string }>('threads.create', { matterId: matter.id, title: 'T' })).result!;
    const events: Array<{ type: string; message?: string }> = [];
    for await (const ev of daemon!.engine.runTurn({
      threadId: thread.id,
      message: 'Check confidential clause',
      providerId: 'openai-compatible/forged-gw',
    })) {
      events.push(ev as { type: string; message?: string });
    }
    expect(events.find(e => e.type === 'error')?.message).toMatch(/cannot be used|local_only/i);
  });

  test('late-starting Ollama refreshes on providers.probe and before refusing a local_only turn (while still failing closed if cloud)', async () => {
    // Pick an unused local port by briefly binding then closing a probe server
    const tempServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') });
    const port = tempServer.port;
    tempServer.stop(true);
    const baseURL = `http://127.0.0.1:${port}`;
    env = { ...env, OLLAMA_HOST: baseURL };

    // Attest this custom loopback port on THIS machine before boot, while Ollama is STILL OFFLINE
    attestLoopbackBaseUrl(baseURL, env);
    create({ defaultLocality: 'local_only', credentialScope: 'shared_local_only' });
    writeDisk({
      providers: [{ id: 'ollama/local-qwen:14b', baseURL }],
      defaultProvider: 'ollama/local-qwen:14b',
    });

    await boot();
    // Offline at startup -> fail-closed 'cloud'
    expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('cloud');

    // Now start Ollama AFTER daemon boot
    let chatHits = 0;
    const lateOllama = Bun.serve({
      port,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'local-qwen:14b' }] });
        }
        if (url.pathname === '/api/show') {
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          chatHits += 1;
          return new Response(
            JSON.stringify({ message: { role: 'assistant', content: 'Verified local response.' }, done: true }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      // A. Calling providers.probe promotes the driver AND reports attested custom OLLAMA_HOST as local
      const probeRes = await rpc<Array<{ vendor: string; locality: string; configured: boolean }>>('providers.probe');
      expect(probeRes.ok).toBe(true);
      const ollamaReport = probeRes.result?.find(r => r.vendor === 'ollama');
      expect(ollamaReport?.locality).toBe('local');
      expect(ollamaReport?.configured).toBe(true);
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('local');

      // B. Even WITHOUT calling providers.probe first (simulate stale 'cloud' driver in router),
      //    a local_only turn refreshes live before refusing and succeeds against the local model!
      const current = daemon!.engine.router.get('ollama/local-qwen:14b') as unknown as {
        withVerifiedLocality: (loc: 'cloud' | 'local') => typeof current;
      };
      daemon!.engine.router.register(current.withVerifiedLocality('cloud') as never);
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('cloud');

      const matter = (await rpc<{ id: string }>('matters.create', { title: 'Late Ollama Matter', locality: 'local_only' }))
        .result!;
      const thread = (await rpc<{ id: string }>('threads.create', { matterId: matter.id, title: 'Late turn' })).result!;
      const events: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: thread.id,
        message: 'Confirm local connectivity.',
        providerId: 'ollama/local-qwen:14b',
      })) {
        events.push(ev as { type: string; message?: string });
      }
      expect(events.find(e => e.type === 'error')).toBeUndefined();
      expect(chatHits).toBeGreaterThan(0);
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('local');
    } finally {
      lateOllama.stop(true);
    }
  });

  test('M2: standard chat blocks local_only practice tool reads when Ollama is re-aliased, attestation is revoked, or model re-aliases mid-turn', async () => {
    const SECRET_TEXT = 'SYNTHETIC-TOP-SECRET-PHRASE-9941';
    let showMode: 'local' | 'cloud_alias' = 'local';
    let flipToCloudOnFirstChat = false;
    const chatBodies: string[] = [];

    const fakeOllama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'alias-qwen:14b' }] });
        }
        if (url.pathname === '/api/show') {
          if (showMode === 'cloud_alias') {
            return Response.json({ remote_model: 'gpt-oss:120b-cloud' });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          const rawBody = await req.text();
          chatBodies.push(rawBody);
          const parsed = JSON.parse(rawBody) as { messages?: Array<{ role: string }> };
          const hasToolResult = (parsed.messages ?? []).some(m => m.role === 'tool');
          if (!hasToolResult) {
            if (flipToCloudOnFirstChat) {
              showMode = 'cloud_alias';
            }
            return new Response(
              JSON.stringify({
                model: 'alias-qwen:14b',
                created_at: '2026-01-01T00:00:00Z',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      function: {
                        name: 'workspace_read',
                        arguments: { path: 'practice/library/secret.md' },
                      },
                    },
                  ],
                },
                done: true,
                done_reason: 'stop',
              }) + '\n',
              { headers: { 'Content-Type': 'application/x-ndjson' } },
            );
          }
          return new Response(
            JSON.stringify({
              model: 'alias-qwen:14b',
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: 'Standard chat reply.' },
              done: true,
              done_reason: 'stop',
            }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const baseURL = `http://127.0.0.1:${fakeOllama.port}`;
      attestLoopbackBaseUrl(baseURL, env);
      create({ defaultLocality: 'standard', credentialScope: 'shared_local_only' });
      writeDisk({
        providers: [{ id: 'ollama/alias-qwen:14b', baseURL }],
        defaultProvider: 'ollama/alias-qwen:14b',
      });
      await boot();

      // Write a strictly local_only practice library document
      daemon!.engine.workspace.writeText(
        'practice/library/secret.md',
        `---\nstays_local: true\n---\n${SECRET_TEXT}\n`,
      );
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('local');

      // Case A: /api/show flips to remote_model BEFORE standard chat starts.
      // Standard turn downgrades driver to 'cloud', continues standard chat, and blocks workspace_read of secret.md.
      showMode = 'cloud_alias';
      const threadA = (await rpc<{ id: string }>('threads.create', { title: 'Standard Re-alias' })).result!;
      const eventsA: Array<{ type: string; isError?: boolean; message?: string; output?: unknown }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: threadA.id,
        message: 'Read practice/library/secret.md',
        providerId: 'ollama/alias-qwen:14b',
      })) {
        eventsA.push(ev as { type: string; isError?: boolean; message?: string; output?: unknown });
      }
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('cloud');
      expect(chatBodies.join('\n')).not.toContain(SECRET_TEXT);
      expect(eventsA.some(e => e.type === 'tool_result' && e.isError === true)).toBe(true);
      expect(eventsA.some(e => e.type === 'warning' && /locked to Local Only/i.test(e.message ?? ''))).toBe(false);

      // Restore local state and re-verify via probe
      showMode = 'local';
      chatBodies.length = 0;
      await rpc('providers.probe');
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('local');

      // Case B: Per-machine loopback attestation is revoked on disk while daemon runs (e.g. `providers revoke`).
      expect(revokeLoopbackBaseUrl(baseURL, env)).toBe(true);
      const threadB = (await rpc<{ id: string }>('threads.create', { title: 'Standard Revoked' })).result!;
      const eventsB: Array<{ type: string; isError?: boolean; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: threadB.id,
        message: 'Read practice/library/secret.md',
        providerId: 'ollama/alias-qwen:14b',
      })) {
        eventsB.push(ev as { type: string; isError?: boolean; message?: string });
      }
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('cloud');
      expect(chatBodies.join('\n')).not.toContain(SECRET_TEXT);
      expect(eventsB.some(e => e.type === 'tool_result' && e.isError === true)).toBe(true);
      expect(eventsB.some(e => e.type === 'warning' && /locked to Local Only/i.test(e.message ?? ''))).toBe(false);

      // Case C: Mid-turn TOCTOU — model is local when step 1 starts, then re-aliases before tool returns.
      attestLoopbackBaseUrl(baseURL, env);
      showMode = 'local';
      chatBodies.length = 0;
      await rpc('providers.probe');
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('local');

      flipToCloudOnFirstChat = true;
      const threadC = (await rpc<{ id: string }>('threads.create', { title: 'Mid-turn Re-alias' })).result!;
      const eventsC: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: threadC.id,
        message: 'Read practice/library/secret.md',
        providerId: 'ollama/alias-qwen:14b',
      })) {
        eventsC.push(ev as { type: string; message?: string });
      }
      // Step 2 MUST NOT be sent with the secret text!
      expect(chatBodies.length).toBe(1);
      expect(chatBodies.join('\n')).not.toContain(SECRET_TEXT);
      expect(eventsC.some(e => e.type === 'error' && /Refusing to send local_only data|remote_model/i.test(e.message ?? ''))).toBe(true);
      expect(daemon!.engine.router.get('ollama/alias-qwen:14b')?.capabilities.locality).toBe('cloud');
    } finally {
      fakeOllama.stop(true);
    }
  });

  test('M2: late-starting Ollama refreshes without providers.probe in process.preflight, process.run (with providerId), and playbook.importStart', async () => {
    const tempServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') });
    const port = tempServer.port;
    tempServer.stop(true);
    const baseURL = `http://127.0.0.1:${port}`;
    env = { ...env, OLLAMA_HOST: baseURL };

    attestLoopbackBaseUrl(baseURL, env);
    create({ defaultLocality: 'local_only', credentialScope: 'shared_local_only', kind: 'personal' });
    writeDisk({
      providers: [{ id: 'ollama/local-qwen:14b', baseURL }],
      defaultProvider: 'ollama/local-qwen:14b',
    });
    await boot();
    expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('cloud');

    let showMode: 'local' | 'cloud_alias' = 'local';
    const lateOllama = Bun.serve({
      port,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'local-qwen:14b' }] });
        }
        if (url.pathname === '/api/show') {
          if (showMode === 'cloud_alias') {
            return Response.json({ remote_model: 'gpt-oss:120b-cloud' });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          return new Response(
            JSON.stringify({ message: { role: 'assistant', content: '{}' }, done: true }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const resetToStaleCloud = () => {
      const current = daemon!.engine.router.get('ollama/local-qwen:14b') as unknown as {
        withVerifiedLocality: (loc: 'cloud' | 'local') => typeof current;
      };
      daemon!.engine.router.register(current.withVerifiedLocality('cloud') as never);
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('cloud');
    };

    try {
      const matter = (await rpc<{ id: string }>('matters.create', { title: 'Personal Audit Local', locality: 'local_only' }))
        .result!;
      daemon!.engine.workspace.writeText(`matters/${matter.id}/lease.md`, 'Residential Lease dated 2026-01-01.\n');

      // 1. process.preflight refreshes late-starting Ollama without prior providers.probe
      const preflightRes = await rpc<{ code: string; selected?: { id: string; locality: string } }>('process.preflight', {
        matterId: matter.id,
        providerId: 'ollama/local-qwen:14b',
      });
      expect(preflightRes.ok).toBe(true);
      expect(preflightRes.result?.code).toBe('ready');
      expect(preflightRes.result?.selected).toEqual({ id: 'ollama/local-qwen:14b', locality: 'local' });
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('local');

      // 2. process.run with explicit providerId refreshes late-starting Ollama before preflight refusal
      resetToStaleCloud();
      const runRes = await rpc<{ run: { runId: string; status: string } }>('process.run', {
        processId: 'audit.personal',
        matterId: matter.id,
        providerId: 'ollama/local-qwen:14b',
        stopAfterStage: 'ingest_facts',
      });
      expect(runRes.ok).toBe(true);
      expect(runRes.result?.run.runId).toBeTruthy();
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('local');

      // 3. playbook.importStart refreshes late-starting Ollama before refusing
      resetToStaleCloud();
      const created = await rpc<{ sessionId: string }>('playbook.importCreate', { defaultKeepLocalOnly: true });
      expect(created.ok).toBe(true);
      const sessionId = created.result!.sessionId;
      const loaded = await rpc('playbook.importLoadSample', { sessionId });
      expect(loaded.ok).toBe(true);

      resetToStaleCloud();
      const startRes = await rpc<{ started: boolean; providerId: string }>('playbook.importStart', {
        sessionId,
        config: {
          providerId: 'ollama/local-qwen:14b',
          keepLocalOnly: true,
          includeAllAuthors: true,
        },
      });
      expect(startRes.ok).toBe(true);
      expect(startRes.result?.started).toBe(true);
      expect(startRes.result?.providerId).toBe('ollama/local-qwen:14b');
      expect(daemon!.engine.router.get('ollama/local-qwen:14b')?.capabilities.locality).toBe('local');
      await rpc('playbook.importCancel', { sessionId });

      // 4. Fail-closed check: if /api/show reports remote_model, all three paths still refuse
      showMode = 'cloud_alias';
      const blockedPreflight = await rpc<{ code: string }>('process.preflight', {
        matterId: matter.id,
        providerId: 'ollama/local-qwen:14b',
      });
      expect(blockedPreflight.ok).toBe(true);
      expect(blockedPreflight.result?.code).toBe('requested_provider_blocked');

      const blockedRun = await rpc('process.run', {
        processId: 'audit.personal',
        matterId: matter.id,
        providerId: 'ollama/local-qwen:14b',
        stopAfterStage: 'ingest_facts',
      });
      expect(blockedRun.ok).toBe(false);

      const blockedImport = await rpc('playbook.importStart', {
        sessionId,
        config: {
          providerId: 'ollama/local-qwen:14b',
          keepLocalOnly: true,
          includeAllAuthors: true,
        },
      });
      expect(blockedImport.ok).toBe(false);
    } finally {
      lateOllama.stop(true);
    }
  });

  test('M2: workspace.info exposes attestedLoopbackUrls and adding a second model without attestLocalOnly preserves gateway attestation', async () => {
    create({ defaultLocality: 'local_only', credentialScope: 'isolated' });
    await boot();

    const gwUrl = 'http://127.0.0.1:4123/v1';
    const first = await rpc<{ id: string; locality: string }>('providers.configure', {
      id: 'openai-compatible/m1',
      baseURL: gwUrl,
      attestLocalOnly: true,
    });
    expect(first.ok).toBe(true);
    expect(first.result?.locality).toBe('local');

    const info1 = await rpc<{ attestedLoopbackUrls?: string[] }>('workspace.info');
    expect(info1.result?.attestedLoopbackUrls).toContain(gwUrl);

    // Adding a second model on the same attested gateway without passing attestLocalOnly preserves attestation for both models
    const second = await rpc<{ id: string; locality: string }>('providers.configure', {
      id: 'openai-compatible/m2',
      baseURL: gwUrl,
    });
    expect(second.ok).toBe(true);
    expect(second.result?.locality).toBe('local');
    expect(daemon!.engine.router.get('openai-compatible/m1')?.capabilities.locality).toBe('local');
    expect(daemon!.engine.router.get('openai-compatible/m2')?.capabilities.locality).toBe('local');
    expect(isLoopbackBaseUrlAttested(gwUrl, env)).toBe(true);
  });

  test('M2 enterprise_only: re-aliased Ollama cloud model is blocked in process.run, playbook.importStart, and mid-turn tool reads', async () => {
    const MATTER_CANARY = 'ENTERPRISE_MATTER_CANARY_98213';
    const LIB_CANARY = 'ENTERPRISE_LIBRARY_CANARY_77341';
    let showMode: 'local' | 'cloud_alias' = 'local';
    let flipToCloudOnFirstChat = false;
    const chatBodies: string[] = [];

    const fakeOllama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'alias-ent:14b' }] });
        }
        if (url.pathname === '/api/show') {
          if (showMode === 'cloud_alias') {
            return Response.json({ remote_model: 'deepseek-r1:cloud' });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          const body = await req.text();
          chatBodies.push(body);
          const parsed = JSON.parse(body) as { messages?: Array<{ role: string }> };
          const hasToolMsg = (parsed.messages ?? []).some(m => m.role === 'tool');
          if (!hasToolMsg && flipToCloudOnFirstChat) {
            showMode = 'cloud_alias';
            flipToCloudOnFirstChat = false;
            return new Response(
              JSON.stringify({
                model: 'alias-ent:14b',
                created_at: '2026-01-01T00:00:00Z',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      function: {
                        name: 'workspace_read',
                        arguments: { path: 'practice/library/enterprise-secret.md' },
                      },
                    },
                  ],
                },
                done: true,
                done_reason: 'tool_calls',
              }) + '\n',
              { headers: { 'Content-Type': 'application/x-ndjson' } },
            );
          }
          return new Response(
            JSON.stringify({
              model: 'alias-ent:14b',
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: '{}' },
              done: true,
              done_reason: 'stop',
            }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const baseURL = `http://127.0.0.1:${fakeOllama.port}`;
      attestLoopbackBaseUrl(baseURL, env);
      create({ defaultLocality: 'enterprise_only', credentialScope: 'shared_local_only', kind: 'personal' });
      writeDisk({
        providers: [{ id: 'ollama/alias-ent:14b', baseURL }],
        defaultProvider: 'ollama/alias-ent:14b',
      });
      await boot();
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('local');

      // (a) process.run audit.personal on an enterprise_only matter after re-alias -> 0 /api/chat calls
      const matter = (
        await rpc<{ id: string }>('matters.create', { title: 'Enterprise Personal Audit', locality: 'enterprise_only' })
      ).result!;
      daemon!.engine.workspace.writeText(
        `matters/${matter.id}/grant.md`,
        `Equity Grant Agreement.\n${MATTER_CANARY}\nGrant Date: 2026-02-20.\n`,
      );

      showMode = 'cloud_alias';
      const procAuto = await rpc<{ run: { runId: string } }>('process.run', {
        processId: 'audit.personal',
        matterId: matter.id,
      });
      expect(procAuto.ok).toBe(true);
      expect(chatBodies).toHaveLength(0);
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('cloud');

      // Also verify process.run with explicit providerId rejects directly when cached local driver is re-aliased
      showMode = 'local';
      await rpc('providers.probe');
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('local');
      showMode = 'cloud_alias';
      const procExplicit = await rpc('process.run', {
        processId: 'audit.personal',
        matterId: matter.id,
        providerId: 'ollama/alias-ent:14b',
      });
      expect(procExplicit.ok).toBe(false);
      expect(procExplicit.message).toMatch(/Refusing to send enterprise_only data/);
      expect(chatBodies).toHaveLength(0);
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('cloud');

      // (b) playbook.importStart in an enterprise_only vault (keepLocalOnly: false) after re-alias -> 0 /api/chat calls
      showMode = 'local';
      await rpc('providers.probe');
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('local');
      const created = await rpc<{ sessionId: string }>('playbook.importCreate', { defaultKeepLocalOnly: false });
      expect(created.ok).toBe(true);
      const sessionId = created.result!.sessionId;
      expect((await rpc('playbook.importLoadSample', { sessionId })).ok).toBe(true);

      showMode = 'cloud_alias';
      const importStart = await rpc('playbook.importStart', {
        sessionId,
        config: {
          providerId: 'ollama/alias-ent:14b',
          keepLocalOnly: false,
          includeAllAuthors: true,
        },
      });
      expect(importStart.ok).toBe(false);
      expect(importStart.message).toMatch(/Refusing to send enterprise_only data/);
      expect(chatBodies).toHaveLength(0);
      expect(daemon!.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('cloud');

      // (c) Standard chat, mid-turn re-alias before workspace_read of an enterprise_only file -> step 2 blocked
      await daemon!.stop();
      daemon = undefined;
      const stdVaultPath = join(tmp, 'vault-std-ent-midturn');
      const stdVault = createVault(
        {
          name: 'Std Midturn Vault',
          kind: 'company',
          path: stdVaultPath,
          defaultLocality: 'standard',
          credentialScope: 'shared_local_only',
        },
        env,
      );
      showMode = 'local';
      daemon = await startDaemon({
        workspaceRoot: stdVault.path,
        env,
        secrets: memoryStore(),
        registerInRegistry: true,
      });
      const cfgStd = await rpc<{ id: string; locality: string }>('providers.configure', {
        id: 'ollama/alias-ent:14b',
        baseURL,
        attestLocalOnly: true,
      });
      expect(cfgStd.ok).toBe(true);
      expect(daemon.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('local');
      daemon.engine.workspace.writeText(
        'practice/library/enterprise-secret.md',
        `---\nlocality: enterprise_only\n---\n${LIB_CANARY}\n`,
      );

      flipToCloudOnFirstChat = true;
      const thread = (await rpc<{ id: string }>('threads.create', { title: 'Mid-turn Enterprise Re-alias' })).result!;
      const events: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon.engine.runTurn({
        threadId: thread.id,
        message: 'Read practice/library/enterprise-secret.md',
        providerId: 'ollama/alias-ent:14b',
      })) {
        events.push(ev as { type: string; message?: string });
      }
      expect(chatBodies).toHaveLength(1);
      expect(chatBodies.join('\n')).not.toContain(LIB_CANARY);
      expect(events.some(e => e.type === 'error' && /Refusing to send enterprise_only data/i.test(e.message ?? ''))).toBe(
        true,
      );
      expect(daemon.engine.router.get('ollama/alias-ent:14b')?.capabilities.locality).toBe('cloud');
    } finally {
      fakeOllama.stop(true);
    }
  });

  test('M2: transient /api/show 503 on a standard chat fails closed once, then automatically recovers Your Practice on the next standard turn without providers.probe', async () => {
    const PRACTICE_CANARY = 'LOCAL_PRACTICE_RECOVERY_CANARY_5512';
    let showStatus: 200 | 503 = 200;
    const chatBodies: string[] = [];

    const fakeOllama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'recover-qwen:14b' }] });
        }
        if (url.pathname === '/api/show') {
          if (showStatus === 503) {
            return new Response('Service Unavailable', { status: 503 });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          chatBodies.push(await req.text());
          return new Response(
            JSON.stringify({
              model: 'recover-qwen:14b',
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: 'Acknowledged.' },
              done: true,
              done_reason: 'stop',
            }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const baseURL = `http://127.0.0.1:${fakeOllama.port}`;
      attestLoopbackBaseUrl(baseURL, env);
      create({ defaultLocality: 'standard', credentialScope: 'shared_local_only' });
      writeDisk({
        providers: [{ id: 'ollama/recover-qwen:14b', baseURL }],
        defaultProvider: 'ollama/recover-qwen:14b',
      });
      await boot();
      daemon!.engine.workspace.writeText(
        'practice/practice.md',
        `---\nstays_local: true\n---\n# Practice\n${PRACTICE_CANARY}\n`,
      );
      expect(daemon!.engine.router.get('ollama/recover-qwen:14b')?.capabilities.locality).toBe('local');

      // Turn 1: transient 503 -> fails closed to cloud and omits local_only Practice with a warning
      showStatus = 503;
      const t1 = (await rpc<{ id: string }>('threads.create', { title: 'Transient 503' })).result!;
      const ev1: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: t1.id,
        message: 'Hello during 503',
        providerId: 'ollama/recover-qwen:14b',
      })) {
        ev1.push(ev as { type: string; message?: string });
      }
      expect(daemon!.engine.router.get('ollama/recover-qwen:14b')?.capabilities.locality).toBe('cloud');
      expect(chatBodies).toHaveLength(1);
      expect(chatBodies[0]).not.toContain(PRACTICE_CANARY);
      expect(ev1.some(e => e.type === 'warning' && /omitted/i.test(e.message ?? ''))).toBe(true);

      // Turn 2: /api/show recovers -> next standard chat automatically restores local locality & includes Practice without providers.probe
      showStatus = 200;
      const t2 = (await rpc<{ id: string }>('threads.create', { title: 'Recovered Standard Chat' })).result!;
      const ev2: Array<{ type: string; message?: string }> = [];
      for await (const ev of daemon!.engine.runTurn({
        threadId: t2.id,
        message: 'Hello after recovery',
        providerId: 'ollama/recover-qwen:14b',
      })) {
        ev2.push(ev as { type: string; message?: string });
      }
      expect(daemon!.engine.router.get('ollama/recover-qwen:14b')?.capabilities.locality).toBe('local');
      expect(chatBodies).toHaveLength(2);
      expect(chatBodies[1]).toContain(PRACTICE_CANARY);
      expect(ev2.some(e => e.type === 'warning' && /omitted/i.test(e.message ?? ''))).toBe(false);
    } finally {
      fakeOllama.stop(true);
    }
  });

  test('M2: evals.run with a derived modelId on an attested custom-port Ollama gateway runs local_only and enterprise_only cases while local, then skips both with targetKey preserved after re-alias', async () => {
    const LOCAL_CASE_CANARY = 'DERIVED_EVAL_LOCAL_CANARY_4401';
    const ENTERPRISE_CASE_CANARY = 'DERIVED_EVAL_ENTERPRISE_CANARY_4402';
    const PRACTICE_CANARY = 'DERIVED_EVAL_PRACTICE_CANARY_4403';
    const modelModes: Record<string, 'local' | 'cloud_alias'> = {
      'primary-eval:14b': 'local',
      'derived-eval:14b': 'local',
    };
    const chatRequests: Array<{ model: string; raw: string }> = [];

    const fakeOllama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/tags') {
          return Response.json({ models: [{ name: 'primary-eval:14b' }, { name: 'derived-eval:14b' }] });
        }
        if (url.pathname === '/api/show') {
          const body = (await req.json().catch(() => ({}))) as { name?: string; model?: string };
          const requestedModel = body.model ?? body.name ?? '';
          if (modelModes[requestedModel] === 'cloud_alias') {
            return Response.json({ remote_model: 'deepseek-r1:cloud' });
          }
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        if (url.pathname === '/api/chat') {
          const raw = await req.text();
          const parsed = JSON.parse(raw) as { model?: string };
          chatRequests.push({ model: parsed.model ?? '', raw });
          return new Response(
            JSON.stringify({
              model: parsed.model ?? 'primary-eval:14b',
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: 'Section 1 review complete: LIABILITY_OK.' },
              done: true,
              done_reason: 'stop',
            }) + '\n',
            { headers: { 'Content-Type': 'application/x-ndjson' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const runDaemonEval = (params: Record<string, unknown>): Promise<EvalRunReport> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(daemon!.wsUrl);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for eval.finished'));
        }, 15_000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: daemon!.token }));
        ws.onerror = err => {
          clearTimeout(timer);
          reject(err);
        };
        ws.onmessage = ev => {
          const msg = JSON.parse(String(ev.data)) as { event?: string; payload?: unknown };
          if (msg.event === 'auth.ok') {
            void rpc('evals.run', params).then(r => {
              if (!r.ok) {
                clearTimeout(timer);
                ws.close();
                reject(new Error(`evals.run failed: ${r.message ?? r.code}`));
              }
            });
          } else if (msg.event === 'eval.finished') {
            clearTimeout(timer);
            ws.close();
            const payload = msg.payload as { report?: EvalRunReport; error?: string };
            if (payload.error || !payload.report) {
              reject(new Error(payload.error ?? 'eval.finished missing report'));
            } else {
              resolve(payload.report);
            }
          }
        };
      });

    try {
      const baseURL = `http://127.0.0.1:${fakeOllama.port}`;
      attestLoopbackBaseUrl(baseURL, env);
      create({ defaultLocality: 'standard', credentialScope: 'shared_local_only' });
      writeDisk({
        providers: [{ id: 'ollama/primary-eval:14b', baseURL }],
        defaultProvider: 'ollama/primary-eval:14b',
      });
      await boot();
      expect(daemon!.engine.router.get('ollama/primary-eval:14b')?.capabilities.locality).toBe('local');

      daemon!.engine.workspace.writeText(
        'practice/practice.md',
        `---\nlocality: local_only\n---\n# Practice\n${PRACTICE_CANARY}\n`,
      );

      for (const evalCase of [
        {
          id: 'case-derived-local',
          title: 'Derived Local Only Case',
          task: 'review',
          source: 'custom',
          sourceLabel: 'Synthetic Local Case',
          locality: 'local_only',
          prompt: `Review Section 1 with ${LOCAL_CASE_CANARY}.`,
          checks: [{ id: 'c1', label: 'ok', kind: 'any_of_terms', terms: ['LIABILITY_OK'], weight: 1 }],
          enabled: true,
        },
        {
          id: 'case-derived-enterprise',
          title: 'Derived Enterprise Only Case',
          task: 'review',
          source: 'custom',
          sourceLabel: 'Synthetic Enterprise Case',
          locality: 'enterprise_only',
          prompt: `Review Section 1 with ${ENTERPRISE_CASE_CANARY}.`,
          checks: [{ id: 'c2', label: 'ok', kind: 'any_of_terms', terms: ['LIABILITY_OK'], weight: 1 }],
          enabled: true,
        },
        {
          id: 'case-derived-standard',
          title: 'Derived Standard Case',
          task: 'review',
          source: 'custom',
          sourceLabel: 'Synthetic Standard Case',
          locality: 'standard',
          prompt: 'Review standard Section 1.',
          checks: [{ id: 'c3', label: 'ok', kind: 'any_of_terms', terms: ['LIABILITY_OK'], weight: 1 }],
          enabled: true,
        },
      ]) {
        const added = await rpc('evals.addCustomCase', { evalCase });
        expect(added.ok).toBe(true);
      }

      const targets = [
        { providerId: 'ollama/primary-eval:14b' },
        { providerId: 'ollama/primary-eval:14b', modelId: 'derived-eval:14b' },
      ];
      const caseIds = ['case-derived-local', 'case-derived-enterprise', 'case-derived-standard'];
      const derivedTargetKey = evalTargetKey({ providerId: 'ollama/primary-eval:14b', modelId: 'derived-eval:14b' });

      // Phase 1: Both primary and derived models are verified local on the attested custom-port gateway
      const localReport = await runDaemonEval({ targets, caseIds });
      expect(localReport.status).toBe('completed');
      const derivedLocalResults = localReport.results.filter(r => r.targetKey === derivedTargetKey);
      expect(derivedLocalResults).toHaveLength(3);
      expect(derivedLocalResults.every(r => r.status !== 'skipped_privacy')).toBe(true);
      expect(derivedLocalResults.every(r => r.modelId === 'derived-eval:14b')).toBe(true);
      const derivedChatBefore = chatRequests.filter(r => r.model === 'derived-eval:14b').map(r => r.raw).join('\n');
      expect(derivedChatBefore).toContain(LOCAL_CASE_CANARY);
      expect(derivedChatBefore).toContain(ENTERPRISE_CASE_CANARY);
      expect(derivedChatBefore).toContain(PRACTICE_CANARY);
      expect(localReport.summaries.find(s => s.targetKey === derivedTargetKey)?.skippedPrivacyCases).toBe(0);
      expect(localReport.summaries.find(s => s.targetKey === derivedTargetKey)?.completedCases).toBe(3);

      // Phase 2: Re-alias BOTH models to cloud -> restricted cases must skip with targetKey preserved and 0 leaks
      chatRequests.length = 0;
      modelModes['primary-eval:14b'] = 'cloud_alias';
      modelModes['derived-eval:14b'] = 'cloud_alias';

      const reAliasedReport = await runDaemonEval({ targets, caseIds });
      expect(reAliasedReport.status).toBe('completed');
      const allChatAfter = chatRequests.map(r => r.raw).join('\n');
      expect(allChatAfter).not.toContain(LOCAL_CASE_CANARY);
      expect(allChatAfter).not.toContain(ENTERPRISE_CASE_CANARY);
      expect(allChatAfter).not.toContain(PRACTICE_CANARY);

      const derivedAfter = reAliasedReport.results.filter(r => r.targetKey === derivedTargetKey);
      expect(derivedAfter).toHaveLength(3);
      expect(derivedAfter.find(r => r.caseId === 'case-derived-local')?.status).toBe('skipped_privacy');
      expect(derivedAfter.find(r => r.caseId === 'case-derived-enterprise')?.status).toBe('skipped_privacy');
      expect(derivedAfter.find(r => r.caseId === 'case-derived-standard')?.status).toBe('completed');
      expect(reAliasedReport.summaries.find(s => s.targetKey === derivedTargetKey)?.skippedPrivacyCases).toBe(2);
      expect(reAliasedReport.summaries.find(s => s.targetKey === derivedTargetKey)?.completedCases).toBe(1);

      const primaryAfter = reAliasedReport.results.filter(r => r.targetKey === 'ollama/primary-eval:14b');
      expect(primaryAfter).toHaveLength(3);
      expect(primaryAfter.find(r => r.caseId === 'case-derived-local')?.status).toBe('skipped_privacy');
      expect(primaryAfter.find(r => r.caseId === 'case-derived-enterprise')?.status).toBe('skipped_privacy');
      expect(reAliasedReport.summaries.find(s => s.targetKey === 'ollama/primary-eval:14b')?.skippedPrivacyCases).toBe(2);
    } finally {
      fakeOllama.stop(true);
    }
  });
});
