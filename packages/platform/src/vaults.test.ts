import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialScope } from '@counsel-os/contracts';
import {
  createVault,
  createVaultSecretStore,
  deriveLegacyVaultId,
  isStrictlyVaultScopedKey,
  loadVaultManifest,
  loadVaultRegistry,
  memoryStore,
  removeVaultFromRegistry,
  resolveVaultRef,
  sanitizeVaultManifest,
  vaultManifestPath,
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

    expect(created.manifest.id).toBe('northstar-holdings');
    expect(created.manifest.kind).toBe('company');
    expect(created.manifest.defaultLocality).toBe('local_only');
    expect(statSync(vaultManifestPath(companyDir)).mode & 0o777).toBe(0o600);
    expect(statSync(vaultsRegistryPath(env)).mode & 0o777).toBe(0o600);

    expect(resolveVaultRef('northstar-holdings', env)?.path).toBe(created.path);
    expect(resolveVaultRef('Northstar Holdings', env)?.id).toBe('northstar-holdings');
    expect(loadVaultRegistry(env).vaults).toHaveLength(1);

    expect(removeVaultFromRegistry('northstar-holdings', env)).toBe(true);
    expect(loadVaultRegistry(env).vaults).toHaveLength(0);
  });

  test('corrupt .counsel/vault.json fails closed to local_only + isolated + L1 and creates .bak', () => {
    const dir = join(tmp, 'corrupt-vault');
    mkdirSync(join(dir, '.counsel'), { recursive: true });
    writeFileSync(join(dir, '.counsel', 'vault.json'), '{not valid json', 'utf8');

    const loaded = loadVaultManifest(dir);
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
    const la = loadVaultManifest(a);
    expect(la.existsOnDisk).toBe(false);
    expect(la.manifest.credentialScope).toBe('shared_local_only');
  });

  test('sanitizeVaultManifest strips secret-like keys from provider extra config', () => {
    const dir = join(tmp, 'san-vault');
    const { manifest } = createVault({ path: dir, name: 'Clean Vault', kind: 'client' }, env);
    const dirty = {
      ...manifest,
      providers: [
        {
          id: 'azure/gpt-5',
          baseURL: 'https://example.openai.azure.com',
          extra: {
            deployment: 'gpt5-prod',
            apiKey: 'should-be-stripped',
            accessToken: 'should-be-stripped',
          },
        },
      ],
    };
    const clean = sanitizeVaultManifest(dirty);
    expect(clean.providers?.[0]?.extra).toEqual({ deployment: 'gpt5-prod' });
  });
});
