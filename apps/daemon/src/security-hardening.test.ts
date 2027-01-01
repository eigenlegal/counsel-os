import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultManifest } from '@counsel-os/contracts';
import { createVault, loadMcpApprovals, memoryStore, vaultManifestPath } from '@counsel-os/platform';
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
