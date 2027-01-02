import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultManifest } from '@counsel-os/contracts';
import {
  approveMcpServer,
  attestLoopbackBaseUrl,
  createVault,
  ensureUniqueVaultManifest,
  findMcpApproval,
  inspectVaultRemovalPrivacy,
  isLoopbackBaseUrlAttested,
  loadLoopbackAttestations,
  loadMcpApprovals,
  loadVaultManifest,
  loadVaultRegistry,
  loopbackAttestationsPath,
  mcpApprovalsPath,
  mcpServerConfigHash,
  normalizeLoopbackAttestationUrl,
  registerVault,
  removeVaultFromRegistry,
  revokeLoopbackBaseUrl,
  revokeMcpServer,
  updateVaultManifest,
  vaultManifestPath,
  VaultPrivacyDowngradeError,
} from './index';

let tmp: string;
let env: NodeJS.ProcessEnv;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-vault-privacy-'));
  env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
  root = join(tmp, 'vault');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function strictVault(): VaultManifest {
  return createVault(
    { path: root, name: 'Strict', defaultLocality: 'local_only', credentialScope: 'isolated', autonomyCeiling: 'L1' },
    env,
  ).manifest;
}
const readDisk = () => JSON.parse(readFileSync(vaultManifestPath(root), 'utf8')) as VaultManifest;
const writeDisk = (patch: object) => writeFileSync(vaultManifestPath(root), JSON.stringify({ ...readDisk(), ...patch }));

describe('H4: a missing or weaker vault.json does not lower the privacy policy', () => {
  test('a deleted vault.json is restored from the registry with the same policy and a notice', () => {
    const { id } = strictVault();
    rmSync(vaultManifestPath(root));

    const loaded = loadVaultManifest(root, { env });
    expect(loaded.restoredFromRegistry).toBe(true);
    expect(loaded.notices?.join(' ')).toContain('missing');
    expect(loaded.manifest).toMatchObject({
      id,
      defaultLocality: 'local_only',
      credentialScope: 'isolated',
      autonomyCeiling: 'L1',
    });

    ensureUniqueVaultManifest(root, loaded, env);
    expect(readDisk()).toMatchObject({ id, defaultLocality: 'local_only', credentialScope: 'isolated' });
  });

  test('a vault.json that a different program made weaker keeps the recorded policy', () => {
    strictVault();
    writeDisk({ defaultLocality: 'standard', credentialScope: 'shared_local_only', autonomyCeiling: 'L3' });
    const loaded = loadVaultManifest(root, { env });
    expect(loaded.manifest).toMatchObject({
      defaultLocality: 'local_only',
      credentialScope: 'isolated',
      autonomyCeiling: 'L1',
    });
    expect(loaded.notices?.join(' ')).toContain('defaultLocality');

    // To register the weaker file must not lower the record.
    registerVault(root, { ...loaded.manifest, defaultLocality: 'standard' }, { env });
    expect(loadVaultRegistry(env).vaults[0]?.defaultLocality).toBe('local_only');
  });

  test('a downgrade needs confirmation, both for a change and for a new vault in the same folder', () => {
    const manifest = strictVault();
    const weaken = (fresh: VaultManifest): VaultManifest => ({ ...fresh, defaultLocality: 'standard' });
    expect(() => updateVaultManifest(root, manifest, weaken, { env })).toThrow(VaultPrivacyDowngradeError);
    expect(readDisk().defaultLocality).toBe('local_only');

    rmSync(vaultManifestPath(root));
    const input = { path: root, name: 'Again', defaultLocality: 'standard' as const };
    expect(() => createVault(input, env)).toThrow(VaultPrivacyDowngradeError);
    expect(existsSync(vaultManifestPath(root))).toBe(false);

    createVault({ ...input, confirmPrivacyDowngrade: true }, env);
    expect(loadVaultManifest(root, { env }).manifest.defaultLocality).toBe('standard');
  });

  test('forgetting a vault refuses to drop the H4 privacy floor when vault.json is weaker, missing, or unmounted', () => {
    const manifest = strictVault();

    // 1. Weakened .counsel/vault.json on disk (synced-folder case): refuse without confirmation
    writeDisk({ defaultLocality: 'standard', credentialScope: 'shared_local_only', autonomyCeiling: 'L3' });
    const weakCheck = inspectVaultRemovalPrivacy(loadVaultRegistry(env).vaults[0]!);
    expect(weakCheck.reason).toBe('manifest_weaker');
    expect(weakCheck.downgrades).toEqual([
      'defaultLocality: local_only → standard',
      'credentialScope: isolated → shared_local_only',
      'autonomyCeiling: L1 → L3',
    ]);
    expect(() => removeVaultFromRegistry(manifest.id, { env })).toThrow(VaultPrivacyDowngradeError);
    // Registry floor stays intact and loadVaultManifest still enforces local_only
    expect(loadVaultRegistry(env).vaults).toHaveLength(1);
    expect(loadVaultManifest(root, { env }).manifest.defaultLocality).toBe('local_only');

    // 2. Deleted .counsel/vault.json on an existing folder: refuse without confirmation
    rmSync(vaultManifestPath(root));
    const missingManifestCheck = inspectVaultRemovalPrivacy(loadVaultRegistry(env).vaults[0]!);
    expect(missingManifestCheck.reason).toBe('manifest_missing');
    expect(missingManifestCheck.downgrades).toContain('defaultLocality: local_only → standard');
    expect(() => removeVaultFromRegistry(manifest.id, { env })).toThrow(VaultPrivacyDowngradeError);
    expect(loadVaultRegistry(env).vaults).toHaveLength(1);

    // 3. Explicit confirmation allows removing the entry (files on disk remain untouched)
    expect(removeVaultFromRegistry(manifest.id, { env, confirmPrivacyDowngrade: true })).toBe(true);
    expect(loadVaultRegistry(env).vaults).toHaveLength(0);
    expect(existsSync(root)).toBe(true);
  });

  test('forgetting an intact strict vault succeeds without downgrade confirmation, while a missing strict folder requires confirmation', () => {
    // Intact strict vault on disk: vault.json already enforces local_only + isolated + L1
    const intactDir = join(tmp, 'intact-strict');
    const intact = createVault(
      {
        path: intactDir,
        name: 'Intact Strict',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
        autonomyCeiling: 'L1',
      },
      env,
    );
    expect(removeVaultFromRegistry(intact.manifest.id, { env })).toBe(true);
    expect(loadVaultManifest(intactDir, { env }).manifest.defaultLocality).toBe('local_only');

    // Missing strict folder (could be an unmounted drive): refuses until confirmed
    const unmountedDir = join(tmp, 'unmounted-strict');
    const unmounted = createVault(
      {
        path: unmountedDir,
        name: 'Unmounted Strict',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
      },
      env,
    );
    rmSync(unmountedDir, { recursive: true, force: true });
    expect(() => removeVaultFromRegistry(unmounted.manifest.id, { env })).toThrow(VaultPrivacyDowngradeError);
    expect(removeVaultFromRegistry(unmounted.manifest.id, { env, confirmPrivacyDowngrade: true })).toBe(true);

    // Missing unprivileged folder (standard + shared_local_only + L2): removes without downgrade confirmation
    const plainDir = join(tmp, 'missing-plain');
    const plain = createVault(
      {
        path: plainDir,
        name: 'Missing Plain',
        defaultLocality: 'standard',
        credentialScope: 'shared_local_only',
        autonomyCeiling: 'L2',
      },
      env,
    );
    rmSync(plainDir, { recursive: true, force: true });
    expect(removeVaultFromRegistry(plain.manifest.id, { env })).toBe(true);
  });
});

describe('M6: a settings change reads vault.json again under a lock', () => {
  test('keeps edits of a different process and its stricter policy', () => {
    const cached = createVault({ path: root, name: 'Shared', defaultLocality: 'standard' }, env).manifest;
    writeDisk({ name: 'Renamed elsewhere', defaultLocality: 'enterprise_only', connectors: { edgar: false } });

    const saved = updateVaultManifest(
      root,
      cached,
      fresh => ({ ...fresh, connectors: { ...fresh.connectors, ecfr: true } }),
      { env },
    );
    expect(saved.name).toBe('Renamed elsewhere');
    expect(saved.defaultLocality).toBe('enterprise_only');
    expect(saved.connectors).toEqual({ edgar: false, ecfr: true });
    expect(readDisk()).toMatchObject({ name: 'Renamed elsewhere', defaultLocality: 'enterprise_only' });
  });

  test('parallel writers in separate processes do not lose a change, and no lock file stays', async () => {
    createVault({ path: root, name: 'Parallel' }, env);
    const script = join(tmp, 'writer.ts');
    writeFileSync(
      script,
      `import { loadVaultManifest, updateVaultManifest } from ${JSON.stringify(join(import.meta.dir, 'index.ts'))};
const [root, key] = process.argv.slice(2);
const cached = loadVaultManifest(root).manifest;
for (let i = 0; i < 5; i++) {
  updateVaultManifest(root, cached, m => ({ ...m, connectors: { ...m.connectors, [key + i]: true } }));
}`,
    );
    const procs = ['a', 'b', 'c', 'd'].map(key =>
      Bun.spawn(['bun', script, root, key], { env, stdout: 'ignore', stderr: 'pipe' }),
    );
    expect(await Promise.all(procs.map(p => p.exited))).toEqual([0, 0, 0, 0]);
    expect(Object.keys(readDisk().connectors)).toHaveLength(20);
    expect(existsSync(`${vaultManifestPath(root)}.lock`)).toBe(false);
  }, 20_000);
});

describe('C1: MCP approvals are stored on this machine, outside the vault', () => {
  const server = { transport: 'stdio' as const, command: 'npx', args: ['-y', 'example-server'] };
  const grant = { locality: 'cloud' as const, enterpriseApproved: false, mutating: true };

  test('the hash changes with each field that decides what runs or where data goes', () => {
    const base = mcpServerConfigHash(server, ['TOKEN']);
    expect(mcpServerConfigHash({ ...server }, ['TOKEN'])).toBe(base);
    const others = [
      mcpServerConfigHash({ ...server, command: 'node' }, ['TOKEN']),
      mcpServerConfigHash({ ...server, args: ['-y example-server'] }, ['TOKEN']),
      mcpServerConfigHash(server, ['TOKEN', 'NODE_OPTIONS']),
      mcpServerConfigHash({ transport: 'http', url: 'https://a.example/mcp' }),
      mcpServerConfigHash({ transport: 'http', url: 'https://b.example/mcp' }),
    ];
    expect(new Set([base, ...others]).size).toBe(6);
  });

  test('an approval is bound to one vault folder, one server, and one hash', () => {
    mkdirSync(root, { recursive: true });
    const other = join(tmp, 'other');
    mkdirSync(other);
    const link = join(tmp, 'link');
    symlinkSync(root, link);
    const hash = mcpServerConfigHash(server);
    approveMcpServer(root, 'srv', hash, grant, env);

    expect(findMcpApproval(root, 'srv', hash, env)).toMatchObject(grant);
    expect(findMcpApproval(link, 'srv', hash, env)).not.toBeNull();
    expect(findMcpApproval(other, 'srv', hash, env)).toBeNull();
    expect(findMcpApproval(root, 'srv2', hash, env)).toBeNull();
    expect(findMcpApproval(root, 'srv', mcpServerConfigHash({ ...server, command: 'sh' }), env)).toBeNull();

    expect(mcpApprovalsPath(env).startsWith(join(tmp, 'home'))).toBe(true);
    expect(statSync(mcpApprovalsPath(env)).mode & 0o777).toBe(0o600);

    expect(revokeMcpServer(root, 'srv', env)).toBe(true);
    expect(findMcpApproval(root, 'srv', hash, env)).toBeNull();
    expect(revokeMcpServer(root, 'srv', env)).toBe(false);
  });

  test('a damaged approvals file gives no approvals', () => {
    mkdirSync(join(tmp, 'home'), { recursive: true });
    writeFileSync(mcpApprovalsPath(env), '{ not json');
    expect(loadMcpApprovals(env)).toEqual([]);
  });
});

describe('M2: per-machine loopback gateway attestations live outside vaults', () => {
  test('normalizes loopback URLs, rejects non-loopback URLs, persists with 0600, and revokes cleanly', () => {
    expect(normalizeLoopbackAttestationUrl('http://127.0.0.1:4000/v1/')).toBe('http://127.0.0.1:4000/v1');
    expect(normalizeLoopbackAttestationUrl('https://api.openai.com/v1')).toBeNull();
    expect(() => attestLoopbackBaseUrl('https://api.openai.com/v1', env)).toThrow(/non-loopback/i);

    const entry = attestLoopbackBaseUrl('http://127.0.0.1:4000/v1/', env);
    expect(entry.baseURL).toBe('http://127.0.0.1:4000/v1');
    expect(isLoopbackBaseUrlAttested('http://127.0.0.1:4000/v1', env)).toBe(true);
    expect(isLoopbackBaseUrlAttested('http://127.0.0.1:4000/v1/', env)).toBe(true);
    expect(isLoopbackBaseUrlAttested('http://127.0.0.1:5000/v1', env)).toBe(false);
    expect(loopbackAttestationsPath(env).startsWith(join(tmp, 'home'))).toBe(true);
    expect(statSync(loopbackAttestationsPath(env)).mode & 0o777).toBe(0o600);

    expect(revokeLoopbackBaseUrl('http://127.0.0.1:4000/v1', env)).toBe(true);
    expect(isLoopbackBaseUrlAttested('http://127.0.0.1:4000/v1', env)).toBe(false);
    expect(revokeLoopbackBaseUrl('http://127.0.0.1:4000/v1', env)).toBe(false);
  });

  test('a damaged loopback attestations file fails closed with no attestations', () => {
    mkdirSync(join(tmp, 'home'), { recursive: true });
    writeFileSync(loopbackAttestationsPath(env), '{ broken');
    expect(loadLoopbackAttestations(env)).toEqual([]);
    expect(isLoopbackBaseUrlAttested('http://127.0.0.1:4000/v1', env)).toBe(false);
  });
});
