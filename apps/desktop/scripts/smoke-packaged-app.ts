#!/usr/bin/env bun
/**
 * Packaged macOS `.app` bundle verification & live launch/connect/quit smoke test.
 *
 * Usage:
 *   bun apps/desktop/scripts/smoke-packaged-app.ts [path/to/Counsel OS.app]
 *
 * Verifies:
 * 1. Expected bundled resources exist inside `Contents/Resources/`
 *    (`bin/counsel-os`, `bin/counsel-voice`, `web-dist/index.html`,
 *    `pdfjs-resources/{cmaps,standard_fonts}`, `notices/LICENSE`,
 *    `notices/THIRD-PARTY-NOTICES.txt`, `icon.icns`).
 * 2. Launching the packaged app binary against a fresh synthetic temp workspace
 *    boots the bundled daemon, loads the web workbench with the preload bridge,
 *    connects cleanly, and exits with code 0 and zero orphan daemon processes.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function findPackagedApp(explicitArg?: string): string {
  if (explicitArg) return resolve(explicitArg);
  const desktopDir = resolve(import.meta.dirname, '..');
  const candidates = [
    join(desktopDir, 'release', 'mac-arm64', 'Counsel OS.app'),
    join(desktopDir, 'release', 'mac', 'Counsel OS.app'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`No packaged Counsel OS.app found. Checked:\n  ${candidates.join('\n  ')}`);
}

const appPath = findPackagedApp(process.argv[2]);
const contentsDir = join(appPath, 'Contents');
const resourcesDir = join(contentsDir, 'Resources');
const executable = join(contentsDir, 'MacOS', 'Counsel OS');

const requiredPaths = [
  executable,
  join(resourcesDir, 'icon.icns'),
  join(resourcesDir, 'bin', 'counsel-os'),
  join(resourcesDir, 'bin', 'counsel-voice'),
  join(resourcesDir, 'web-dist', 'index.html'),
  join(resourcesDir, 'pdfjs-resources', 'cmaps'),
  join(resourcesDir, 'pdfjs-resources', 'standard_fonts'),
  join(resourcesDir, 'notices', 'LICENSE'),
  join(resourcesDir, 'notices', 'THIRD-PARTY-NOTICES.txt'),
];

for (const reqPath of requiredPaths) {
  if (!existsSync(reqPath)) {
    throw new Error(`Packaged bundle is missing required asset: ${reqPath}`);
  }
}

const repoNoticesPath = resolve(import.meta.dirname, '../notices/THIRD-PARTY-NOTICES.txt');
const packagedNotices = readFileSync(join(resourcesDir, 'notices', 'THIRD-PARTY-NOTICES.txt'), 'utf8');
const expectedNotices = readFileSync(repoNoticesPath, 'utf8');
if (packagedNotices !== expectedNotices) {
  throw new Error('Packaged THIRD-PARTY-NOTICES.txt does not match apps/desktop/notices/THIRD-PARTY-NOTICES.txt.');
}
if (
  !packagedNotices.includes('GNU LIBRARY GENERAL PUBLIC LICENSE') ||
  !packagedNotices.includes('GNU LESSER GENERAL PUBLIC LICENSE') ||
  !packagedNotices.includes('IN NO EVENT SHALL THE COPYRIGHT')
) {
  throw new Error('Packaged THIRD-PARTY-NOTICES.txt is missing required LGPL or BSD full disclaimer text.');
}

const ws = mkdtempSync(join(tmpdir(), 'counsel-v2-packaged-app-ws-'));
const home = mkdtempSync(join(tmpdir(), 'counsel-v2-packaged-app-home-'));

try {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    COUNSEL_OS_HOME: home,
    COUNSEL_OS_WORKSPACE: ws,
    COUNSEL_OS_ALLOW_MULTI_INSTANCE: '1',
    COUNSEL_OS_FAKE_DAEMON: '1',
    COUNSEL_OS_SMOKE_QUIT_AFTER_LOAD: '1',
  };
  delete childEnv['ELECTRON_RUN_AS_NODE'];
  delete childEnv['COUNSEL_OS_BIN'];
  delete childEnv['COUNSEL_DESKTOP_DEV_URL'];

  const proc = spawn(executable, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
  });

  let stdout = '';
  let stderr = '';
  proc.stdout?.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  proc.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      rejectExit(new Error(`Packaged app smoke test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
    }, 30_000);
    proc.once('exit', code => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });

  if (exitCode !== 0) {
    throw new Error(`Packaged app exited with code ${exitCode}.\nstdout=${stdout}\nstderr=${stderr}`);
  }

  const match = /COUNSEL_ELECTRON_SMOKE_OK (\{.*\})/.exec(stdout);
  if (!match) {
    throw new Error(`Missing COUNSEL_ELECTRON_SMOKE_OK marker.\nstdout=${stdout}\nstderr=${stderr}`);
  }
  const payload = JSON.parse(match[1]!) as { hasBridge: boolean; connected: boolean; daemonPid: number | null };
  if (!payload.hasBridge || !payload.connected || !payload.daemonPid || payload.daemonPid <= 0) {
    throw new Error(`Packaged app smoke assertions failed: ${JSON.stringify(payload)}`);
  }

  await new Promise(r => setTimeout(r, 400));
  let daemonStillAlive = false;
  try {
    process.kill(payload.daemonPid, 0);
    daemonStillAlive = true;
  } catch {
    daemonStillAlive = false;
  }
  if (daemonStillAlive) {
    try {
      process.kill(payload.daemonPid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    throw new Error(`Orphan daemon process ${payload.daemonPid} still alive after packaged app quit.`);
  }

  console.log(`Packaged .app smoke test PASSED (${appPath}, daemonPid=${payload.daemonPid})`);
} finally {
  rmSync(ws, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
