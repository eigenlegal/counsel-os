#!/usr/bin/env bun
/**
 * Deterministic generator and drift checker for `apps/desktop/notices/THIRD-PARTY-NOTICES.txt`.
 *
 * Inspects the actual bundled compiler input graphs for:
 *   1. `daemon`  (`apps/cli/src/index.ts`, `--external playwright`)
 *   2. `web`     (`apps/web/src/main.tsx`)
 *   3. `desktop` (`apps/desktop/src/main.ts`, `apps/desktop/src/preload.ts`, `--external electron`)
 *
 * Collects EVERY bundled direct & transitive npm package's verbatim LICENSE /
 * COPYING / NOTICE files from `node_modules`, appends `pdfjs-dist` CMap and
 * standard-font notices, and combines them with the vendored Bun 1.3.14 native
 * library + LGPL-2.0 / LGPL-2.1 / Apache-2.0 notices.
 *
 * Usage:
 *   bun apps/desktop/scripts/generate-notices.ts          # regenerate THIRD-PARTY-NOTICES.txt
 *   bun apps/desktop/scripts/generate-notices.ts --check  # fail if THIRD-PARTY-NOTICES.txt is stale
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const PINNED_BUN_VERSION = '1.3.14';

export const ALLOWED_NPM_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
]);

export interface PackageNoticeFile {
  name: string;
  text: string;
}

export interface BundledPackageNotice {
  name: string;
  version: string;
  license: string;
  scopes: string[];
  notices: PackageNoticeFile[];
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function readLicenseFilesInDir(dir: string, prefix = ''): PackageNoticeFile[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir)
    .filter(name => /^(licen[sc]e|copying|notice)([._-][^/]*)?$/i.test(name))
    .sort((a, b) => a.localeCompare(b));
  const files: PackageNoticeFile[] = [];
  for (const name of entries) {
    const abs = join(dir, name);
    try {
      if (!statSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    const text = normalizeNewlines(readFileSync(abs, 'utf8'));
    if (text.length > 0) {
      files.push({ name: prefix ? `${prefix}/${name}` : name, text });
    }
  }
  return files;
}

function findOwningNpmPackageDir(filePath: string, repoRoot: string): string | null {
  const packagesDir = resolve(repoRoot, 'packages');
  const appsDir = resolve(repoRoot, 'apps');
  let dir = dirname(filePath);
  while (true) {
    const pkgJson = join(dir, 'package.json');
    if (existsSync(pkgJson)) {
      const realDir = realpathSync(dir);
      if (
        realDir !== repoRoot &&
        !realDir.startsWith(`${packagesDir}/`) &&
        !realDir.startsWith(`${appsDir}/`) &&
        !realDir.startsWith(`${packagesDir}\\`) &&
        !realDir.startsWith(`${appsDir}\\`)
      ) {
        try {
          const parsed = JSON.parse(readFileSync(pkgJson, 'utf8')) as { name?: unknown; version?: unknown };
          if (typeof parsed.name === 'string' && typeof parsed.version === 'string') {
            return realDir;
          }
        } catch {
          /* keep walking */
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function buildMetafileInputs(
  entrypoints: string[],
  target: 'bun' | 'node' | 'browser',
  external: string[],
  outdir: string,
): Promise<string[]> {
  const res = await Bun.build({
    entrypoints,
    target,
    external,
    metafile: true,
    outdir,
  });
  if (!res.success) {
    const details = res.logs.map(l => l.message).join('\n');
    throw new Error(`Bun.build failed while collecting notice graph (${target}):\n${details}`);
  }
  return Object.keys(res.metafile?.inputs ?? {});
}

export async function collectBundledNpmPackages(repoRoot: string): Promise<BundledPackageNotice[]> {
  const absRoot = realpathSync(repoRoot);
  const probeOutDir = mkdtempSync(join(tmpdir(), 'counsel-notices-graph-'));
  try {
    const [daemonInputs, webInputs, desktopInputs] = await Promise.all([
      buildMetafileInputs([resolve(absRoot, 'apps/cli/src/index.ts')], 'bun', ['playwright'], join(probeOutDir, 'daemon')),
      buildMetafileInputs([resolve(absRoot, 'apps/web/src/main.tsx')], 'browser', [], join(probeOutDir, 'web')),
      buildMetafileInputs(
        [resolve(absRoot, 'apps/desktop/src/main.ts'), resolve(absRoot, 'apps/desktop/src/preload.ts')],
        'node',
        ['electron'],
        join(probeOutDir, 'desktop'),
      ),
    ]);

    const owners = new Map<string, Set<string>>();
    for (const [scope, inputs] of [
      ['daemon', daemonInputs],
      ['web', webInputs],
      ['desktop', desktopInputs],
    ] as const) {
      for (const rawInput of inputs) {
        const absInput = resolve(absRoot, rawInput);
        if (!absInput.includes('node_modules')) continue;
        const pkgDir = findOwningNpmPackageDir(absInput, absRoot);
        if (!pkgDir) continue;
        let scopeSet = owners.get(pkgDir);
        if (!scopeSet) {
          scopeSet = new Set<string>();
          owners.set(pkgDir, scopeSet);
        }
        scopeSet.add(scope);
      }
    }

    if (owners.size === 0) {
      throw new Error('Notice generator found zero bundled npm packages; refusing to generate empty notices.');
    }

    const vercelFallbackPath = resolve(absRoot, 'apps/desktop/notices/vercel-ai-LICENSE.txt');
    const packages: BundledPackageNotice[] = [];

    for (const [pkgDir, scopeSet] of owners) {
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
        name: string;
        version: string;
        license?: unknown;
      };
      const license = typeof pkg.license === 'string' ? pkg.license.trim() : '';
      if (!ALLOWED_NPM_LICENSES.has(license)) {
        throw new Error(
          `Bundled package ${pkg.name}@${pkg.version} has unapproved or missing SPDX license "${license || 'MISSING'}". Review before distributing.`,
        );
      }

      const notices = readLicenseFilesInDir(pkgDir);
      // `@ai-sdk/provider-utils` publishes Apache-2.0 tarballs without a root LICENSE file;
      // fall back to the verbatim Apache-2.0 notice from vercel/ai.
      if (notices.length === 0 && pkg.name === '@ai-sdk/provider-utils' && license === 'Apache-2.0') {
        if (!existsSync(vercelFallbackPath)) {
          throw new Error(`Missing fallback license file for ${pkg.name}@${pkg.version}: ${vercelFallbackPath}`);
        }
        notices.push({
          name: 'upstream-vercel-ai-LICENSE.txt',
          text: normalizeNewlines(readFileSync(vercelFallbackPath, 'utf8')),
        });
      }

      if (pkg.name === 'pdfjs-dist') {
        notices.push(...readLicenseFilesInDir(join(pkgDir, 'cmaps'), 'cmaps'));
        notices.push(...readLicenseFilesInDir(join(pkgDir, 'standard_fonts'), 'standard_fonts'));
      }

      if (notices.length === 0) {
        throw new Error(
          `Bundled package ${pkg.name}@${pkg.version} (${license}) has no LICENSE/COPYING/NOTICE file in ${pkgDir}.`,
        );
      }

      packages.push({
        name: pkg.name,
        version: pkg.version,
        license,
        scopes: [...scopeSet].sort(),
        notices,
      });
    }

    return packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  } finally {
    rmSync(probeOutDir, { recursive: true, force: true });
  }
}

export async function generateThirdPartyNotices(
  repoRoot: string,
): Promise<{ text: string; packages: BundledPackageNotice[] }> {
  const absRoot = realpathSync(repoRoot);
  const bunNoticesPath = resolve(absRoot, `apps/desktop/notices/bun-${PINNED_BUN_VERSION}-linked-notices.txt`);
  if (!existsSync(bunNoticesPath)) {
    throw new Error(`Missing vendored Bun linked-library notices file: ${bunNoticesPath}`);
  }
  const bunNotices = normalizeNewlines(readFileSync(bunNoticesPath, 'utf8'));
  const packages = await collectBundledNpmPackages(absRoot);

  const lines: string[] = [
    '================================================================================',
    'COUNSEL OS — THIRD-PARTY NOTICES & REDISTRIBUTION DISCLOSURES',
    '================================================================================',
    '',
    'Counsel OS Desktop Application',
    'Copyright (c) 2026 Eigen Software LLC',
    'Licensed under the MIT License (see accompanying LICENSE file).',
    'Source repository: https://github.com/eigenlegal/counsel-os',
    '',
    'This file is generated deterministically from the exact compiler input graphs',
    'for the Counsel OS desktop shell, web workbench, and standalone `counsel-os`',
    'daemon binary (`bun apps/desktop/scripts/generate-notices.ts`).',
    'External optional tools (`playwright`, Codex CLI, Claude Code CLI) are NOT',
    'bundled or redistributed.',
    '',
    '--------------------------------------------------------------------------------',
    '1. ELECTRON & CHROMIUM',
    '--------------------------------------------------------------------------------',
    '',
    'The Counsel OS desktop shell is built on Electron (MIT License) and Chromium.',
    'Full third-party notices for Chromium and Electron are included alongside the',
    'application binary in `LICENSES.chromium.html` and `LICENSE` inside the',
    'application bundle.',
    '',
    'Electron: https://github.com/electron/electron (MIT License)',
    '',
    '--------------------------------------------------------------------------------',
    `2. BUN RUNTIME (v${PINNED_BUN_VERSION}) & STATICALLY LINKED NATIVE LIBRARIES`,
    '--------------------------------------------------------------------------------',
    '',
    bunNotices,
    '',
    '--------------------------------------------------------------------------------',
    `3. BUNDLED JAVASCRIPT / TYPESCRIPT DEPENDENCIES (${packages.length} PACKAGES, DIRECT & TRANSITIVE)`,
    '--------------------------------------------------------------------------------',
    '',
    'Index of all bundled third-party npm packages:',
    '',
    ...packages.map(pkg => `  - ${pkg.name}@${pkg.version} (${pkg.license}) [${pkg.scopes.join(', ')}]`),
    '',
    'Verbatim License, Copyright & Notice Texts:',
  ];

  for (const pkg of packages) {
    lines.push('');
    lines.push('================================================================================');
    lines.push(`${pkg.name}@${pkg.version} (${pkg.license}) [${pkg.scopes.join(', ')}]`);
    lines.push('================================================================================');
    for (const notice of pkg.notices) {
      lines.push('');
      lines.push(`--- ${notice.name} ---`);
      lines.push(notice.text);
    }
  }

  return { text: `${lines.join('\n')}\n`, packages };
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const outPath = resolve(repoRoot, 'apps/desktop/notices/THIRD-PARTY-NOTICES.txt');
  const isCheck = Bun.argv.includes('--check');

  if (Bun.version !== PINNED_BUN_VERSION) {
    console.error(
      `Expected Bun ${PINNED_BUN_VERSION} to match vendored Bun linked-library notices, found ${Bun.version}. Review and update apps/desktop/notices/bun-*-linked-notices.txt before bumping Bun.`,
    );
    process.exit(1);
  }

  const { text, packages } = await generateThirdPartyNotices(repoRoot);

  if (isCheck) {
    if (!existsSync(outPath)) {
      console.error(`Missing ${outPath}. Run: bun run --cwd apps/desktop build:notices`);
      process.exit(1);
    }
    const current = readFileSync(outPath, 'utf8');
    if (current !== text) {
      console.error(
        `apps/desktop/notices/THIRD-PARTY-NOTICES.txt is out of date (${packages.length} bundled npm packages). Run: bun run --cwd apps/desktop build:notices`,
      );
      process.exit(1);
    }
    console.log(
      `Third-party notices verified: ${packages.length} bundled npm packages + Bun ${PINNED_BUN_VERSION} native notices (${text.length} bytes).`,
    );
    process.exit(0);
  }

  writeFileSync(outPath, text, 'utf8');
  console.log(
    `Generated apps/desktop/notices/THIRD-PARTY-NOTICES.txt (${packages.length} bundled npm packages + Bun ${PINNED_BUN_VERSION} native notices, ${text.length} bytes).`,
  );
}
