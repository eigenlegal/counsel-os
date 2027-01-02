import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tmp: string;
let vault: string;
let env: NodeJS.ProcessEnv;
let sentinel: string;

const cli = (...args: string[]) => {
  const p = Bun.spawnSync(['bun', join(import.meta.dir, 'index.ts'), ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-cli-mcp-'));
  vault = join(tmp, 'vault');
  sentinel = join(tmp, 'started');
  env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home'), COUNSEL_OS_SECRETS: 'file' };
  expect(cli('vault', 'create', 'Approvals', '--path', vault).code).toBe(0);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setServer(command: string): void {
  const file = join(vault, '.counsel/vault.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const server = { id: 'srv', name: 'Server', transport: 'stdio', command: '/bin/sh', args: ['-c', command] };
  writeFileSync(file, JSON.stringify({ ...manifest, mcpServers: [server] }));
}
const status = () =>
  (JSON.parse(cli('mcp', 'list', '--workspace', vault, '--json').stdout) as Array<{ approved: boolean; configHash: string }>)[0]!;

describe('C1: counsel-os mcp list | approve | revoke', () => {
  test('an approval needs the hash of the configuration, and nothing starts', () => {
    setServer(`touch '${sentinel}' \u001b[2K`);
    const { approved, configHash } = status();
    expect(approved).toBe(false);

    const list = cli('mcp', 'list', '--workspace', vault).stdout;
    expect(list).toContain('not approved');
    expect(list).toContain(configHash);
    expect(list).not.toContain('\u001b');

    const missing = cli('mcp', 'approve', 'srv', '--workspace', vault);
    expect([missing.code, missing.stderr]).toEqual([2, expect.stringContaining('--config-hash')]);
    expect(cli('mcp', 'approve', 'srv', '--workspace', vault, '--config-hash', '0'.repeat(64)).code).toBe(1);
    expect(status().approved).toBe(false);

    expect(cli('mcp', 'approve', 'srv', '--workspace', vault, '--config-hash', configHash).code).toBe(0);
    expect(status().approved).toBe(true);

    // A changed command in the vault file removes the approval.
    setServer('echo changed');
    expect(status().approved).toBe(false);
    setServer(`touch '${sentinel}' \u001b[2K`);
    expect(status().approved).toBe(true);

    expect(cli('mcp', 'revoke', 'srv', '--workspace', vault).code).toBe(0);
    expect(status().approved).toBe(false);
    expect(cli('mcp', 'start', '--workspace', vault).code).toBe(2);
    expect(existsSync(sentinel)).toBe(false);
  }, 30_000);
});

describe('H4: counsel-os vault create', () => {
  test('refuses a weaker policy in a recorded folder without the confirmation flag', () => {
    const strict = join(tmp, 'strict');
    expect(cli('vault', 'create', 'Strict', '--path', strict, '--locality', 'local_only').code).toBe(0);
    rmSync(join(strict, '.counsel/vault.json'));
    const refused = cli('vault', 'create', 'Strict', '--path', strict, '--locality', 'standard');
    expect([refused.code, refused.stderr]).toEqual([1, expect.stringContaining('--confirm-privacy-downgrade')]);
    expect(
      cli('vault', 'create', 'Strict', '--path', strict, '--locality', 'standard', '--confirm-privacy-downgrade').code,
    ).toBe(0);
  }, 30_000);
});

describe('M2: counsel-os providers attest | attestations | revoke', () => {
  test('attests, lists, and revokes custom loopback gateways on this machine while rejecting non-loopback URLs', () => {
    const bad = cli('providers', 'attest', 'https://api.openai.com/v1');
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/loopback/i);

    const added = cli('providers', 'attest', 'http://127.0.0.1:11435/', '--json');
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout).baseURL).toBe('http://127.0.0.1:11435');

    const listed = cli('providers', 'attestations', '--json');
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      expect.objectContaining({ baseURL: 'http://127.0.0.1:11435' }),
    ]);

    const revoked = cli('providers', 'revoke', 'http://127.0.0.1:11435', '--json');
    expect(revoked.code).toBe(0);
    expect(JSON.parse(revoked.stdout)).toMatchObject({ revoked: true });

    const after = cli('providers', 'attestations', '--json');
    expect(after.code).toBe(0);
    expect(JSON.parse(after.stdout)).toEqual([]);
  }, 30_000);
});
