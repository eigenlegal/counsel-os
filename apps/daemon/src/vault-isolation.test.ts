import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectorStatus, VaultManifest } from '@counsel-os/contracts';
import { readZipArchive } from '@counsel-os/documents';
import { createVault, memoryStore, saveCounselConfig } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { startDaemon } from './index';

describe('K1 Sovereign Multi-Vault Isolation (daemon)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'counsel-vault-daemon-'));
    env = {
      ...process.env,
      COUNSEL_OS_HOME: join(tmp, 'home'),
      OPENAI_API_KEY: 'sk-shell-env-personal-must-not-leak',
      COURTLISTENER_TOKEN: 'cl-shell-env-must-not-leak',
    };
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  async function callRpc<T = unknown>(
    url: string,
    token: string,
    method: string,
    params?: unknown,
  ): Promise<{ ok: boolean; result?: T; code?: string; message?: string }> {
    const res = await fetch(`${url}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'test', method, params }),
    });
    return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
  }

  test('company, client, and personal vaults share ZERO OAuth tokens, MCP servers/credentials, connector toggles, or isolated API keys', async () => {
    const sharedBaseSecrets = memoryStore({
      // Pre-seeded global keys that isolated vaults must NEVER see, and shared_local_only must NEVER use for OAuth/MCP
      openai: 'sk-global-personal-key',
      'oauth:google_drive': JSON.stringify({ accessToken: 'global-drive-token', tokenType: 'Bearer' }),
      'oauth:microsoft_365': JSON.stringify({ accessToken: 'global-m365-token', tokenType: 'Bearer' }),
      'mcp_creds:legacy-global': JSON.stringify({ headers: { Authorization: 'Bearer global-mcp' } }),
    });

    // Global config.json with a legacy provider & MCP server
    saveCounselConfig(
      {
        version: 2,
        defaultProvider: 'openai/gpt-5',
        providers: [{ id: 'openai/gpt-5' }],
        connectors: { ecfr: false },
        mcpServers: [
          {
            id: 'global-mcp',
            name: 'Global MCP',
            transport: 'http',
            url: 'https://mcp.example.com',
            enabled: false,
            locality: 'cloud',
            enterpriseApproved: false,
            mutating: true,
          },
        ],
      },
      env,
    );

    const companyDir = join(tmp, 'vault-company');
    const clientDir = join(tmp, 'vault-client');
    const personalDir = join(tmp, 'vault-personal');

    createVault(
      {
        path: companyDir,
        id: 'acme-company',
        name: 'Acme In-House',
        kind: 'company',
        principal: 'Acme Corp.',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
      },
      env,
    );
    createVault(
      {
        path: clientDir,
        id: 'northstar-client',
        name: 'Northstar Client',
        kind: 'client',
        principal: 'Northstar LLC',
        defaultLocality: 'enterprise_only',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
      },
      env,
    );
    createVault(
      {
        path: personalDir,
        id: 'my-personal',
        name: 'Personal Legal',
        kind: 'personal',
        defaultLocality: 'standard',
        autonomyCeiling: 'L2',
        credentialScope: 'shared_local_only',
      },
      env,
    );

    // 1. Start Company Vault and configure vault-specific provider, OAuth token, MCP server + creds, and connector toggle
    const dCompany = await startDaemon({
      workspaceRoot: companyDir,
      secrets: sharedBaseSecrets,
      env,
      registerInRegistry: true,
    });
    try {
      // Pre-check: Company isolated vault did NOT inherit global openai/gpt-5, global MCP, or global OAuth!
      const infoBefore = await callRpc<{ vault: VaultManifest; providers: Array<{ id: string }> }>(
        dCompany.url,
        dCompany.token,
        'workspace.info',
      );
      expect(infoBefore.ok).toBe(true);
      expect(infoBefore.result?.vault.id).toBe('acme-company');
      expect(infoBefore.result?.providers).toEqual([]);

      const mcpBefore = await callRpc<unknown[]>(dCompany.url, dCompany.token, 'mcp.list');
      expect(mcpBefore.result).toEqual([]);

      const connBefore = await callRpc<ConnectorStatus[]>(dCompany.url, dCompany.token, 'connectors.list');
      expect(connBefore.result?.find(c => c.id === 'google_drive')?.connected).toBe(false);
      expect(connBefore.result?.find(c => c.id === 'microsoft_365')?.connected).toBe(false);

      // Configure Company-specific credentials & MCP server
      dCompany.vaultSecrets.set('oauth:google_drive', JSON.stringify({ accessToken: 'acme-drive-secret', tokenType: 'Bearer' }));
      await callRpc(dCompany.url, dCompany.token, 'providers.configure', {
        id: 'openai/gpt-5',
        apiKey: 'sk-acme-company-only',
        makeDefault: true,
      });
      await callRpc(dCompany.url, dCompany.token, 'connectors.toggle', { id: 'edgar', enabled: false });
      await callRpc(dCompany.url, dCompany.token, 'mcp.add', {
        id: 'acme-dms',
        name: 'Acme DMS',
        transport: 'http',
        url: 'https://dms.acme.example.com/mcp',
        enabled: false,
        connectNow: false,
        headers: { Authorization: 'Bearer acme-dms-token' },
      });

      // Verify stored strictly under vault:acme-company:* in base Keychain
      expect(sharedBaseSecrets.get('vault:acme-company:openai')).toBe('sk-acme-company-only');
      expect(sharedBaseSecrets.get('vault:acme-company:oauth:google_drive')).toContain('acme-drive-secret');
      expect(sharedBaseSecrets.get('vault:acme-company:mcp_creds:acme-dms')).toContain('acme-dms-token');
      // Global personal key untouched
      expect(sharedBaseSecrets.get('openai')).toBe('sk-global-personal-key');
    } finally {
      await dCompany.stop();
    }

    // 2. Start Client Vault against the EXACT SAME base SecretStore + COUNSEL_OS_HOME
    const dClient = await startDaemon({
      workspaceRoot: clientDir,
      secrets: sharedBaseSecrets,
      env,
      registerInRegistry: true,
    });
    try {
      const info = await callRpc<{ vault: VaultManifest; providers: Array<{ id: string }>; workspaceLocality: string }>(
        dClient.url,
        dClient.token,
        'workspace.info',
      );
      expect(info.result?.vault.id).toBe('northstar-client');
      expect(info.result?.workspaceLocality).toBe('enterprise_only');
      // Zero provider bleed from Company vault or global config
      expect(info.result?.providers).toEqual([]);
      // Zero MCP server or credential bleed
      const mcp = await callRpc<unknown[]>(dClient.url, dClient.token, 'mcp.list');
      expect(mcp.result).toEqual([]);
      // Zero OAuth token or connector toggle bleed
      const conns = await callRpc<ConnectorStatus[]>(dClient.url, dClient.token, 'connectors.list');
      expect(conns.result?.find(c => c.id === 'google_drive')?.connected).toBe(false);
      expect(conns.result?.find(c => c.id === 'microsoft_365')?.connected).toBe(false);
      expect(conns.result?.find(c => c.id === 'edgar')?.enabled).toBe(true);
      // Isolated vault strips shell OPENAI_API_KEY from probe too
      const probe = await callRpc<Array<{ vendor: string; configured: boolean }>>(
        dClient.url,
        dClient.token,
        'providers.probe',
      );
      expect(probe.result?.find(p => p.vendor === 'openai')?.configured).toBe(false);
    } finally {
      await dClient.stop();
    }

    // 3. Start Personal Vault (credentialScope: 'shared_local_only')
    const dPersonal = await startDaemon({
      workspaceRoot: personalDir,
      secrets: sharedBaseSecrets,
      env,
      registerInRegistry: true,
    });
    try {
      // Personal vault CAN opt into shared personal API key & provider fallback
      const info = await callRpc<{ providers: Array<{ id: string }> }>(dPersonal.url, dPersonal.token, 'workspace.info');
      expect(info.result?.providers.some(p => p.id === 'openai/gpt-5')).toBe(true);
      expect(dPersonal.vaultSecrets.get('openai')).toBe('sk-global-personal-key');

      // HARD RULE: Personal vault STILL gets ZERO OAuth tokens & ZERO MCP servers/creds from global or Company!
      const conns = await callRpc<ConnectorStatus[]>(dPersonal.url, dPersonal.token, 'connectors.list');
      expect(conns.result?.find(c => c.id === 'google_drive')?.connected).toBe(false);
      expect(conns.result?.find(c => c.id === 'microsoft_365')?.connected).toBe(false);
      expect(dPersonal.vaultSecrets.get('oauth:google_drive')).toBeNull();
      expect(dPersonal.vaultSecrets.get('mcp_creds:acme-dms')).toBeNull();
      expect(dPersonal.vaultSecrets.get('mcp_creds:legacy-global')).toBeNull();
      const mcp = await callRpc<unknown[]>(dPersonal.url, dPersonal.token, 'mcp.list');
      expect(mcp.result).toEqual([]);
    } finally {
      await dPersonal.stop();
    }
  });

  test('enforces .counsel/vault.json defaultLocality as an unbreakable workspace floor across matters, disk, and runs', async () => {
    const companyDir = join(tmp, 'local-floor-vault');
    createVault(
      {
        path: companyDir,
        id: 'strict-co',
        name: 'Strict Local Co',
        kind: 'company',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
      },
      env,
    );

    const cloudDriver = new FakeDriver([{ text: 'cloud reply' }], {
      id: 'openai/gpt-5',
      capabilities: { locality: 'cloud' },
    });
    const localDriver = new FakeDriver([{ text: 'local reply' }], {
      id: 'ollama/qwen3:14b',
      capabilities: { locality: 'local' },
    });

    const d = await startDaemon({
      workspaceRoot: companyDir,
      secrets: memoryStore(),
      drivers: [cloudDriver, localDriver],
      defaultProviderId: 'openai/gpt-5',
      env,
    });
    try {
      // Creating a matter requesting `standard` MUST clamp to vault floor `local_only`
      const created = await callRpc<{ id: string; locality: string }>(d.url, d.token, 'matters.create', {
        title: 'Board Consent',
        locality: 'standard',
      });
      expect(created.ok).toBe(true);
      expect(created.result?.locality).toBe('local_only');

      // Attempting to weaken matter below vault floor MUST fail
      const weakened = await callRpc(d.url, d.token, 'matters.updatePolicy', {
        id: created.result!.id,
        locality: 'standard',
      });
      expect(weakened.ok).toBe(false);
      expect(weakened.message).toMatch(/privacy floor/i);

      // Attempting to run cloud model against that matter (or even general chat) MUST fail
      const thread = await callRpc<{ id: string }>(d.url, d.token, 'threads.create', {
        matterId: created.result!.id,
      });
      const blockedRun = await callRpc(d.url, d.token, 'runs.start', {
        threadId: thread.result!.id,
        message: 'Review consent',
        providerId: 'openai/gpt-5',
      });
      expect(blockedRun.ok).toBe(false);

      // Local model succeeds cleanly
      const allowedRun = await callRpc<{ runId: string }>(d.url, d.token, 'runs.start', {
        threadId: thread.result!.id,
        message: 'Review consent locally',
        providerId: 'ollama/qwen3:14b',
      });
      expect(allowedRun.ok).toBe(true);
    } finally {
      await d.stop();
    }
  });

  test('vault.info, vault.update, vault.export RPCs and GET /vault/export stream clean sanitized ZIP', async () => {
    const dir = join(tmp, 'export-rpc-vault');
    createVault(
      {
        path: dir,
        id: 'export-co',
        name: 'Export Co',
        kind: 'client',
        principal: 'Export Client Inc.',
        defaultLocality: 'standard',
      },
      env,
    );

    const d = await startDaemon({
      workspaceRoot: dir,
      secrets: memoryStore(),
      env,
      registerInRegistry: true,
    });
    try {
      d.vaultSecrets.set('oauth:google_drive', '{"accessToken":"secret-oauth-token"}');
      await callRpc(d.url, d.token, 'matters.create', { title: 'Vendor MSA' });

      // Update vault policy live
      const updated = await callRpc<{ manifest: VaultManifest; effectiveLocality: string }>(
        d.url,
        d.token,
        'vault.update',
        {
          name: 'Export Co Updated',
          defaultLocality: 'enterprise_only',
          autonomyCeiling: 'L3',
        },
      );
      expect(updated.ok).toBe(true);
      expect(updated.result?.manifest.name).toBe('Export Co Updated');
      expect(updated.result?.effectiveLocality).toBe('enterprise_only');
      expect(d.engine.getWorkspaceLocality()).toBe('enterprise_only');

      const info = await callRpc<{ manifest: VaultManifest; existsOnDisk: boolean }>(d.url, d.token, 'vault.info');
      expect(info.ok).toBe(true);
      expect(info.result?.existsOnDisk).toBe(true);
      expect(info.result?.manifest.autonomyCeiling).toBe('L3');

      // Export to disk via RPC
      const outZip = join(tmp, 'rpc-export.zip');
      const exp = await callRpc<{ outputPath: string; fileName: string; bytes: number; manifest: { fileCount: number } }>(
        d.url,
        d.token,
        'vault.export',
        { outputPath: outZip },
      );
      expect(exp.ok).toBe(true);
      expect(existsSync(outZip)).toBe(true);
      const entries = readZipArchive(new Uint8Array(readFileSync(outZip)));
      expect(entries['EXPORT_MANIFEST.json']).toBeDefined();
      expect(entries['vault.json']).toBeDefined();
      expect(Object.keys(entries).some(k => k.includes('state.db'))).toBe(false);
      expect(new TextDecoder().decode(entries['vault.json']!)).not.toContain('secret-oauth-token');

      // Unauthenticated HTTP GET /vault/export is rejected
      const unauth = await fetch(`${d.url}/vault/export`);
      expect(unauth.status).toBe(401);

      // Authenticated HTTP GET /vault/export returns valid ZIP
      const authed = await fetch(`${d.url}/vault/export`, {
        headers: { Authorization: `Bearer ${d.token}` },
      });
      expect(authed.status).toBe(200);
      expect(authed.headers.get('content-type')).toBe('application/zip');
      const httpEntries = readZipArchive(new Uint8Array(await authed.arrayBuffer()));
      expect(httpEntries['EXPORT_MANIFEST.json']).toBeDefined();
    } finally {
      await d.stop();
    }
  });
});
