#!/usr/bin/env bun
/**
 * Single-source version checker and bumper for the Counsel OS v2 monorepo.
 *
 * Keeps all workspace `package.json` files and TypeScript version literals
 * synchronized across the repository.
 *
 * Usage:
 *   bun scripts/bump-version.ts --check
 *   bun scripts/bump-version.ts 2.0.0 [--dry-run]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface TsVersionTarget {
  relPath: string;
  pattern: RegExp;
  replace: (nextVersion: string) => string;
}

export const TS_VERSION_TARGETS: readonly TsVersionTarget[] = [
  {
    relPath: 'apps/daemon/src/index.ts',
    pattern: /(export const DAEMON_VERSION = ')([^']+)(';)/,
    replace: v => `$1${v}$3`,
  },
  {
    relPath: 'packages/mcp-server/src/index.ts',
    pattern: /(version:\s*')([^']+)(')/,
    replace: v => `$1${v}$3`,
  },
  {
    relPath: 'packages/connectors/src/mcp/mcp-client.ts',
    pattern: /(new Client\(\{\s*name:\s*'counsel-os-client',\s*version:\s*')([^']+)('\s*\})/,
    replace: v => `$1${v}$3`,
  },
];

export interface VersionLocation {
  relPath: string;
  version: string;
}

export function collectWorkspacePackageJsonPaths(repoRoot: string): string[] {
  const paths: string[] = [];
  const rootPkg = join(repoRoot, 'package.json');
  if (existsSync(rootPkg)) paths.push('package.json');
  for (const parent of ['packages', 'apps']) {
    const dir = join(repoRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgRel = `${parent}/${entry.name}/package.json`;
      if (existsSync(join(repoRoot, pkgRel))) {
        paths.push(pkgRel);
      }
    }
  }
  return paths.sort();
}

export function readAllVersions(repoRoot: string): VersionLocation[] {
  const found: VersionLocation[] = [];

  for (const relPath of collectWorkspacePackageJsonPaths(repoRoot)) {
    const parsed = JSON.parse(readFileSync(join(repoRoot, relPath), 'utf8')) as { version?: unknown };
    if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
      throw new Error(`Missing "version" field in ${relPath}`);
    }
    found.push({ relPath, version: parsed.version });
  }

  for (const target of TS_VERSION_TARGETS) {
    const abs = join(repoRoot, target.relPath);
    if (!existsSync(abs)) {
      throw new Error(`Expected TS version file not found: ${target.relPath}`);
    }
    const text = readFileSync(abs, 'utf8');
    const match = target.pattern.exec(text);
    if (!match?.[2]) {
      throw new Error(`Could not locate version literal in ${target.relPath}`);
    }
    found.push({ relPath: target.relPath, version: match[2] });
  }

  return found;
}

export function checkVersions(repoRoot: string): { ok: boolean; expected: string; mismatches: VersionLocation[]; total: number } {
  const all = readAllVersions(repoRoot);
  const expected = all[0]?.version ?? '';
  const mismatches = all.filter(item => item.version !== expected);
  return { ok: mismatches.length === 0 && SEMVER_RE.test(expected), expected, mismatches, total: all.length };
}

export interface ReleaseTagCheckResult {
  ok: boolean;
  version: string;
  tag: string | null;
  error?: string;
}

export function checkReleaseTag(
  repoRoot: string,
  opts: { tag: string; allowEmpty?: boolean },
): ReleaseTagCheckResult {
  const versions = checkVersions(repoRoot);
  if (!versions.ok) {
    const details = versions.mismatches.map(m => `${m.relPath}=${m.version}`).join(', ');
    return {
      ok: false,
      version: versions.expected,
      tag: opts.tag.trim() || null,
      error: `Version drift detected across workspace (expected "${versions.expected}"${details ? `; mismatches: ${details}` : ''}).`,
    };
  }

  const trimmed = opts.tag.trim();
  const expectedTag = `v${versions.expected}`;
  if (!trimmed) {
    if (opts.allowEmpty) {
      return { ok: true, version: versions.expected, tag: null };
    }
    return {
      ok: false,
      version: versions.expected,
      tag: null,
      error: `Release tag is required and must match package version (${expectedTag}).`,
    };
  }

  if (trimmed !== expectedTag) {
    return {
      ok: false,
      version: versions.expected,
      tag: trimmed,
      error: `Release tag "${trimmed}" does not match package version "${versions.expected}" (expected "${expectedTag}").`,
    };
  }

  return { ok: true, version: versions.expected, tag: trimmed };
}

export function bumpVersions(repoRoot: string, nextVersion: string, opts: { dryRun?: boolean } = {}): string[] {
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`Invalid semver version "${nextVersion}". Expected e.g. 2.0.0 or 2.0.0-rc.1`);
  }

  const changed: string[] = [];

  for (const relPath of collectWorkspacePackageJsonPaths(repoRoot)) {
    const abs = join(repoRoot, relPath);
    const raw = readFileSync(abs, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version === nextVersion) continue;
    const updated = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
    if (updated === raw) {
      throw new Error(`Failed to update "version" field in ${relPath}`);
    }
    if (!opts.dryRun) writeFileSync(abs, updated, 'utf8');
    changed.push(relPath);
  }

  for (const target of TS_VERSION_TARGETS) {
    const abs = join(repoRoot, target.relPath);
    const raw = readFileSync(abs, 'utf8');
    const match = target.pattern.exec(raw);
    if (!match?.[2]) {
      throw new Error(`Could not locate version literal in ${target.relPath}`);
    }
    if (match[2] === nextVersion) continue;
    const updated = raw.replace(target.pattern, target.replace(nextVersion));
    if (!opts.dryRun) writeFileSync(abs, updated, 'utf8');
    changed.push(target.relPath);
  }

  return changed;
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, '..');
  const args = Bun.argv.slice(2);
  const isCheck = args.includes('--check');
  const isDryRun = args.includes('--dry-run');
  const allowEmpty = args.includes('--allow-empty');
  const checkTagIdx = args.indexOf('--check-tag');

  if (checkTagIdx !== -1) {
    const nextArg = args[checkTagIdx + 1];
    const tag = nextArg && !nextArg.startsWith('--') ? nextArg : '';
    const result = checkReleaseTag(repoRoot, { tag, allowEmpty });
    if (!result.ok) {
      console.error(result.error);
      process.exit(1);
    }
    if (result.tag) {
      console.log(`Release tag ${result.tag} matches all workspace package versions (${result.version}).`);
    } else {
      console.log(`Dry-run without release tag verified against workspace package version ${result.version}.`);
    }
    process.exit(0);
  }

  const positional = args.filter(a => !a.startsWith('-'));

  if (isCheck) {
    const result = checkVersions(repoRoot);
    if (!result.ok) {
      console.error(`Version drift detected (expected "${result.expected}"):`);
      for (const m of result.mismatches) {
        console.error(`  ${m.relPath}: ${m.version}`);
      }
      process.exit(1);
    }
    console.log(`All ${result.total} version locations match: ${result.expected}`);
    process.exit(0);
  }

  const nextVersion = positional[0];
  if (!nextVersion) {
    console.error(
      'Usage:\n  bun scripts/bump-version.ts --check\n  bun scripts/bump-version.ts --check-tag <tag> [--allow-empty]\n  bun scripts/bump-version.ts <semver> [--dry-run]',
    );
    process.exit(2);
  }

  const changed = bumpVersions(repoRoot, nextVersion, { dryRun: isDryRun });
  if (changed.length === 0) {
    console.log(`Already at version ${nextVersion}.`);
  } else {
    const verb = isDryRun ? 'Would update' : 'Updated';
    console.log(`${verb} ${changed.length} files to ${nextVersion}:`);
    for (const f of changed) console.log(`  - ${f}`);
    if (!isDryRun) {
      console.log('Next step: run `bun install` to sync bun.lock, then `bun run version:check`.');
    }
  }
}
