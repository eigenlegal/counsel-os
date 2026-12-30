import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bumpVersions, checkReleaseTag, checkVersions } from './bump-version';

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

  test('checkReleaseTag enforces exact v<version> match and rejects empty tags unless allowEmpty', () => {
    const root = createFixtureRepo('2.0.0-alpha.0');

    expect(checkReleaseTag(root, { tag: 'v2.0.0-alpha.0' })).toEqual({
      ok: true,
      version: '2.0.0-alpha.0',
      tag: 'v2.0.0-alpha.0',
    });

    const mismatch = checkReleaseTag(root, { tag: 'v2.0.0' });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error).toContain('does not match package version "2.0.0-alpha.0"');

    const emptyStrict = checkReleaseTag(root, { tag: '' });
    expect(emptyStrict.ok).toBe(false);
    expect(emptyStrict.error).toContain('Release tag is required');

    expect(checkReleaseTag(root, { tag: '', allowEmpty: true })).toEqual({
      ok: true,
      version: '2.0.0-alpha.0',
      tag: null,
    });

    const dryRunMismatch = checkReleaseTag(root, { tag: 'v2.0.0', allowEmpty: true });
    expect(dryRunMismatch.ok).toBe(false);

    writeFileSync(join(root, 'apps/daemon/src/index.ts'), "export const DAEMON_VERSION = '2.0.1';\n");
    const drifted = checkReleaseTag(root, { tag: 'v2.0.0-alpha.0' });
    expect(drifted.ok).toBe(false);
    expect(drifted.error).toContain('Version drift detected');
  });
});
