import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readZipArchive } from '@counsel-os/documents';

setDefaultTimeout(30_000);

const CLI_ENTRY = join(import.meta.dir, 'index.ts');

function runCliSubprocess(args: string[], env: NodeJS.ProcessEnv) {
  const proc = Bun.spawnSync(['bun', CLI_ENTRY, ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe('CLI sovereign vault commands & --vault flag', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'counsel-cli-vault-'));
    env = {
      ...process.env,
      COUNSEL_OS_HOME: join(tmp, 'home'),
      COUNSEL_OS_SECRETS: 'file',
    };
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('counsel-os vault create, list, --vault docket, and vault export end-to-end', () => {
    const vaultDir = join(tmp, 'acme-vault');
    const created = runCliSubprocess(
      [
        'vault',
        'create',
        'Acme Legal',
        '--path',
        vaultDir,
        '--kind',
        'company',
        '--principal',
        'Acme Corp',
        '--locality',
        'local_only',
        '--autonomy',
        'L2',
        '--credential-scope',
        'isolated',
        '--json',
      ],
      env,
    );
    expect(created.code).toBe(0);
    const createdJson = JSON.parse(created.stdout) as { manifest: { id: string; kind: string; defaultLocality: string } };
    expect(createdJson.manifest.id).toMatch(/^acme-legal-[0-9a-f]{8}$/);
    const vaultId = createdJson.manifest.id;
    expect(createdJson.manifest.kind).toBe('company');
    expect(createdJson.manifest.defaultLocality).toBe('local_only');

    // B4: Refuses to overwrite an existing vault manifest
    const duplicate = runCliSubprocess(['vault', 'create', 'Overwrite Attempt', '--path', vaultDir, '--kind', 'personal'], env);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toMatch(/already exists/i);

    const listed = runCliSubprocess(['vault', 'list', '--json'], env);
    expect(listed.code).toBe(0);
    const reg = JSON.parse(listed.stdout) as { vaults: Array<{ id: string; name: string }> };
    expect(reg.vaults).toHaveLength(1);
    expect(reg.vaults[0]?.id).toBe(vaultId);

    // Run docket referencing the vault by id AND by name
    const docketById = runCliSubprocess(['docket', '--vault', vaultId, '--json'], env);
    expect(docketById.code).toBe(0);
    expect(JSON.parse(docketById.stdout).windowDays).toBe(60);

    const docketByName = runCliSubprocess(['docket', '--vault', 'Acme Legal', '--json'], env);
    expect(docketByName.code).toBe(0);

    // Export sanitized zip via --vault
    const outZip = join(tmp, 'acme-export.zip');
    const exported = runCliSubprocess(['vault', 'export', '--vault', vaultId, '--out', outZip, '--json'], env);
    expect(exported.code).toBe(0);
    expect(existsSync(outZip)).toBe(true);
    const entries = readZipArchive(new Uint8Array(readFileSync(outZip)));
    expect(entries['EXPORT_MANIFEST.json']).toBeDefined();
    expect(entries['vault.json']).toBeDefined();
    expect(Object.keys(entries).some(k => k.includes('state.db'))).toBe(false);

    // Rejects unknown vault and mutually exclusive --vault + --workspace
    expect(runCliSubprocess(['docket', '--vault', 'nonexistent'], env).code).toBe(1);
    expect(runCliSubprocess(['docket', '--vault', vaultId, '--workspace', vaultDir], env).code).toBe(2);
  });

  test('M2: counsel-os providers without --vault respects the active isolated vault instead of unscoped secrets/env', () => {
    const vaultDir = join(tmp, 'active-iso-vault');
    const created = runCliSubprocess(
      ['vault', 'create', 'Active Iso', '--path', vaultDir, '--kind', 'company', '--credential-scope', 'isolated', '--json'],
      env,
    );
    expect(created.code).toBe(0);
    const { manifest } = JSON.parse(created.stdout) as { manifest: { id: string } };

    // Mark vault active in vaults.json and plant global key + shell API key
    const regPath = join(tmp, 'home', 'vaults.json');
    const reg = JSON.parse(readFileSync(regPath, 'utf8')) as Record<string, unknown>;
    reg['activeVaultId'] = manifest.id;
    writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf8');

    const secretsPath = join(tmp, 'home', 'secrets.json');
    writeFileSync(secretsPath, JSON.stringify({ version: 1, keys: { openai: 'sk-global-unscoped-key' } }, null, 2), 'utf8');

    const envWithKeys: NodeJS.ProcessEnv = {
      ...env,
      OPENAI_API_KEY: 'sk-shell-key',
      GOOGLE_GENERATIVE_AI_API_KEY: 'gm-shell-key',
    };
    const res = runCliSubprocess(['providers', '--json'], envWithKeys);
    expect(res.code).toBe(0);
    const reports = JSON.parse(res.stdout) as Array<{ vendor: string; configured: boolean }>;
    expect(reports.find(r => r.vendor === 'openai')?.configured).toBe(false);
    expect(reports.find(r => r.vendor === 'google')?.configured).toBe(false);
  });

  test('counsel-os vault list flags missing folders and vault remove forgets inactive entries without deleting disk files', () => {
    const activeDir = join(tmp, 'cli-active-vault');
    const staleDir = join(tmp, 'cli-stale-vault');
    const keepDir = join(tmp, 'cli-keep-vault');

    const activeRes = runCliSubprocess(['vault', 'create', 'Active Vault', '--path', activeDir, '--kind', 'company', '--json'], env);
    const staleRes = runCliSubprocess(['vault', 'create', 'Stale Vault', '--path', staleDir, '--kind', 'company', '--json'], env);
    const keepRes = runCliSubprocess(['vault', 'create', 'Archive Vault', '--path', keepDir, '--kind', 'client', '--json'], env);
    expect([activeRes.code, staleRes.code, keepRes.code]).toEqual([0, 0, 0]);

    const activeId = (JSON.parse(activeRes.stdout) as { manifest: { id: string } }).manifest.id;
    const staleId = (JSON.parse(staleRes.stdout) as { manifest: { id: string } }).manifest.id;
    const keepId = (JSON.parse(keepRes.stdout) as { manifest: { id: string } }).manifest.id;

    // Mark active vault in vaults.json and delete stale folder from disk
    const regPath = join(tmp, 'home', 'vaults.json');
    const reg = JSON.parse(readFileSync(regPath, 'utf8')) as Record<string, unknown>;
    reg['activeVaultId'] = activeId;
    writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf8');
    rmSync(staleDir, { recursive: true, force: true });

    const listedJson = runCliSubprocess(['vault', 'list', '--json'], env);
    expect(listedJson.code).toBe(0);
    const parsed = JSON.parse(listedJson.stdout) as { vaults: Array<{ id: string; existsOnDisk: boolean }> };
    expect(parsed.vaults.find(v => v.id === activeId)?.existsOnDisk).toBe(true);
    expect(parsed.vaults.find(v => v.id === staleId)?.existsOnDisk).toBe(false);

    const listedHuman = runCliSubprocess(['vault', 'list'], env);
    expect(listedHuman.code).toBe(0);
    expect(listedHuman.stdout).toContain('[MISSING FOLDER]');

    // Refuses removing active vault
    const rmActive = runCliSubprocess(['vault', 'remove', activeId], env);
    expect(rmActive.code).toBe(1);
    expect(rmActive.stderr).toMatch(/active vault/i);

    // Missing isolated vault refuses without --confirm-privacy-downgrade (unmounted drive H4 protection)
    const rmStaleBlocked = runCliSubprocess(['vault', 'remove', staleId], env);
    expect(rmStaleBlocked.code).toBe(1);
    expect(rmStaleBlocked.stderr).toContain('--confirm-privacy-downgrade');

    // Removes stale vault cleanly once confirmed
    const rmStale = runCliSubprocess(['vault', 'remove', staleId, '--confirm-privacy-downgrade', '--json'], env);
    expect(rmStale.code).toBe(0);

    // Removes existing inactive vault with intact manifest from registry without deleting files on disk
    const sentinel = join(keepDir, 'keep-me.md');
    writeFileSync(sentinel, 'synthetic\n', 'utf8');
    const rmKeep = runCliSubprocess(['vault', 'remove', keepId], env);
    expect(rmKeep.code).toBe(0);
    expect(existsSync(sentinel)).toBe(true);

    const finalList = JSON.parse(runCliSubprocess(['vault', 'list', '--json'], env).stdout) as {
      vaults: Array<{ id: string }>;
    };
    expect(finalList.vaults.map(v => v.id)).toEqual([activeId]);
  });

  test('counsel-os vault remove refuses ambiguous duplicate names, lists ids/paths/[MISSING FOLDER], and preserves live vault', () => {
    const liveDir = join(tmp, 'dup-live-synth');
    const missingDir = join(tmp, 'dup-missing-synth');

    const liveRes = runCliSubprocess(['vault', 'create', 'Synth', '--path', liveDir, '--kind', 'company', '--json'], env);
    const missingRes = runCliSubprocess(['vault', 'create', 'Synth', '--path', missingDir, '--kind', 'company', '--json'], env);
    expect([liveRes.code, missingRes.code]).toEqual([0, 0]);

    const liveId = (JSON.parse(liveRes.stdout) as { manifest: { id: string } }).manifest.id;
    const missingId = (JSON.parse(missingRes.stdout) as { manifest: { id: string } }).manifest.id;
    rmSync(missingDir, { recursive: true, force: true });

    // Removing by ambiguous name MUST fail and leave BOTH vaults untouched
    const ambig = runCliSubprocess(['vault', 'remove', 'Synth'], env);
    expect(ambig.code).toBe(1);
    expect(ambig.stderr).toContain(liveId);
    expect(ambig.stderr).toContain(missingId);
    expect(ambig.stderr).toContain(liveDir);
    expect(ambig.stderr).toContain(missingDir);
    expect(ambig.stderr).toContain('[MISSING FOLDER]');

    const afterAmbig = JSON.parse(runCliSubprocess(['vault', 'list', '--json'], env).stdout) as {
      vaults: Array<{ id: string }>;
    };
    expect(afterAmbig.vaults.map(v => v.id).sort()).toEqual([liveId, missingId].sort());

    // Removing by exact missing ID succeeds and keeps the live vault intact
    const rmExact = runCliSubprocess(['vault', 'remove', missingId, '--confirm-privacy-downgrade'], env);
    expect(rmExact.code).toBe(0);
    const afterExact = JSON.parse(runCliSubprocess(['vault', 'list', '--json'], env).stdout) as {
      vaults: Array<{ id: string }>;
    };
    expect(afterExact.vaults.map(v => v.id)).toEqual([liveId]);
  });

  test('counsel-os vault remove refuses dropping H4 privacy floor when vault.json on disk is weakened until --confirm-privacy-downgrade', () => {
    const strictDir = join(tmp, 'cli-h4-strict');
    const created = runCliSubprocess(
      [
        'vault',
        'create',
        'Strict CLI Vault',
        '--path',
        strictDir,
        '--kind',
        'client',
        '--locality',
        'local_only',
        '--credential-scope',
        'isolated',
        '--json',
      ],
      env,
    );
    expect(created.code).toBe(0);
    const strictId = (JSON.parse(created.stdout) as { manifest: { id: string } }).manifest.id;

    // Weaken .counsel/vault.json on disk
    const manifestPath = join(strictDir, '.counsel', 'vault.json');
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    raw['defaultLocality'] = 'standard';
    raw['credentialScope'] = 'shared_local_only';
    writeFileSync(manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const blocked = runCliSubprocess(['vault', 'remove', strictId], env);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain('defaultLocality: local_only → standard');
    expect(blocked.stderr).toContain('--confirm-privacy-downgrade');

    const confirmed = runCliSubprocess(['vault', 'remove', strictId, '--confirm-privacy-downgrade'], env);
    expect(confirmed.code).toBe(0);
    const finalList = JSON.parse(runCliSubprocess(['vault', 'list', '--json'], env).stdout) as {
      vaults: Array<{ id: string }>;
    };
    expect(finalList.vaults).toHaveLength(0);
  });
});
