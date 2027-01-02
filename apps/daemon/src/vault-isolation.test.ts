import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectorStatus, VaultManifest } from '@counsel-os/contracts';
import { createSampleMutualNdaDocx, readZipArchive } from '@counsel-os/documents';
import { createVault, loadVaultRegistry, memoryStore, saveCounselConfig } from '@counsel-os/platform';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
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
      ANTHROPIC_API_KEY: 'sk-ant-shell-env-must-not-leak',
      GOOGLE_GENERATIVE_AI_API_KEY: 'gm-shell-env-must-not-leak',
      COURTLISTENER_API_TOKEN: 'cl-shell-env-must-not-leak',
      AWS_PROFILE: 'personal-aws-profile',
      AWS_REGION: 'us-east-1',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/fake-gcp-creds.json',
      GOOGLE_CLOUD_PROJECT: 'personal-gcp-project',
      GOOGLE_OAUTH_CLIENT_ID: 'shell-google-oauth-client-id',
      GOOGLE_OAUTH_CLIENT_SECRET: 'shell-google-oauth-secret',
      MICROSOFT_OAUTH_CLIENT_ID: 'shell-ms-oauth-client-id',
      MICROSOFT_OAUTH_CLIENT_SECRET: 'shell-ms-oauth-secret',
      BRAVE_API_KEY: 'brave-shell-env-must-not-leak',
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
          confirmPrivacyDowngrade: true,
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

  test('B1: isolated vault strips real shell credential env vars (Google Gemini, Bedrock AWS_PROFILE, Vertex, CourtListener, Brave, OAuth)', async () => {
    const dir = join(tmp, 'b1-isolated');
    createVault(
      {
        path: dir,
        id: 'b1-iso',
        name: 'B1 Isolated',
        kind: 'company',
        defaultLocality: 'standard',
        credentialScope: 'isolated',
      },
      env,
    );

    const d = await startDaemon({
      workspaceRoot: dir,
      secrets: memoryStore(),
      env,
    });
    try {
      // Every cloud provider without explicit vault credentials MUST be refused
      const google = await callRpc(d.url, d.token, 'providers.configure', { id: 'google/gemini-2.5-pro' });
      expect(google.ok).toBe(false);

      const bedrock = await callRpc(d.url, d.token, 'providers.configure', {
        id: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
        extra: { region: 'us-east-1' },
      });
      expect(bedrock.ok).toBe(false);

      const vertex = await callRpc(d.url, d.token, 'providers.configure', { id: 'vertex/gemini-2.5-pro' });
      expect(vertex.ok).toBe(false);

      const openai = await callRpc(d.url, d.token, 'providers.configure', { id: 'openai/gpt-5' });
      expect(openai.ok).toBe(false);

      // Connectors must NOT inherit shell COURTLISTENER_API_TOKEN or BRAVE_API_KEY
      const conns = await callRpc<ConnectorStatus[]>(d.url, d.token, 'connectors.list');
      expect(conns.ok).toBe(true);
      expect(conns.result?.find(c => c.id === 'courtlistener')?.connected).toBe(false);
      expect(conns.result?.find(c => c.id === 'web_search')?.connected).toBe(false);

      // OAuth start must NOT inherit shell GOOGLE_OAUTH_CLIENT_ID / MICROSOFT_OAUTH_CLIENT_ID
      const gOauth = await callRpc(d.url, d.token, 'connectors.oauthStart', { id: 'google_drive' });
      expect(gOauth.ok).toBe(false);
      expect(gOauth.code).toBe('missing_client_id');

      const mOauth = await callRpc(d.url, d.token, 'connectors.oauthStart', { id: 'microsoft_365' });
      expect(mOauth.ok).toBe(false);
      expect(mOauth.code).toBe('missing_client_id');

      // Probe reports Google and OpenAI as unconfigured
      const probe = await callRpc<Array<{ vendor: string; configured: boolean }>>(d.url, d.token, 'providers.probe');
      expect(probe.result?.find(p => p.vendor === 'google')?.configured).toBe(false);
      expect(probe.result?.find(p => p.vendor === 'openai')?.configured).toBe(false);
    } finally {
      await d.stop();
    }
  });

  test('B2: external stdio MCP server in an isolated vault receives ONLY safe allowlist + vault MCP env (zero host API keys)', async () => {
    const dir = join(tmp, 'b2-mcp-iso');
    createVault(
      {
        path: dir,
        id: 'b2-iso',
        name: 'B2 MCP Isolated',
        kind: 'company',
        defaultLocality: 'standard',
        credentialScope: 'isolated',
      },
      env,
    );

    const dumpFile = join(tmp, 'mcp-child-env.json');
    const stubScript = join(tmp, 'stub-mcp-server.mjs');
    // Minimal newline-delimited JSON-RPC MCP stdio server that records process.env keys to dumpFile
    writeFileSync(
      stubScript,
      [
        `import { writeFileSync } from 'node:fs';`,
        `writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(Object.keys(process.env).sort()), 'utf8');`,
        `let buf = '';`,
        `process.stdin.setEncoding('utf8');`,
        `process.stdin.on('data', chunk => {`,
        `  buf += chunk;`,
        `  const lines = buf.split('\\n');`,
        `  buf = lines.pop() ?? '';`,
        `  for (const line of lines) {`,
        `    const trimmed = line.trim();`,
        `    if (!trimmed) continue;`,
        `    const msg = JSON.parse(trimmed);`,
        `    if (msg.method === 'initialize') {`,
        `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } } }) + '\\n');`,
        `    } else if (msg.method === 'tools/list') {`,
        `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');`,
        `    }`,
        `  }`,
        `});`,
      ].join('\n'),
      'utf8',
    );

    const d = await startDaemon({
      workspaceRoot: dir,
      secrets: memoryStore(),
      env,
    });
    try {
      const added = await callRpc<{ connected: boolean }>(d.url, d.token, 'mcp.add', {
        id: 'env-probe',
        name: 'Env Probe MCP',
        transport: 'stdio',
        command: process.execPath,
        args: [stubScript],
        enabled: true,
        locality: 'local',
        connectNow: true,
        env: { VAULT_SCOPED_MCP_TOKEN: 'only-for-this-vault' },
      });
      expect(added.ok).toBe(true);
      expect(added.result?.connected).toBe(true);
      expect(existsSync(dumpFile)).toBe(true);

      const childEnvKeys = JSON.parse(readFileSync(dumpFile, 'utf8')) as string[];
      expect(childEnvKeys).toContain('PATH');
      expect(childEnvKeys).toContain('VAULT_SCOPED_MCP_TOKEN');
      for (const leakedKey of [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GOOGLE_GENERATIVE_AI_API_KEY',
        'COURTLISTENER_API_TOKEN',
        'AWS_PROFILE',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'GOOGLE_OAUTH_CLIENT_SECRET',
        'BRAVE_API_KEY',
      ]) {
        expect(childEnvKeys).not.toContain(leakedKey);
      }
    } finally {
      await d.stop();
    }
  });

  test('B4 & B5 (daemon): vault.create refuses overwrite and copied vault folder is re-keyed on open with zero OAuth bleed', async () => {
    const sharedSecrets = memoryStore();
    const dirA = join(tmp, 'orig-client');
    const created = createVault(
      {
        path: dirA,
        name: 'Orig Client',
        kind: 'client',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L1',
        credentialScope: 'isolated',
      },
      env,
    );

    const dA = await startDaemon({
      workspaceRoot: dirA,
      secrets: sharedSecrets,
      env,
      registerInRegistry: true,
    });
    try {
      // B4 via RPC: attempting vault.create over existing dirA returns vault_exists
      const dup = await callRpc(dA.url, dA.token, 'vault.create', {
        path: dirA,
        name: 'Overwrite',
        kind: 'personal',
        defaultLocality: 'standard',
      });
      expect(dup.ok).toBe(false);
      expect(dup.code).toBe('vault_exists');

      // Seed OAuth token in Vault A
      dA.vaultSecrets.set('oauth:google_drive', JSON.stringify({ accessToken: 'vault-a-drive-secret', tokenType: 'Bearer' }));
    } finally {
      await dA.stop();
    }

    // B5: Copy dirA on disk to dirCopy and start a daemon on dirCopy
    const dirCopy = join(tmp, 'copied-client');
    cpSync(dirA, dirCopy, { recursive: true });
    const dCopy = await startDaemon({
      workspaceRoot: dirCopy,
      secrets: sharedSecrets,
      env,
      registerInRegistry: true,
    });
    try {
      expect(dCopy.vault.id).not.toBe(created.manifest.id);
      expect(dCopy.vaultSecrets.get('oauth:google_drive')).toBeNull();
      const conns = await callRpc<ConnectorStatus[]>(dCopy.url, dCopy.token, 'connectors.list');
      expect(conns.result?.find(c => c.id === 'google_drive')?.connected).toBe(false);

      // Registry preserved BOTH original Vault A and re-keyed Copy
      const reg = loadVaultRegistry(env);
      expect(reg.vaults).toHaveLength(2);
      expect(reg.vaults.some(v => v.id === created.manifest.id && v.path === created.path)).toBe(true);
      expect(reg.vaults.some(v => v.id === dCopy.vault.id)).toBe(true);
    } finally {
      await dCopy.stop();
    }
  });

  test('B6: vault.update to credentialScope=isolated immediately removes live shared drivers, refreshes connectors, and aborts active runs', async () => {
    const legacyDir = join(tmp, 'legacy-upgrade');
    mkdirSync(legacyDir, { recursive: true });

    const sharedSecrets = memoryStore({
      openai: 'sk-shared-global-key',
      courtlistener: 'cl-shared-global-token',
    });
    saveCounselConfig(
      {
        version: 2,
        defaultProvider: 'openai/gpt-5',
        providers: [{ id: 'openai/gpt-5' }],
        connectors: { courtlistener: true },
        mcpServers: [],
      },
      env,
    );

    const d = await startDaemon({
      workspaceRoot: legacyDir,
      secrets: sharedSecrets,
      env,
    });
    try {
      // Before update: legacy workspace has openai/gpt-5 and courtlistener connected via shared key/env
      const infoBefore = await callRpc<{ providers: Array<{ id: string }> }>(d.url, d.token, 'workspace.info');
      expect(infoBefore.result?.providers.some(p => p.id === 'openai/gpt-5')).toBe(true);
      const connsBefore = await callRpc<ConnectorStatus[]>(d.url, d.token, 'connectors.list');
      expect(connsBefore.result?.find(c => c.id === 'courtlistener')?.connected).toBe(true);

      // Register a slow hanging driver to prove active runs are aborted on scope change
      let runAborted = false;
      const slowDriver: ProviderDriver = {
        id: 'openai/slow-test',
        vendor: 'openai',
        kind: 'direct',
        capabilities: {
          auth: 'apikey',
          locality: 'cloud',
          tools: false,
          caching: false,
          thinking: false,
          vision: false,
          webSearch: false,
          contextTokens: 32_000,
        },
        async *runTurn(req) {
          await new Promise<void>((_, reject) => {
            req.signal.addEventListener(
              'abort',
              () => {
                runAborted = true;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          yield { type: 'text', text: 'never' };
        },
      };
      d.engine.router.register(slowDriver);

      const thread = await callRpc<{ id: string }>(d.url, d.token, 'threads.create', {});
      const runPromise = (async () => {
        const events = [];
        for await (const ev of d.engine.runTurn({
          threadId: thread.result!.id,
          message: 'Wait until aborted',
          providerId: 'openai/slow-test',
        })) {
          events.push(ev);
        }
        return events;
      })();
      // Allow the run to enter runTurn and attach its abort listener
      await new Promise(r => setTimeout(r, 30));

      // Tighten scope live to isolated
      const updated = await callRpc<{ manifest: VaultManifest }>(d.url, d.token, 'vault.update', {
        credentialScope: 'isolated',
      });
      expect(updated.ok).toBe(true);
      expect(updated.result?.manifest.credentialScope).toBe('isolated');

      await runPromise;
      expect(runAborted).toBe(true);

      // Immediately after update (no restart): shared-key drivers are GONE and courtlistener is disconnected
      const infoAfter = await callRpc<{ providers: Array<{ id: string }> }>(d.url, d.token, 'workspace.info');
      expect(infoAfter.result?.providers).toEqual([]);
      expect(d.engine.router.list()).toEqual([]);
      expect(d.vaultSecrets.get('openai')).toBeNull();

      const connsAfter = await callRpc<ConnectorStatus[]>(d.url, d.token, 'connectors.list');
      expect(connsAfter.result?.find(c => c.id === 'courtlistener')?.connected).toBe(false);
    } finally {
      await d.stop();
    }
  });

  test('M1: provenance receipts record effective vault locality floor after vault defaultLocality is tightened', async () => {
    const dir = join(tmp, 'm1-provenance');
    createVault(
      {
        path: dir,
        id: 'm1-vault',
        name: 'M1 Provenance Vault',
        kind: 'company',
        defaultLocality: 'standard',
        credentialScope: 'isolated',
      },
      env,
    );

    const d = await startDaemon({
      workspaceRoot: dir,
      secrets: memoryStore(),
      env,
    });
    try {
      const matter = await callRpc<{ id: string; locality: string }>(d.url, d.token, 'matters.create', {
        title: 'NDA Provenance Test',
        locality: 'standard',
      });
      expect(matter.ok).toBe(true);
      expect(matter.result?.locality).toBe('standard');

      // Seed a sample docx inside the matter
      const origRel = `matters/${matter.result!.id}/originals/sample-nda.docx`;
      d.engine.workspace.writeBytesExclusive(origRel, createSampleMutualNdaDocx());

      // Now raise the vault privacy floor to local_only
      const raised = await callRpc(d.url, d.token, 'vault.update', { defaultLocality: 'local_only' });
      expect(raised.ok).toBe(true);

      // Export a brief and check provenance receipt records effective `local_only`, NOT stale `standard`
      const exported = await callRpc<{ path: string }>(d.url, d.token, 'documents.exportBrief', {
        matterId: matter.result!.id,
        brief: {
          title: 'NDA Decision Brief',
          recommendation: 'Sign with minor edits',
          dealSummary: 'Review of confidentiality obligations.',
          keyCommercialTerms: [],
          decisions: [],
        },
      });
      expect(exported.ok).toBe(true);

      const prov = await callRpc<{ receipts: Array<{ receipt: { artifactPath: string; matterLocality?: string } }> }>(
        d.url,
        d.token,
        'documents.provenance',
        { matterId: matter.result!.id },
      );
      expect(prov.ok).toBe(true);
      const briefReceipt = prov.result?.receipts.find(r => r.receipt.artifactPath === exported.result!.path);
      expect(briefReceipt?.receipt.matterLocality).toBe('local_only');
    } finally {
      await d.stop();
    }
  });

  test('B1b: Bedrock & Vertex SDKs in isolated vaults ignore real process.env tokens, GOOGLE_APPLICATION_CREDENTIALS, and gcloud ADC', async () => {
    // Generate synthetic throwaway RSA keys for shell SA vs vault SA (zero real credentials).
    const shellKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    const vaultKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;

    const fakeHome = join(tmp, 'fake-home');
    const gcloudDir = join(fakeHome, '.config', 'gcloud');
    mkdirSync(gcloudDir, { recursive: true });
    writeFileSync(
      join(gcloudDir, 'application_default_credentials.json'),
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'shell-gcloud-client-id',
        client_secret: 'shell-gcloud-client-secret',
        refresh_token: 'shell-gcloud-refresh-token',
      }),
      'utf8',
    );
    const shellSaFile = join(tmp, 'shell-sa.json');
    writeFileSync(
      shellSaFile,
      JSON.stringify({
        type: 'service_account',
        project_id: 'shell-gcp-project',
        client_email: 'shell-sa@shell-gcp-project.iam.gserviceaccount.com',
        private_key: shellKey,
      }),
      'utf8',
    );

    const savedEnv: Record<string, string | undefined> = {};
    const envOverrides: Record<string, string> = {
      HOME: fakeHome,
      AWS_BEARER_TOKEN_BEDROCK: 'shell-bedrock-bearer-must-not-leak',
      AWS_ACCESS_KEY_ID: 'AKIASHELLLEAK1234567',
      AWS_SECRET_ACCESS_KEY: 'shell-aws-secret-must-not-leak',
      AWS_REGION: 'us-west-2',
      GOOGLE_VERTEX_API_KEY: 'shell-vertex-apikey-must-not-leak',
      GOOGLE_APPLICATION_CREDENTIALS: shellSaFile,
      GOOGLE_CLOUD_PROJECT: 'shell-gcp-project',
      GOOGLE_VERTEX_PROJECT: 'shell-gcp-project',
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }

    const originalFetch = globalThis.fetch;
    const capturedRequests: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];

    const stubFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Let local daemon RPC calls pass straight through to the real fetch
      if (url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }
      const headers: Record<string, string> = {};
      const src = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      src.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const rawBody = init?.body;
      const body =
        typeof rawBody === 'string'
          ? rawBody
          : rawBody instanceof URLSearchParams
            ? rawBody.toString()
            : rawBody instanceof Uint8Array
              ? new TextDecoder().decode(rawBody)
              : rawBody instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(rawBody))
                : rawBody != null
                  ? String(rawBody)
                  : undefined;
      capturedRequests.push({ url, headers, body });

      if (url.includes('oauth2.googleapis.com/token')) {
        return Response.json({
          access_token: 'vault-scoped-vertex-oauth-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      // Return deterministic error JSON so runTurn finishes immediately after sending auth headers
      return new Response(JSON.stringify({ error: { message: 'stubbed-provider-response' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    globalThis.fetch = stubFetch;

    const testHomeEnv: NodeJS.ProcessEnv = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };

    try {
      const isoDir = join(tmp, 'b1b-isolated');
      createVault(
        {
          path: isoDir,
          id: 'b1b-iso',
          name: 'B1b Isolated Vault',
          kind: 'company',
          defaultLocality: 'standard',
          credentialScope: 'isolated',
        },
        testHomeEnv,
      );

      const dIso = await startDaemon({
        workspaceRoot: isoDir,
        secrets: memoryStore(),
        env: testHomeEnv,
      });
      try {
        // 1. Bedrock with vault's OWN SigV4 keys + shell process.env.AWS_BEARER_TOKEN_BEDROCK:
        //    must sign with vault's SigV4 key, NEVER send shell Bearer token.
        const cfgBedrock = await callRpc(dIso.url, dIso.token, 'providers.configure', {
          id: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
          extra: { region: 'us-east-1' },
          secrets: {
            accessKeyId: 'AKIAVAULTONLY1234567',
            secretAccessKey: 'vault-only-aws-secret-key',
          },
        });
        expect(cfgBedrock.ok).toBe(true);

        const bedrockThread = await callRpc<{ id: string }>(dIso.url, dIso.token, 'threads.create', {});
        capturedRequests.length = 0;
        for await (const _ev of dIso.engine.runTurn({
          threadId: bedrockThread.result!.id,
          message: 'ping bedrock',
          providerId: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
        })) {
          /* drain */
        }
        const bedrockReq = capturedRequests.find(r => r.url.includes('bedrock-runtime.us-east-1.amazonaws.com'));
        expect(bedrockReq).toBeDefined();
        expect(bedrockReq!.headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAVAULTONLY1234567\//);
        expect(bedrockReq!.headers['authorization']).not.toContain('shell-bedrock-bearer-must-not-leak');
        expect(bedrockReq!.headers['authorization']).not.toContain('AKIASHELLLEAK1234567');

        // 2. Vertex with extra.project ONLY (no vault credentials) MUST be refused even with
        //    process.env.GOOGLE_VERTEX_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, AND gcloud ADC present.
        const vertexRefusedWithEnv = await callRpc(dIso.url, dIso.token, 'providers.configure', {
          id: 'vertex/gemini-2.5-pro',
          extra: { project: 'vault-gcp-project' },
        });
        expect(vertexRefusedWithEnv.ok).toBe(false);
        expect(vertexRefusedWithEnv.message).toMatch(/vault-scoped credentials/i);

        // 3. Vertex with NO shell vars, ONLY ~/.config/gcloud/application_default_credentials.json, MUST still be refused.
        delete process.env['GOOGLE_VERTEX_API_KEY'];
        delete process.env['GOOGLE_APPLICATION_CREDENTIALS'];
        const vertexRefusedGcloudOnly = await callRpc(dIso.url, dIso.token, 'providers.configure', {
          id: 'vertex/gemini-2.5-pro',
          extra: { project: 'vault-gcp-project' },
        });
        expect(vertexRefusedGcloudOnly.ok).toBe(false);
        expect(vertexRefusedGcloudOnly.message).toMatch(/vault-scoped credentials/i);

        // Restore shell Google env vars before testing explicit vault-scoped Vertex credentials
        process.env['GOOGLE_VERTEX_API_KEY'] = 'shell-vertex-apikey-must-not-leak';
        process.env['GOOGLE_APPLICATION_CREDENTIALS'] = shellSaFile;

        // 4. Vertex with vault's OWN secrets.credentialsJson succeeds and authenticates strictly
        //    with the vault service account (ignoring shell GOOGLE_VERTEX_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and gcloud ADC).
        const cfgVertexVault = await callRpc(dIso.url, dIso.token, 'providers.configure', {
          id: 'vertex/gemini-2.5-pro',
          extra: { project: 'vault-gcp-project', location: 'us-central1' },
          secrets: {
            credentialsJson: JSON.stringify({
              type: 'service_account',
              project_id: 'vault-gcp-project',
              client_email: 'vault-sa@vault-gcp-project.iam.gserviceaccount.com',
              private_key: vaultKey,
            }),
          },
        });
        expect(cfgVertexVault.ok).toBe(true);

        const vertexThread = await callRpc<{ id: string }>(dIso.url, dIso.token, 'threads.create', {});
        capturedRequests.length = 0;
        for await (const _ev of dIso.engine.runTurn({
          threadId: vertexThread.result!.id,
          message: 'ping vertex',
          providerId: 'vertex/gemini-2.5-pro',
        })) {
          /* drain */
        }
        const tokenReq = capturedRequests.find(r => r.url.includes('oauth2.googleapis.com/token'));
        expect(tokenReq).toBeDefined();
        // Decode the signed JWT assertion payload to prove it was signed by vault-sa, NOT shell-sa
        const assertion = new URLSearchParams(tokenReq!.body ?? '').get('assertion');
        expect(assertion).toBeTruthy();
        const payloadB64 = assertion!.split('.')[1]!;
        const jwtPayload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { iss?: string };
        expect(jwtPayload.iss).toBe('vault-sa@vault-gcp-project.iam.gserviceaccount.com');

        const vertexReq = capturedRequests.find(r => r.url.includes('aiplatform.googleapis.com'));
        expect(vertexReq).toBeDefined();
        expect(vertexReq!.headers['authorization']).toBe('Bearer vault-scoped-vertex-oauth-token');
        expect(vertexReq!.headers['x-goog-api-key']).toBeUndefined();
      } finally {
        await dIso.stop();
      }

      // 5. shared_local_only vault control: resolves Bedrock & Vertex env credentials from effectiveEnv (not raw process.env).
      const sharedDir = join(tmp, 'b1b-shared');
      createVault(
        {
          path: sharedDir,
          id: 'b1b-shared',
          name: 'B1b Shared Vault',
          kind: 'personal',
          defaultLocality: 'standard',
          credentialScope: 'shared_local_only',
        },
        testHomeEnv,
      );
      const sharedEffectiveEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COUNSEL_OS_HOME: join(tmp, 'home'),
        AWS_BEARER_TOKEN_BEDROCK: 'effective-env-bedrock-bearer',
        GOOGLE_VERTEX_API_KEY: 'effective-env-vertex-key',
      };
      const dShared = await startDaemon({
        workspaceRoot: sharedDir,
        secrets: memoryStore(),
        env: sharedEffectiveEnv,
      });
      try {
        const cfgBedrockShared = await callRpc(dShared.url, dShared.token, 'providers.configure', {
          id: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
          extra: { region: 'us-east-1' },
        });
        expect(cfgBedrockShared.ok).toBe(true);

        const cfgVertexShared = await callRpc(dShared.url, dShared.token, 'providers.configure', {
          id: 'vertex/gemini-2.5-pro',
          extra: { project: 'shared-gcp-project' },
        });
        expect(cfgVertexShared.ok).toBe(true);

        const t1 = await callRpc<{ id: string }>(dShared.url, dShared.token, 'threads.create', {});
        capturedRequests.length = 0;
        for await (const _ev of dShared.engine.runTurn({
          threadId: t1.result!.id,
          message: 'ping shared bedrock',
          providerId: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
        })) {
          /* drain */
        }
        const sharedBedrockReq = capturedRequests.find(r => r.url.includes('bedrock-runtime'));
        expect(sharedBedrockReq?.headers['authorization']).toBe('Bearer effective-env-bedrock-bearer');

        const t2 = await callRpc<{ id: string }>(dShared.url, dShared.token, 'threads.create', {});
        capturedRequests.length = 0;
        for await (const _ev of dShared.engine.runTurn({
          threadId: t2.result!.id,
          message: 'ping shared vertex',
          providerId: 'vertex/gemini-2.5-pro',
        })) {
          /* drain */
        }
        const sharedVertexReq = capturedRequests.find(r => r.url.includes('aiplatform.googleapis.com'));
        expect(sharedVertexReq?.headers['x-goog-api-key']).toBe('effective-env-vertex-key');
      } finally {
        await dShared.stop();
      }
    } finally {
      globalThis.fetch = originalFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('vault.list includes live existsOnDisk and vault.remove forgets entries without deleting files or removing active vault', async () => {
    const activeDir = join(tmp, 'active-vault');
    const inactiveDir = join(tmp, 'inactive-vault');
    const missingDir = join(tmp, 'missing-vault');

    const activeVault = createVault({ path: activeDir, name: 'Active Co', kind: 'company', setActive: true }, env);
    const inactiveVault = createVault({ path: inactiveDir, name: 'Archive Co', kind: 'client' }, env);
    const missingVault = createVault({ path: missingDir, name: 'Stale Synth', kind: 'company' }, env);

    const sentinelPath = join(inactiveDir, 'important-note.md');
    writeFileSync(sentinelPath, 'Synthetic file must remain on disk after forgetting vault.\n', 'utf8');
    rmSync(missingDir, { recursive: true, force: true });

    const d = await startDaemon({
      workspaceRoot: activeDir,
      secrets: memoryStore(),
      env,
      registerInRegistry: true,
    });
    try {
      const listed = await callRpc<{
        activeVaultId?: string;
        vaults: Array<{ id: string; name: string; existsOnDisk: boolean }>;
      }>(d.url, d.token, 'vault.list');
      expect(listed.ok).toBe(true);
      const byId = new Map(listed.result!.vaults.map(v => [v.id, v]));
      expect(byId.get(activeVault.manifest.id)?.existsOnDisk).toBe(true);
      expect(byId.get(inactiveVault.manifest.id)?.existsOnDisk).toBe(true);
      expect(byId.get(missingVault.manifest.id)?.existsOnDisk).toBe(false);

      // Refuses to remove the currently active vault
      const removeActive = await callRpc(d.url, d.token, 'vault.remove', {
        vaultId: activeVault.manifest.id,
      });
      expect(removeActive.ok).toBe(false);
      expect(removeActive.code).toBe('vault_active');

      // Missing isolated vault requires explicit privacy-downgrade confirmation (unmounted drive protection)
      const removeMissingBlocked = await callRpc(d.url, d.token, 'vault.remove', {
        vaultId: missingVault.manifest.id,
      });
      expect(removeMissingBlocked.ok).toBe(false);
      expect(removeMissingBlocked.code).toBe('privacy_downgrade_requires_confirmation');

      // Removes missing vault entry cleanly once confirmed
      const removeMissing = await callRpc<{
        removedVaultId: string;
        registry: { vaults: Array<{ id: string; existsOnDisk: boolean }> };
      }>(d.url, d.token, 'vault.remove', {
        vaultId: missingVault.manifest.id,
        confirmPrivacyDowngrade: true,
      });
      expect(removeMissing.ok).toBe(true);
      expect(removeMissing.result?.removedVaultId).toBe(missingVault.manifest.id);
      expect(removeMissing.result?.registry.vaults.map(v => v.id)).not.toContain(missingVault.manifest.id);

      // Forgets existing non-active vault with intact manifest from vaults.json ONLY (never deletes files on disk!)
      const removeInactive = await callRpc<{
        removedVaultId: string;
        registry: { vaults: Array<{ id: string; existsOnDisk: boolean }> };
      }>(d.url, d.token, 'vault.remove', {
        vaultId: inactiveVault.manifest.id,
      });
      expect(removeInactive.ok).toBe(true);
      expect(removeInactive.result?.registry.vaults.map(v => v.id)).toEqual([activeVault.manifest.id]);
      expect(existsSync(inactiveDir)).toBe(true);
      expect(existsSync(sentinelPath)).toBe(true);
      expect(readFileSync(sentinelPath, 'utf8')).toContain('must remain on disk');

      // Unknown vault returns vault_not_found
      const removeUnknown = await callRpc(d.url, d.token, 'vault.remove', {
        vaultId: 'does-not-exist-vault',
      });
      expect(removeUnknown.ok).toBe(false);
      expect(removeUnknown.code).toBe('vault_not_found');
    } finally {
      await d.stop();
    }
  });

  test('H4 regression: daemon vault.remove refuses to silently drop the privacy floor when vault.json on disk is weaker', async () => {
    const dirA = join(tmp, 'daemon-h4-a');
    const dirF = join(tmp, 'daemon-h4-f');

    createVault({ path: dirA, name: 'Vault A', kind: 'company', setActive: true }, env);
    const vaultF = createVault(
      {
        path: dirF,
        name: 'Vault F',
        kind: 'client',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
      },
      env,
    );

    // Simulate synced-folder tamper weakening F/.counsel/vault.json on disk
    const manifestPathF = join(dirF, '.counsel', 'vault.json');
    const rawF = JSON.parse(readFileSync(manifestPathF, 'utf8')) as Record<string, unknown>;
    rawF['defaultLocality'] = 'standard';
    rawF['credentialScope'] = 'shared_local_only';
    writeFileSync(manifestPathF, JSON.stringify(rawF, null, 2), 'utf8');

    const dA = await startDaemon({
      workspaceRoot: dirA,
      secrets: memoryStore(),
      env,
      registerInRegistry: true,
    });
    try {
      const blocked = await callRpc(dA.url, dA.token, 'vault.remove', {
        vaultId: vaultF.manifest.id,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.code).toBe('privacy_downgrade_requires_confirmation');
      expect(blocked.message).toContain('defaultLocality: local_only → standard');
      expect(blocked.message).toContain('credentialScope: isolated → shared_local_only');
    } finally {
      await dA.stop();
    }

    // Starting daemon on F still enforces the H4 local_only floor because removal was refused
    const dF = await startDaemon({
      workspaceRoot: dirF,
      secrets: memoryStore(),
      env,
      registerInRegistry: false,
    });
    try {
      expect(dF.engine.getWorkspaceLocality()).toBe('local_only');
    } finally {
      await dF.stop();
    }

    // Confirmed downgrade from daemon on A removes F cleanly
    const dA2 = await startDaemon({
      workspaceRoot: dirA,
      secrets: memoryStore(),
      env,
      registerInRegistry: true,
    });
    try {
      const confirmed = await callRpc(dA2.url, dA2.token, 'vault.remove', {
        vaultId: vaultF.manifest.id,
        confirmPrivacyDowngrade: true,
      });
      expect(confirmed.ok).toBe(true);
      expect(loadVaultRegistry(env).vaults.some(v => v.id === vaultF.manifest.id)).toBe(false);
    } finally {
      await dA2.stop();
    }
  });

  test('daemon vault.remove refuses removing reg.activeVaultId even when a different vault daemon receives the RPC', async () => {
    const dirA = join(tmp, 'multi-daemon-a');
    const dirB = join(tmp, 'multi-daemon-b');

    createVault({ path: dirA, name: 'Daemon A Vault', kind: 'company' }, env);
    const vaultB = createVault({ path: dirB, name: 'Daemon B Active Vault', kind: 'client', setActive: true }, env);

    // Start daemon on A without overriding reg.activeVaultId (so activeVaultId stays B)
    const dA = await startDaemon({
      workspaceRoot: dirA,
      secrets: memoryStore(),
      env,
      registerInRegistry: false,
    });
    try {
      expect(loadVaultRegistry(env).activeVaultId).toBe(vaultB.manifest.id);

      const rmExact = await callRpc(dA.url, dA.token, 'vault.remove', {
        vaultId: vaultB.manifest.id,
      });
      expect(rmExact.ok).toBe(false);
      expect(rmExact.code).toBe('vault_active');

      const rmUpper = await callRpc(dA.url, dA.token, 'vault.remove', {
        vaultId: vaultB.manifest.id.toUpperCase(),
      });
      expect(rmUpper.ok).toBe(false);
      expect(rmUpper.code).toBe('vault_active');

      // B row and activeVaultId remain intact in vaults.json
      const regAfter = loadVaultRegistry(env);
      expect(regAfter.activeVaultId).toBe(vaultB.manifest.id);
      expect(regAfter.vaults.some(v => v.id === vaultB.manifest.id)).toBe(true);
    } finally {
      await dA.stop();
    }
  });
});
