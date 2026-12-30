import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readZipArchive } from '@counsel-os/documents';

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
    expect(createdJson.manifest.id).toBe('acme-legal');
    expect(createdJson.manifest.kind).toBe('company');
    expect(createdJson.manifest.defaultLocality).toBe('local_only');

    const listed = runCliSubprocess(['vault', 'list', '--json'], env);
    expect(listed.code).toBe(0);
    const reg = JSON.parse(listed.stdout) as { vaults: Array<{ id: string; name: string }> };
    expect(reg.vaults).toHaveLength(1);
    expect(reg.vaults[0]?.id).toBe('acme-legal');

    // Run docket referencing the vault by id AND by name
    const docketById = runCliSubprocess(['docket', '--vault', 'acme-legal', '--json'], env);
    expect(docketById.code).toBe(0);
    expect(JSON.parse(docketById.stdout).windowDays).toBe(60);

    const docketByName = runCliSubprocess(['docket', '--vault', 'Acme Legal', '--json'], env);
    expect(docketByName.code).toBe(0);

    // Export sanitized zip via --vault
    const outZip = join(tmp, 'acme-export.zip');
    const exported = runCliSubprocess(['vault', 'export', '--vault', 'acme-legal', '--out', outZip, '--json'], env);
    expect(exported.code).toBe(0);
    expect(existsSync(outZip)).toBe(true);
    const entries = readZipArchive(new Uint8Array(readFileSync(outZip)));
    expect(entries['EXPORT_MANIFEST.json']).toBeDefined();
    expect(entries['vault.json']).toBeDefined();
    expect(Object.keys(entries).some(k => k.includes('state.db'))).toBe(false);

    // Rejects unknown vault and mutually exclusive --vault + --workspace
    expect(runCliSubprocess(['docket', '--vault', 'nonexistent'], env).code).toBe(1);
    expect(runCliSubprocess(['docket', '--vault', 'acme-legal', '--workspace', vaultDir], env).code).toBe(2);
  });
});
