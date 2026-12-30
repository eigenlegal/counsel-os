import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bumpVersions, checkVersions } from './bump-version';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFixtureRepo(initial = '2.0.0-alpha.0'): string {
  const root = mkdtempSync(join(tmpdir(), 'counsel-bump-version-'));
  tempDirs.push(root);

  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'counsel-os', version: initial }, null, 2) + '\n',
    'apps/desktop/package.json': JSON.stringify({ name: '@counsel-os/desktop', version: initial }, null, 2) + '\n',
    'packages/contracts/package.json': JSON.stringify({ name: '@counsel-os/contracts', version: initial }, null, 2) + '\n',
    'apps/daemon/src/index.ts': `export const DAEMON_VERSION = '${initial}';\n`,
    'packages/mcp-server/src/index.ts': `const server = new McpServer({ name: 'counsel-os', version: '${initial}' });\n`,
    'packages/connectors/src/mcp/mcp-client.ts': `const client = new Client({ name: 'counsel-os-client', version: '${initial}' }, { capabilities: {} });\n`,
  };

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

describe('bump-version', () => {
  test('checkVersions passes on synchronized repo and detects drift', () => {
    const root = createFixtureRepo('2.0.0-alpha.0');
    const ok = checkVersions(root);
    expect(ok.ok).toBe(true);
    expect(ok.expected).toBe('2.0.0-alpha.0');
    expect(ok.total).toBe(6);

    writeFileSync(join(root, 'apps/daemon/src/index.ts'), "export const DAEMON_VERSION = '2.0.1';\n");
    const drifted = checkVersions(root);
    expect(drifted.ok).toBe(false);
    expect(drifted.mismatches).toEqual([{ relPath: 'apps/daemon/src/index.ts', version: '2.0.1' }]);
  });

  test('bumpVersions updates all package.json and TS literals atomically and validates semver', () => {
    const root = createFixtureRepo('2.0.0-alpha.0');
    expect(() => bumpVersions(root, 'v2.0.0')).toThrow('Invalid semver');

    const dry = bumpVersions(root, '2.0.0', { dryRun: true });
    expect(dry.length).toBe(6);
    expect(checkVersions(root).expected).toBe('2.0.0-alpha.0');

    const changed = bumpVersions(root, '2.0.0');
    expect(changed.length).toBe(6);
    const verified = checkVersions(root);
    expect(verified.ok).toBe(true);
    expect(verified.expected).toBe('2.0.0');
    expect(readFileSync(join(root, 'packages/connectors/src/mcp/mcp-client.ts'), 'utf8')).toContain(
      "version: '2.0.0'",
    );
  });
});
