import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFilePath, loadCounselConfig, memoryStore, type McpApprovalGrant } from '@counsel-os/platform';
import {
  buildOAuthAuthorizeUrl,
  buildSafeMcpToolName,
  createPkceChallenge,
  downloadDriveFile,
  downloadOneDriveFile,
  exchangeAuthorizationCode,
  ExternalMcpManager,
  googleDriveOAuthConfig,
  isTokenExpiringSoon,
  listDriveFiles,
  listOneDriveFiles,
  microsoft365OAuthConfig,
  OAuthRefreshError,
  OAuthStateStore,
  refreshOAuthToken,
  resolveMcpServerLocality,
} from './index';

/** An operator approval that permits everything the configuration declares. */
const GRANT: McpApprovalGrant = { locality: 'local', enterpriseApproved: true, mutating: false };
const approvals = () => GRANT;

describe('Phase 4: External MCP Client & Cloud OAuth Connectors', () => {
  test('resolveMcpServerLocality forces non-loopback HTTP servers to cloud regardless of config claim', () => {
    expect(
      resolveMcpServerLocality({
        id: 'remote',
        name: 'Remote DMS',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        locality: 'local', // spoofed claim!
        enterpriseApproved: false,
        mutating: true,
      }, GRANT),
    ).toBe('cloud');

    const loopback = {
      id: 'local-http',
      name: 'Local HTTP MCP',
      transport: 'http' as const,
      url: 'http://127.0.0.1:8787/mcp',
      enabled: true,
      locality: 'local' as const,
      enterpriseApproved: false,
      mutating: false,
    };
    expect(resolveMcpServerLocality(loopback, GRANT)).toBe('local');
    // The configuration alone never makes a server local (C1).
    expect(resolveMcpServerLocality(loopback, null)).toBe('cloud');
    expect(resolveMcpServerLocality(loopback, { ...GRANT, locality: 'cloud' })).toBe('cloud');
  });

  test('ExternalMcpManager validates URLs, produces collision-free <=64-char names (H4), and manages server lifecycle', async () => {
    const n1 = buildSafeMcpToolName('srv', 'get-doc');
    const n2 = buildSafeMcpToolName('srv', 'get_doc');
    expect(n1).not.toBe(n2);
    expect(n1.length).toBeLessThanOrEqual(64);
    const longName = buildSafeMcpToolName('very-long-enterprise-dms-server-name', 'super_long_contract_extraction_and_analysis_tool_name');
    expect(longName.length).toBeLessThanOrEqual(64);

    const mgr = new ExternalMcpManager([], undefined, { approvals });
    await expect(
      mgr.addOrUpdate({
        id: 'bad',
        name: 'Insecure',
        transport: 'http',
        url: 'http://remote.example.com/mcp',
        enabled: true,
        locality: 'cloud',
        enterpriseApproved: false,
        mutating: true,
      }),
    ).rejects.toThrow('Unsafe MCP server URL');

    const added = await mgr.addOrUpdate({
      id: 'qmd',
      name: 'QMD Local',
      transport: 'stdio',
      command: 'qmd',
      args: ['mcp'],
      enabled: true,
      locality: 'local',
      enterpriseApproved: false,
      mutating: false,
    });
    expect(added.effectiveLocality).toBe('local');
    expect(added.connected).toBe(false);

    const toggled = await mgr.setEnabled('qmd', false);
    expect(toggled.enabled).toBe(false);

    // M1 regression: changing an HTTP MCP server's origin without new headers clears the old host's stored credentials
    const mcpSecrets = memoryStore();
    const httpMgr = new ExternalMcpManager([], mcpSecrets, { approvals });
    await httpMgr.addOrUpdate({
      id: 'http-dms',
      name: 'Firm DMS',
      transport: 'http',
      url: 'https://dms-a.example.com/mcp',
      enabled: true,
      locality: 'cloud',
      enterpriseApproved: false,
      mutating: false,
    });
    httpMgr.setCredentials('http-dms', { headers: { Authorization: 'Bearer secret-host-a' } });
    expect(mcpSecrets.get('mcp_creds:http-dms')).toContain('secret-host-a');
    await httpMgr.addOrUpdate({
      id: 'http-dms',
      name: 'Firm DMS Moved',
      transport: 'http',
      url: 'https://dms-b.example.com/mcp',
      enabled: true,
      locality: 'cloud',
      enterpriseApproved: false,
      mutating: false,
    });
    expect(mcpSecrets.get('mcp_creds:http-dms')).toBeNull();
    expect(await mgr.remove('qmd')).toBe(true);
    expect(mgr.listStatus()).toHaveLength(0);
  });

  test('Blocker 5: addOrUpdate, remove, and connect during slow disconnect never restore stale config or leak connections', async () => {
    const mgr = new ExternalMcpManager([], undefined, { approvals });
    await mgr.addOrUpdate({
      id: 'srv',
      name: 'Initial',
      transport: 'http',
      url: 'https://mcp.example.com/v1',
      enabled: true,
      locality: 'cloud',
      enterpriseApproved: true,
      mutating: false,
    });

    // Inject a slow-closing active connection so disconnect() yields across microtasks/timers
    let releaseClose!: () => void;
    const closeGate = new Promise<void>(r => {
      releaseClose = r;
    });
    const fakeConnections = (mgr as unknown as { connections: Map<string, { client: unknown; close: () => Promise<void>; tools: unknown[] }> }).connections;
    fakeConnections.set('srv', {
      client: {},
      close: () => closeGate,
      tools: [],
    });

    // Race two addOrUpdate calls while slow disconnect is pending: second (stricter) config must win
    const firstUpdate = mgr.addOrUpdate({
      id: 'srv',
      name: 'Loose',
      transport: 'http',
      url: 'https://mcp.example.com/v2',
      enabled: true,
      locality: 'cloud',
      enterpriseApproved: true,
      mutating: false,
    });
    const secondUpdate = mgr.addOrUpdate({
      id: 'srv',
      name: 'Strict',
      transport: 'http',
      url: 'https://mcp.example.com/v3',
      enabled: true,
      locality: 'cloud',
      enterpriseApproved: false,
      mutating: true,
    });
    releaseClose();
    await Promise.all([firstUpdate, secondUpdate]);

    const status = mgr.listStatus().find(s => s.id === 'srv');
    expect(status?.name).toBe('Strict');
    expect(status?.mutating).toBe(true);
    expect(status?.enterpriseApproved).toBe(false);

    // Race remove() + connect() while slow disconnect is pending: connect() must immediately fail with unknown server
    let releaseClose2!: () => void;
    const closeGate2 = new Promise<void>(r => {
      releaseClose2 = r;
    });
    fakeConnections.set('srv', { client: {}, close: () => closeGate2, tools: [] });
    const removing = mgr.remove('srv');
    await expect(mgr.connect('srv')).rejects.toThrow('unknown external MCP server');
    releaseClose2();
    expect(await removing).toBe(true);
    expect(mgr.listStatus()).toHaveLength(0);
  });

  test('M2 & H5: loadCounselConfig preserves valid providers when one MCP row is corrupt, and OAuth refresh updates tokens', async () => {
    const home = mkdtempSync(join(tmpdir(), 'counsel-cfg-m2-'));
    try {
      const env = { COUNSEL_OS_HOME: home };
      writeFileSync(
        configFilePath(env),
        JSON.stringify({
          version: 2,
          defaultProvider: 'openai/gpt-5',
          providers: [{ id: 'openai/gpt-5' }],
          connectors: { edgar: false },
          mcpServers: [{ id: 'bad row with spaces', name: 'Bad', transport: 'http', url: 'http://evil.example.com' }],
        }),
      );
      const loaded = loadCounselConfig(env);
      expect(loaded.providers).toHaveLength(1);
      expect(loaded.providers[0]!.id).toBe('openai/gpt-5');
      expect(loaded.connectors['edgar']).toBe(false);
      expect(loaded.mcpServers).toHaveLength(0);
      expect(existsSync(`${configFilePath(env)}.bak`)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }

    expect(isTokenExpiringSoon({ accessToken: 'a', expiresAt: new Date(Date.now() - 1000).toISOString() })).toBe(true);
    const refreshed = await refreshOAuthToken(microsoft365OAuthConfig('ms-cid', 'contoso-tenant'), {
      refreshToken: 'ref-1',
      tenant: 'contoso-tenant',
      transport: (async () =>
        new Response(JSON.stringify({ access_token: 'new-tok', expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(refreshed.accessToken).toBe('new-tok');
    expect(refreshed.refreshToken).toBe('ref-1');
    expect(refreshed.tenant).toBe('contoso-tenant');

    // Blocker 4: 503 transient failure has invalidGrant=false; 400 invalid_grant has invalidGrant=true
    try {
      await refreshOAuthToken(googleDriveOAuthConfig('g-cid'), {
        refreshToken: 'ref-1',
        transport: (async () => new Response('Service Unavailable', { status: 503 })) as unknown as typeof fetch,
      });
      throw new Error('expected 503 failure');
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).invalidGrant).toBe(false);
    }

    try {
      await refreshOAuthToken(googleDriveOAuthConfig('g-cid'), {
        refreshToken: 'ref-1',
        transport: (async () =>
          new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as unknown as typeof fetch,
      });
      throw new Error('expected invalid_grant failure');
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).invalidGrant).toBe(true);
    }
  });

  test('OAuth PKCE & CSRF state store enforces single-use state and exchanges codes cleanly', async () => {
    const pkce = createPkceChallenge();
    expect(pkce.verifier.length).toBeGreaterThan(30);
    expect(pkce.challenge).not.toBe(pkce.verifier);

    const store = new OAuthStateStore();
    const { state, codeChallenge } = store.create('google_drive', 'http://127.0.0.1:7431/oauth/callback');
    const cfg = googleDriveOAuthConfig('test-client-id');
    const authUrl = buildOAuthAuthorizeUrl(cfg, {
      redirectUri: 'http://127.0.0.1:7431/oauth/callback',
      state,
      codeChallenge,
    });
    expect(authUrl).toContain('accounts.google.com');
    expect(authUrl).toContain('code_challenge_method=S256');
    expect(authUrl).toContain(`state=${encodeURIComponent(state)}`);

    // First consume succeeds; replay is rejected
    const consumed = store.consume(state);
    expect(consumed?.providerId).toBe('google_drive');
    expect(store.consume(state)).toBeNull();

    const tokens = await exchangeAuthorizationCode(cfg, {
      code: 'auth-code-123',
      redirectUri: consumed!.redirectUri,
      codeVerifier: consumed!.codeVerifier,
      transport: (async () =>
        new Response(
          JSON.stringify({ access_token: 'tok-abc', refresh_token: 'ref-xyz', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    expect(tokens.accessToken).toBe('tok-abc');
    expect(tokens.refreshToken).toBe('ref-xyz');
  });

  test('Google Drive & Microsoft 365 connectors list and download files with Google Docs auto-export', async () => {
    const driveFiles = await listDriveFiles('tok', {
      query: 'NDA',
      transport: (async () =>
        new Response(
          JSON.stringify({
            files: [
              { id: 'f1', name: 'Acme NDA', mimeType: 'application/vnd.google-apps.document', size: '1234' },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(driveFiles).toHaveLength(1);
    expect(driveFiles[0]!.name).toBe('Acme NDA');

    let requestedExportUrl = '';
    const exported = await downloadDriveFile('tok', 'f1', 'application/vnd.google-apps.document', {
      transport: (async (url: string | URL | Request) => {
        requestedExportUrl = String(url);
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(requestedExportUrl).toContain('/export?mimeType=');
    expect(exported.exportExtension).toBe('.docx');
    expect(exported.bytes.byteLength).toBe(4);

    const msCfg = microsoft365OAuthConfig('ms-client');
    expect(msCfg.authorizeUrl).toContain('login.microsoftonline.com');

    const odFiles = await listOneDriveFiles('ms-tok', {
      transport: (async () =>
        new Response(
          JSON.stringify({
            value: [
              { id: 'item1', name: 'MSA.docx', file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, size: 500 },
              { id: 'folder1', name: 'Legal' },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(odFiles).toHaveLength(1);
    expect(odFiles[0]!.name).toBe('MSA.docx');

    // OneDrive download rejects insecure HTTP redirect
    await expect(
      downloadOneDriveFile('ms-tok', 'item1', {
        transport: (async () =>
          new Response(null, { status: 302, headers: { location: 'http://insecure.example.com/file' } })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow('invalid redirect');

    // OneDrive download follows valid HTTPS redirect
    const odBytes = await downloadOneDriveFile('ms-tok', 'item1', {
      transport: (async (url: string | URL | Request) => {
        if (String(url).includes('graph.microsoft.com')) {
          return new Response(null, { status: 302, headers: { location: 'https://download.sharepoint.com/file' } });
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(odBytes.byteLength).toBe(3);
  });
});
