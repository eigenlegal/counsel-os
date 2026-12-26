import { describe, expect, test } from 'bun:test';
import {
  buildOAuthAuthorizeUrl,
  createPkceChallenge,
  downloadDriveFile,
  downloadOneDriveFile,
  exchangeAuthorizationCode,
  ExternalMcpManager,
  googleDriveOAuthConfig,
  listDriveFiles,
  listOneDriveFiles,
  microsoft365OAuthConfig,
  OAuthStateStore,
  resolveMcpServerLocality,
} from './index';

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
      }),
    ).toBe('cloud');

    expect(
      resolveMcpServerLocality({
        id: 'local-http',
        name: 'Local HTTP MCP',
        transport: 'http',
        url: 'http://127.0.0.1:8787/mcp',
        enabled: true,
        locality: 'local',
        enterpriseApproved: false,
        mutating: false,
      }),
    ).toBe('local');
  });

  test('ExternalMcpManager validates URLs and manages server lifecycle', async () => {
    const mgr = new ExternalMcpManager();
    expect(() =>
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
    ).toThrow('Unsafe MCP server URL');

    const added = mgr.addOrUpdate({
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
    expect(await mgr.remove('qmd')).toBe(true);
    expect(mgr.listStatus()).toHaveLength(0);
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
