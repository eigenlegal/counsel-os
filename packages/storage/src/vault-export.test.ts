import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultExportManifest } from '@counsel-os/contracts';
import { readZipArchive } from '@counsel-os/documents';
import { createVault } from '@counsel-os/platform';
import { StateDb } from './db';
import { exportVaultZip } from './vault-export';
import { sha256Bytes, WorkspaceStore } from './workspace';

describe('sanitized vault export (.zip)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'counsel-export-'));
    env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('exports practice/, counterparties/, matters/, sanitized vault.json, and SHA-256 EXPORT_MANIFEST.json while excluding state.db, snapshots, symlinks, and secrets', () => {
    const root = join(tmp, 'acme-vault');
    const { manifest } = createVault(
      {
        path: root,
        name: 'Acme Corporate Vault',
        kind: 'company',
        principal: 'Acme Industries LLC',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
      },
      env,
    );

    const ws = new WorkspaceStore(root);
    ws.ensureLayout();
    ws.writeText('practice/practice.md', '# Acme Playbook\n\nCap liability at 12 months fees.\n');
    ws.writeText('counterparties/northstar.md', '# Northstar Vendor\n\nPrefers Delaware law.\n');
    ws.writeText('matters/msa-2026/matter.md', '---\ntitle: "Northstar MSA"\nlocality: local_only\n---\n\n# Northstar MSA\n');
    ws.writeText('matters/msa-2026/notes.txt', 'Key negotiation notes.');

    // Populate runtime caches, snapshots, backups, secret files, and a symlink that MUST be excluded
    const db = StateDb.forWorkspace(ws.root);
    db.createMatter({ title: 'Northstar MSA', locality: 'local_only' });
    db.close();
    mkdirSync(join(ws.root, '.counsel', 'snapshots'), { recursive: true });
    writeFileSync(join(ws.root, '.counsel', 'snapshots', 'redline-snap.docx'), 'snapshot-bytes');
    writeFileSync(join(ws.root, '.counsel', 'backups', 'old.bak'), 'backup-bytes');
    mkdirSync(join(ws.root, 'matters', 'msa-2026', 'snapshots'), { recursive: true });
    writeFileSync(join(ws.root, 'matters', 'msa-2026', 'snapshots', 'temp.docx'), 'matter-snapshot');
    writeFileSync(join(ws.root, 'matters', 'msa-2026', 'secrets.json'), '{"apiKey":"SUPER-SECRET-TOKEN"}');
    writeFileSync(join(ws.root, 'matters', 'msa-2026', '.env'), 'OPENAI_API_KEY=sk-secret');
    writeFileSync(join(ws.root, 'matters', 'msa-2026', 'cache.sqlite'), 'sqlite-junk');

    const outsideSecret = join(tmp, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'DO-NOT-EXPORT-SYMLINK');
    symlinkSync(outsideSecret, join(ws.root, 'matters', 'msa-2026', 'linked-secret.txt'));

    const res = exportVaultZip(ws, {
      ...manifest,
      providers: [
        {
          id: 'openai-compatible/custom',
          baseURL: 'https://u:pw@proxy.example.com/v1?api_key=EXPORT_PROV_SECRET#h',
        },
      ],
      mcpServers: [
        {
          id: 'stdio-mcp',
          name: 'Stdio MCP',
          transport: 'stdio',
          command: 'npx',
          args: ['--api-key', 'EXPORT_MCP_ARG_SECRET'],
          enabled: true,
          locality: 'local',
          enterpriseApproved: false,
          mutating: true,
        },
        {
          id: 'http-mcp',
          name: 'HTTP MCP',
          transport: 'http',
          url: 'https://user:pass@dms.example.com/s/EXPORT_MCP_PATH_SECRET/mcp?token=EXPORT_MCP_URL_SECRET#frag',
          enabled: true,
          locality: 'cloud',
          enterpriseApproved: false,
          mutating: true,
        },
      ],
    });
    expect(res.fileName).toMatch(/^acme-corporate-vault-[0-9a-f]{8}-export-\d{4}-\d{2}-\d{2}\.zip$/);

    const unzipped = readZipArchive(res.zipBytes);
    const paths = Object.keys(unzipped).sort();

    // Included files
    expect(paths).toContain('practice/practice.md');
    expect(paths).toContain('counterparties/northstar.md');
    expect(paths).toContain('matters/msa-2026/matter.md');
    expect(paths).toContain('matters/msa-2026/notes.txt');
    expect(paths).toContain('vault.json');
    expect(paths).toContain('EXPORT_MANIFEST.json');

    // Explicitly excluded caches, snapshots, secrets, and symlinks
    expect(paths.some(p => p.includes('.counsel/'))).toBe(false);
    expect(paths.some(p => p.includes('state.db'))).toBe(false);
    expect(paths.some(p => p.includes('snapshots'))).toBe(false);
    expect(paths.some(p => p.includes('backups'))).toBe(false);
    expect(paths.some(p => p.endsWith('secrets.json'))).toBe(false);
    expect(paths.some(p => p.endsWith('.env'))).toBe(false);
    expect(paths.some(p => p.endsWith('.sqlite'))).toBe(false);
    expect(paths.some(p => p.includes('linked-secret.txt'))).toBe(false);

    // Verify zero secret strings anywhere in the archive payload (including MCP args & URLs, B3)
    const decoder = new TextDecoder();
    for (const bytes of Object.values(unzipped)) {
      const text = decoder.decode(bytes);
      expect(text).not.toContain('SUPER-SECRET-TOKEN');
      expect(text).not.toContain('sk-secret');
      expect(text).not.toContain('DO-NOT-EXPORT-SYMLINK');
      expect(text).not.toContain('EXPORT_PROV_SECRET');
      expect(text).not.toContain('EXPORT_MCP_ARG_SECRET');
      expect(text).not.toContain('EXPORT_MCP_PATH_SECRET');
      expect(text).not.toContain('EXPORT_MCP_URL_SECRET');
      expect(text).not.toContain('user:pass');
    }
    const exportedVault = JSON.parse(decoder.decode(unzipped['vault.json']!)) as {
      mcpServers: Array<{ id: string; url?: string; args?: string[] }>;
    };
    expect(exportedVault.mcpServers.find(s => s.id === 'http-mcp')?.url).toBe('https://dms.example.com');
    expect(exportedVault.mcpServers.find(s => s.id === 'stdio-mcp')?.args).toBeUndefined();

    // Verify EXPORT_MANIFEST.json schema and exact SHA-256 inventory for every exported file
    const parsedManifest = VaultExportManifest.parse(JSON.parse(decoder.decode(unzipped['EXPORT_MANIFEST.json']!)));
    expect(parsedManifest.vaultId).toBe(manifest.id);
    expect(parsedManifest.kind).toBe('company');
    expect(parsedManifest.principal).toBe('Acme Industries LLC');
    expect(parsedManifest.defaultLocality).toBe('local_only');
    expect(parsedManifest.fileCount).toBe(parsedManifest.files.length);
    expect(parsedManifest.excluded).toContain('.counsel/state.db*');
    expect(parsedManifest.excluded).toContain('oauth_tokens');

    for (const item of parsedManifest.files) {
      const bytes = unzipped[item.path];
      expect(bytes).toBeDefined();
      expect(bytes!.byteLength).toBe(item.bytes);
      expect(sha256Bytes(bytes!)).toBe(item.sha256);
    }
  });
});
