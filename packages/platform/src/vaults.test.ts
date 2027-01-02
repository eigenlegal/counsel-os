import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialScope } from '@counsel-os/contracts';
import {
  createVault,
  createVaultSecretStore,
  deriveLegacyVaultId,
  ensureUniqueVaultManifest,
  isStrictlyVaultScopedKey,
  loadVaultManifest,
  loadVaultRegistry,
  loadVaultRegistryWithStatus,
  memoryStore,
  registerVault,
  removeVaultFromRegistry,
  resolveVaultRef,
  resolveVaultRefStrict,
  sanitizeUrlForExport,
  sanitizeVaultManifest,
  saveVaultManifest,
  VaultAlreadyExistsError,
  VaultIdCollisionError,
  VaultPrivacyDowngradeError,
  vaultManifestPath,
  vaultPathExistsOnDisk,
  vaultSecretKey,
  vaultsRegistryPath,
} from './index';

describe('vault-scoped secret isolation', () => {
  test('formats vault:<vaultId>:<keyId> and rejects nested vault prefixes', () => {
    expect(vaultSecretKey('acme-co', 'oauth:google_drive')).toBe('vault:acme-co:oauth:google_drive');
    expect(() => vaultSecretKey('acme-co', 'vault:other:openai')).toThrow(/nested vault key prefix/i);
    expect(() => vaultSecretKey('../escape', 'openai')).toThrow();
  });

  test('identifies OAuth tokens and external MCP credentials as strictly vault-scoped', () => {
    expect(isStrictlyVaultScopedKey('oauth:google_drive')).toBe(true);
    expect(isStrictlyVaultScopedKey('oauth:microsoft_365')).toBe(true);
    expect(isStrictlyVaultScopedKey('oauth_client:google_drive')).toBe(true);
    expect(isStrictlyVaultScopedKey('oauth_secret:microsoft_365')).toBe(true);
    expect(isStrictlyVaultScopedKey('mcp_creds:slack-corp')).toBe(true);
    expect(isStrictlyVaultScopedKey('openai')).toBe(false);
    expect(isStrictlyVaultScopedKey('ollama/qwen3:14b')).toBe(false);
  });

  test('isolated vaults share zero API keys, OAuth tokens, or MCP credentials and block cross-vault probing', () => {
    const base = memoryStore({
      openai: 'sk-global-personal',
      'oauth:google_drive': '{"accessToken":"global-drive"}',
      'mcp_creds:shared-mcp': '{"headers":{"Authorization":"Bearer global"}}',
    });

    const vaultA = createVaultSecretStore(base, { vaultId: 'company-alpha', credentialScope: 'isolated' });
    const vaultB = createVaultSecretStore(base, { vaultId: 'client-beta', credentialScope: 'isolated' });

    vaultA.set('openai', 'sk-company-alpha');
    vaultA.set('oauth:google_drive', '{"accessToken":"alpha-drive"}');
    vaultA.set('mcp_creds:dms', '{"headers":{"Authorization":"Bearer alpha-dms"}}');

    // Vault A reads its own keys under vault:company-alpha:*
    expect(base.get('vault:company-alpha:openai')).toBe('sk-company-alpha');
    expect(base.get('vault:company-alpha:oauth:google_drive')).toBe('{"accessToken":"alpha-drive"}');
    expect(vaultA.get('openai')).toBe('sk-company-alpha');
    expect(vaultA.get('oauth:google_drive')).toBe('{"accessToken":"alpha-drive"}');
    expect(vaultA.get('mcp_creds:dms')).toBe('{"headers":{"Authorization":"Bearer alpha-dms"}}');

    // Vault B sees ZERO of Vault A's keys and ZERO global keys
    expect(vaultB.get('openai')).toBeNull();
    expect(vaultB.get('oauth:google_drive')).toBeNull();
    expect(vaultB.get('mcp_creds:dms')).toBeNull();
    expect(vaultB.get('mcp_creds:shared-mcp')).toBeNull();

    // Cross-vault key escape attempt is blocked
    expect(vaultB.get('vault:company-alpha:openai')).toBeNull();
    expect(vaultB.get('vault:company-alpha:oauth:google_drive')).toBeNull();
    expect(() => vaultB.set('vault:company-alpha:openai', 'pwn')).toThrow();
    expect(() => vaultB.delete('vault:company-alpha:openai')).toThrow();

    // Deleting in Vault B never affects Vault A or global keys
    vaultB.delete('openai');
    expect(vaultA.get('openai')).toBe('sk-company-alpha');
    expect(base.get('openai')).toBe('sk-global-personal');
  });

  test('shared_local_only allows personal API key fallback but NEVER falls back for OAuth or MCP credentials', () => {
    const base = memoryStore({
      openai: 'sk-personal-shared',
      'oauth:google_drive': '{"accessToken":"legacy-global-drive"}',
      'oauth:microsoft_365': '{"accessToken":"legacy-global-m365"}',
      'oauth_client:google_drive': 'global-client-id',
      'oauth_secret:google_drive': 'global-client-secret',
      'mcp_creds:internal': '{"headers":{"Authorization":"Bearer global-mcp"}}',
    });

    let scope: CredentialScope = 'shared_local_only';
    const personal = createVaultSecretStore(base, {
      vaultId: 'personal-home',
      credentialScope: () => scope,
    });

    // Personal API key falls back when shared_local_only
    expect(personal.get('openai')).toBe('sk-personal-shared');

    // HARD RULE: OAuth tokens & MCP credentials NEVER fall back to global keys
    expect(personal.get('oauth:google_drive')).toBeNull();
    expect(personal.get('oauth:microsoft_365')).toBeNull();
    expect(personal.get('oauth_client:google_drive')).toBeNull();
    expect(personal.get('oauth_secret:google_drive')).toBeNull();
    expect(personal.get('mcp_creds:internal')).toBeNull();

    // Writing in personal vault writes only to vault:personal-home:* without touching global
    personal.set('openai', 'sk-personal-override');
    expect(personal.get('openai')).toBe('sk-personal-override');
    expect(base.get('openai')).toBe('sk-personal-shared');

    // Live tightening to isolated immediately cuts off fallback for unset keys
    base.set('anthropic', 'sk-ant-shared');
    expect(personal.get('anthropic')).toBe('sk-ant-shared');
    scope = 'isolated';
    expect(personal.get('anthropic')).toBeNull();
  });
});

describe('vault registry and manifest persistence', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'counsel-vaults-'));
    env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('createVault writes 0600 .counsel/vault.json and 0600 vaults.json registry and resolves by id or name', () => {
    const companyDir = join(tmp, 'company-vault');
    const created = createVault(
      {
        path: companyDir,
        name: 'Northstar Holdings',
        kind: 'company',
        principal: 'Northstar Holdings Inc.',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
      },
      env,
    );

    expect(created.manifest.id).toMatch(/^northstar-holdings-[0-9a-f]{8}$/);
    expect(created.manifest.kind).toBe('company');
    expect(created.manifest.defaultLocality).toBe('local_only');
    expect(statSync(vaultManifestPath(companyDir)).mode & 0o777).toBe(0o600);
    expect(statSync(vaultsRegistryPath(env)).mode & 0o777).toBe(0o600);

    expect(resolveVaultRef(created.manifest.id, env)?.path).toBe(created.path);
    expect(resolveVaultRef('Northstar Holdings', env)?.id).toBe(created.manifest.id);
    expect(loadVaultRegistry(env).vaults).toHaveLength(1);

    expect(removeVaultFromRegistry(created.manifest.id, { env })).toBe(true);
    expect(loadVaultRegistry(env).vaults).toHaveLength(0);
  });

  test('B4: createVault refuses to overwrite an existing .counsel/vault.json and preserves its privacy floor', () => {
    const dir = join(tmp, 'existing-client-vault');
    const original = createVault(
      {
        path: dir,
        name: 'Strict Client Vault',
        kind: 'client',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L1',
        credentialScope: 'isolated',
      },
      env,
    );
    saveVaultManifest(dir, {
      ...original.manifest,
      providers: [{ id: 'ollama/qwen3:14b' }],
    });

    expect(() =>
      createVault(
        {
          path: dir,
          name: 'Accidental Overwrite',
          kind: 'personal',
          defaultLocality: 'standard',
          autonomyCeiling: 'L2',
        },
        env,
      ),
    ).toThrow(VaultAlreadyExistsError);

    const after = loadVaultManifest(dir, { env });
    expect(after.manifest.id).toBe(original.manifest.id);
    expect(after.manifest.kind).toBe('client');
    expect(after.manifest.defaultLocality).toBe('local_only');
    expect(after.manifest.autonomyCeiling).toBe('L1');
    expect(after.manifest.providers).toEqual([{ id: 'ollama/qwen3:14b' }]);
  });

  test('B5: generated vault IDs include a random suffix so recreated vaults never inherit old OAuth tokens', () => {
    const base = memoryStore();
    const dirA = join(tmp, 'acme-first');
    const dirB = join(tmp, 'acme-second');

    const first = createVault({ path: dirA, name: 'Acme Legal', kind: 'company' }, env);
    const storeA = createVaultSecretStore(base, { vaultId: first.manifest.id, credentialScope: 'isolated' });
    storeA.set('oauth:google_drive', '{"accessToken":"first-vault-drive-token"}');

    // Simulate lost/removed registry row
    removeVaultFromRegistry(first.manifest.id, { env });

    const second = createVault({ path: dirB, name: 'Acme Legal', kind: 'company' }, env);
    expect(second.manifest.id).not.toBe(first.manifest.id);
    expect(second.manifest.id).toMatch(/^acme-legal-[0-9a-f]{8}$/);

    const storeB = createVaultSecretStore(base, { vaultId: second.manifest.id, credentialScope: 'isolated' });
    expect(storeB.get('oauth:google_drive')).toBeNull();
  });

  test('B5: copied vault folder triggers live ID collision; registerVault refuses and ensureUniqueVaultManifest re-keys the copy', () => {
    const dirA = join(tmp, 'orig-vault');
    const dirCopy = join(tmp, 'copied-vault');

    const original = createVault({ path: dirA, name: 'Original Co', kind: 'company' }, env);
    cpSync(dirA, dirCopy, { recursive: true });

    // Direct registration of the copy with the colliding ID MUST fail and preserve the original row
    expect(() => registerVault(dirCopy, original.manifest, { env })).toThrow(VaultIdCollisionError);
    const regBefore = loadVaultRegistry(env);
    expect(regBefore.vaults).toHaveLength(1);
    expect(regBefore.vaults[0]?.path).toBe(original.path);

    // Opening the copy via ensureUniqueVaultManifest re-keys the copy without touching the original
    const resolvedCopy = ensureUniqueVaultManifest(dirCopy, loadVaultManifest(dirCopy, { env }), env);
    expect(resolvedCopy.manifest.id).not.toBe(original.manifest.id);
    expect(loadVaultManifest(dirCopy, { env }).manifest.id).toBe(resolvedCopy.manifest.id);
    expect(loadVaultManifest(dirA, { env }).manifest.id).toBe(original.manifest.id);

    // Registering the re-keyed copy keeps BOTH vaults distinct in vaults.json
    const regAfter = registerVault(dirCopy, resolvedCopy.manifest, { env });
    expect(regAfter.vaults).toHaveLength(2);
    expect(regAfter.vaults.some(v => v.id === original.manifest.id && v.path === original.path)).toBe(true);
    expect(regAfter.vaults.some(v => v.id === resolvedCopy.manifest.id)).toBe(true);

    // Moving a vault (old path deleted) is NOT treated as a live collision
    const dirMoved = join(tmp, 'moved-vault');
    cpSync(dirA, dirMoved, { recursive: true });
    rmSync(dirA, { recursive: true, force: true });
    const regMoved = registerVault(dirMoved, original.manifest, { env });
    expect(regMoved.vaults.find(v => v.id === original.manifest.id)?.path).toContain('moved-vault');
  });

  test('corrupt .counsel/vault.json fails closed to local_only + isolated + L1 and creates .bak', () => {
    const dir = join(tmp, 'corrupt-vault');
    mkdirSync(join(dir, '.counsel'), { recursive: true });
    writeFileSync(join(dir, '.counsel', 'vault.json'), '{not valid json', 'utf8');

    const loaded = loadVaultManifest(dir, { env });
    expect(loaded.corrupt).toBe(true);
    expect(loaded.existsOnDisk).toBe(true);
    expect(loaded.manifest.defaultLocality).toBe('local_only');
    expect(loaded.manifest.credentialScope).toBe('isolated');
    expect(loaded.manifest.autonomyCeiling).toBe('L1');
    expect(existsSync(join(dir, '.counsel', 'vault.json.bak'))).toBe(true);
  });

  test('legacy workspaces with identical basenames derive distinct vault IDs', () => {
    const a = join(tmp, 'one', 'workspace');
    const b = join(tmp, 'two', 'workspace');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    expect(deriveLegacyVaultId(a)).not.toBe(deriveLegacyVaultId(b));
    const la = loadVaultManifest(a, { env });
    expect(la.existsOnDisk).toBe(false);
    expect(la.manifest.credentialScope).toBe('shared_local_only');
  });

  test('B3 & M3: sanitizeVaultManifest strips secret-like keys, MCP args, MCP URL path secrets, and URL userinfo/query/fragment', () => {
    const dir = join(tmp, 'san-vault');
    const { manifest } = createVault({ path: dir, name: 'Clean Vault', kind: 'client' }, env);
    const dirty = {
      ...manifest,
      providers: [
        {
          id: 'azure/gpt-5',
          baseURL: 'https://user:secretpass@example.openai.azure.com/v1?api_key=PROV_SECRET#frag1',
          extra: {
            deployment: 'gpt5-prod',
            endpoint: 'https://u:p@custom.example.com/api?token=EXTRA_URL_SECRET#f',
            apiKey: 'should-be-stripped',
            accessToken: 'should-be-stripped',
          },
        },
      ],
      mcpServers: [
        {
          id: 'stdio-tool',
          name: 'Local Stdio Tool',
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@example/mcp', '--api-key', 'STDIO_SECRET_X', '--token=STDIO_INLINE_Y'],
          enabled: true,
          locality: 'local' as const,
          enterpriseApproved: false,
          mutating: true,
        },
        {
          id: 'http-tool',
          name: 'Remote HTTP Tool',
          transport: 'http' as const,
          url: 'https://mcpuser:mcppass@mcp.example.com:8443/s/PATH_SECRET_TOKEN/mcp?token=HTTP_SECRET_Z#secretfrag',
          enabled: true,
          locality: 'cloud' as const,
          enterpriseApproved: false,
          mutating: true,
        },
      ],
    };
    const clean = sanitizeVaultManifest(dirty);
    expect(clean.providers?.[0]?.baseURL).toBe('https://example.openai.azure.com/v1');
    expect(clean.providers?.[0]?.extra).toEqual({
      deployment: 'gpt5-prod',
      endpoint: 'https://custom.example.com/api',
    });
    expect(clean.mcpServers[0]?.args).toBeUndefined();
    expect(clean.mcpServers[1]?.url).toBe('https://mcp.example.com:8443');

    const serialized = JSON.stringify(clean);
    for (const secret of [
      'secretpass',
      'PROV_SECRET',
      'frag1',
      'EXTRA_URL_SECRET',
      'should-be-stripped',
      'STDIO_SECRET_X',
      'STDIO_INLINE_Y',
      'mcppass',
      'PATH_SECRET_TOKEN',
      'HTTP_SECRET_Z',
      'secretfrag',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(sanitizeUrlForExport('https://a:b@host.example.com/path?k=v#h')).toBe('https://host.example.com/path');
    expect(sanitizeUrlForExport('https://a:b@host.example.com:8443/s/SECRET/mcp?k=v#h', { originOnly: true })).toBe(
      'https://host.example.com:8443',
    );
  });

  test('loadVaultRegistryWithStatus reports live existsOnDisk without persisting it, and removeVaultFromRegistry never deletes files on disk', () => {
    const keepDir = join(tmp, 'keep-vault');
    const missingDir = join(tmp, 'missing-vault');
    const keep = createVault({ path: keepDir, name: 'Keep Vault', kind: 'company' }, env);
    const missing = createVault({ path: missingDir, name: 'Stale Temp Vault', kind: 'company' }, env);

    const sentinelFile = join(keepDir, 'sentinel.md');
    writeFileSync(sentinelFile, 'Do not delete this synthetic file.\n', 'utf8');
    rmSync(missingDir, { recursive: true, force: true });

    expect(vaultPathExistsOnDisk(keepDir)).toBe(true);
    expect(vaultPathExistsOnDisk(missingDir)).toBe(false);

    const withStatus = loadVaultRegistryWithStatus(env);
    const keepEntry = withStatus.vaults.find(v => v.id === keep.manifest.id);
    const missingEntry = withStatus.vaults.find(v => v.id === missing.manifest.id);
    expect(keepEntry?.existsOnDisk).toBe(true);
    expect(missingEntry?.existsOnDisk).toBe(false);

    // existsOnDisk is computed on read and never written to vaults.json
    const persistedRaw = JSON.parse(readFileSync(vaultsRegistryPath(env), 'utf8')) as {
      vaults: Array<Record<string, unknown>>;
    };
    expect(persistedRaw.vaults.every(v => !('existsOnDisk' in v))).toBe(true);

    // Removing an existing vault with an intact manifest only removes the vaults.json row and keeps all files on disk
    expect(removeVaultFromRegistry(keep.manifest.id.toUpperCase(), { env })).toBe(true);
    expect(existsSync(keepDir)).toBe(true);
    expect(existsSync(sentinelFile)).toBe(true);
    expect(existsSync(vaultManifestPath(keepDir))).toBe(true);
    expect(loadVaultRegistry(env).vaults.map(v => v.id)).toEqual([missing.manifest.id]);

    // Removing a missing isolated vault requires privacy-downgrade confirmation (unmounted drive protection)
    expect(() => removeVaultFromRegistry(missing.manifest.id, { env })).toThrow(VaultPrivacyDowngradeError);
    expect(removeVaultFromRegistry(missing.manifest.id, { env, confirmPrivacyDowngrade: true })).toBe(true);
    expect(loadVaultRegistry(env).vaults).toHaveLength(0);
    expect(removeVaultFromRegistry('nonexistent-vault', { env })).toBe(false);
  });

  test('resolveVaultRefStrict reports ambiguous duplicate vault names while resolving exact IDs cleanly', () => {
    const dirA = join(tmp, 'dup-synth-a');
    const dirB = join(tmp, 'dup-synth-b');
    const vaultA = createVault({ path: dirA, name: 'Synth', kind: 'company' }, env);
    const vaultB = createVault({ path: dirB, name: 'Synth', kind: 'company' }, env);
    rmSync(dirB, { recursive: true, force: true });

    const byName = resolveVaultRefStrict('Synth', env);
    expect(byName.status).toBe('ambiguous');
    if (byName.status === 'ambiguous') {
      expect(byName.matches).toHaveLength(2);
      expect(byName.matches.find(m => m.id === vaultA.manifest.id)?.existsOnDisk).toBe(true);
      expect(byName.matches.find(m => m.id === vaultB.manifest.id)?.existsOnDisk).toBe(false);
    }

    const byId = resolveVaultRefStrict(vaultB.manifest.id, env);
    expect(byId.status).toBe('found');
    if (byId.status === 'found') {
      expect(byId.entry.id).toBe(vaultB.manifest.id);
      expect(byId.entry.existsOnDisk).toBe(false);
    }
  });
});
