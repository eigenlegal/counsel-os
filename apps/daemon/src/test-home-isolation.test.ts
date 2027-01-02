import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SELF_REL_PATH = relative(REPO_ROOT, import.meta.filename);

function collectFiles(dir: string, predicate: (relPath: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'release' || entry.name === '.git') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, predicate, out);
    } else {
      const rel = relative(REPO_ROOT, full);
      if (predicate(rel)) out.push(rel);
    }
  }
  return out;
}

describe('COUNSEL_OS_HOME test & harness isolation guard', () => {
  test('running vault, daemon, and CLI test suites with COUNSEL_OS_HOME unset never mutates $HOME/.counsel-os/vaults.json', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'counsel-home-isolation-guard-'));
    try {
      const counselDir = join(fakeHome, '.counsel-os');
      mkdirSync(counselDir, { recursive: true, mode: 0o700 });
      const sentinelVaultsPath = join(counselDir, 'vaults.json');
      const sentinelPayload = `${JSON.stringify(
        {
          version: 1,
          activeVaultId: 'sentinel-real-vault-00000000',
          vaults: [
            {
              id: 'sentinel-real-vault-00000000',
              name: 'Sentinel Operator Vault',
              kind: 'personal',
              path: join(fakeHome, 'SentinelVault'),
              defaultLocality: 'local_only',
              autonomyCeiling: 'L2',
              credentialScope: 'isolated',
            },
          ],
        },
        null,
        2,
      )}\n`;
      writeFileSync(sentinelVaultsPath, sentinelPayload, { mode: 0o600 });

      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) childEnv[k] = v;
      }
      childEnv['HOME'] = fakeHome;
      delete childEnv['COUNSEL_OS_HOME'];
      childEnv['COUNSEL_OS_SECRETS'] = 'file';

      const targets = [
        'packages/platform/src/vaults.test.ts',
        'apps/daemon/src/process-rpc.test.ts',
        'apps/daemon/src/kernel-rpc.test.ts',
        'apps/cli/src/cli-vault.test.ts',
      ];
      const proc = Bun.spawnSync(['bun', 'test', ...targets], {
        cwd: REPO_ROOT,
        env: childEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (proc.exitCode !== 0) {
        throw new Error(
          `Isolated test run failed (code=${proc.exitCode}):\nstdout=${proc.stdout.toString()}\nstderr=${proc.stderr.toString()}`,
        );
      }

      // Real home vaults.json must be byte-for-byte unchanged
      const after = readFileSync(sentinelVaultsPath, 'utf8');
      expect(after).toBe(sentinelPayload);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 30_000);

  test('every test file, QA harness, and packaging smoke script touching daemon/CLI/vault registry isolates COUNSEL_OS_HOME', () => {
    const candidates = [
      ...collectFiles(join(REPO_ROOT, 'packages'), rel => rel.endsWith('.test.ts') || rel.endsWith('.test.tsx')),
      ...collectFiles(
        join(REPO_ROOT, 'apps'),
        rel =>
          rel.endsWith('.test.ts') ||
          rel.endsWith('.test.tsx') ||
          rel.startsWith('apps/daemon/qa/') ||
          /^apps\/desktop\/scripts\/smoke-.*\.ts$/.test(rel),
      ),
      ...collectFiles(join(REPO_ROOT, 'scripts'), rel => rel.endsWith('.ts') || rel.endsWith('.tsx')),
    ].filter(rel => rel !== SELF_REL_PATH);

    const platformRegistryFnRe =
      /\b(?:createVault|registerVault|loadVaultRegistry|loadVaultRegistryWithStatus|saveVaultRegistry|removeVaultFromRegistry|loadVaultManifest|updateVaultManifest|loadCounselConfig|saveCounselConfig|approveMcpServer|attestLoopbackBaseUrl)\b/;
    const importStatementRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g;
    // Require an actual assignment/property binding (not a mere comment mention of COUNSEL_OS_HOME).
    const assignsCounselHomeRe =
      /(?:\bCOUNSEL_OS_HOME\s*:|['"]COUNSEL_OS_HOME['"]\s*\]\s*=|process\.env\.COUNSEL_OS_HOME\s*=|\bCOUNSEL_OS_HOME\s*=)/;

    const offenders: string[] = [];
    for (const rel of candidates) {
      const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const touchesDaemonOrCli =
        /\bstartDaemon\s*\(/.test(content) ||
        /\brunCli\s*\(/.test(content) ||
        /COUNSEL_ELECTRON_SMOKE_OK/.test(content);

      let importsPlatformRegistry = false;
      for (const match of content.matchAll(importStatementRe)) {
        const importedNames = match[1] ?? '';
        const source = match[2] ?? '';
        const isPlatformSource =
          source === '@counsel-os/platform' ||
          (rel.startsWith('packages/platform/') && (source === './index' || source === './vaults'));
        if (isPlatformSource && platformRegistryFnRe.test(importedNames)) {
          importsPlatformRegistry = true;
          break;
        }
      }

      if ((touchesDaemonOrCli || importsPlatformRegistry) && !assignsCounselHomeRe.test(content)) {
        offenders.push(rel);
      }
    }

    expect(offenders).toEqual([]);
  });
});
