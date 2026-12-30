import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@counsel-os/desktop lifecycle & packaged smoke tests', () => {
  test('H4 / L6 / C2: compiled daemon runs under Finder-like PATH, accepts stdin token, authenticates, and exits on stdin EOF (zero orphans)', async () => {
    const compiledBin = resolve(import.meta.dirname, '../dist/bin/counsel-os');
    const webDist = resolve(import.meta.dirname, '../../web/dist');
    if (!existsSync(compiledBin)) {
      // Build on demand if not already built
      const buildRes = Bun.spawnSync(
        [
          'bun',
          'build',
          resolve(import.meta.dirname, '../../cli/src/index.ts'),
          '--compile',
          '--external',
          'playwright',
          '--outfile',
          compiledBin,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(buildRes.exitCode).toBe(0);
    }

    const ws = mkdtempSync(join(tmpdir(), 'counsel-v2-packaged-ws-'));
    const home = mkdtempSync(join(tmpdir(), 'counsel-v2-packaged-home-'));
    tempDirs.push(ws, home);

    const token = randomBytes(32).toString('hex');
    const proc = spawn(compiledBin, ['serve', '--workspace', ws, '--port', '0', '--stdin-token', '--fake'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Minimal Finder-like PATH with no bun / Homebrew on PATH (C2)
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        COUNSEL_OS_HOME: home,
        COUNSEL_OS_WEB_DIST: existsSync(webDist) ? webDist : '',
      },
    });

    const ready = await new Promise<{ port: number; url: string }>((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('daemon did not report COUNSEL_DAEMON_READY')), 10_000);
      proc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split('\n')) {
          if (line.startsWith('COUNSEL_DAEMON_READY ')) {
            clearTimeout(timer);
            resolveReady(JSON.parse(line.slice('COUNSEL_DAEMON_READY '.length)) as { port: number; url: string });
          }
        }
      });
      proc.on('exit', code => {
        clearTimeout(timer);
        rejectReady(new Error(`daemon exited prematurely with code ${code}`));
      });
      proc.stdin?.write(`${JSON.stringify({ token })}\n`);
    });

    expect(ready.port).toBeGreaterThan(0);

    // Authenticated handshake succeeds; unauthenticated fails
    const unauth = await fetch(`${ready.url}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '1', method: 'workspace.info' }),
    });
    expect(unauth.status).toBe(401);

    const auth = await fetch(`${ready.url}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '2', method: 'workspace.info' }),
    });
    expect(auth.status).toBe(200);
    const info = (await auth.json()) as { ok: boolean };
    expect(info.ok).toBe(true);

    // Web UI served with CSP + X-Frame-Options when webDist exists
    if (existsSync(webDist)) {
      const htmlRes = await fetch(`${ready.url}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');

      const missingAsset = await fetch(`${ready.url}/assets/does-not-exist.js`);
      expect(missingAsset.status).toBe(404);
    }

    // Close stdin (simulating SIGKILL of Electron parent) -> daemon must exit cleanly with zero orphans (H4)
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        rejectExit(new Error('daemon did not exit on stdin EOF'));
      }, 5000);
      proc.once('exit', code => {
        clearTimeout(timer);
        resolveExit(code);
      });
      proc.stdin?.end();
    });
    expect(exitCode).toBe(0);
  }, 20_000);

  test('C1: main and preload bundles are valid CJS with zero external npm runtime requires', async () => {
    const preloadPath = resolve(import.meta.dirname, '../dist/preload.cjs');
    const mainPath = resolve(import.meta.dirname, '../dist/main.cjs');
    expect(existsSync(preloadPath)).toBe(true);
    expect(existsSync(mainPath)).toBe(true);

    const preloadText = await Bun.file(preloadPath).text();
    expect(preloadText).not.toMatch(/^\s*import\s+/m);
    expect(preloadText).toContain('contextBridge');
    expect(preloadText).toContain('counselDesktop');

    // Every runtime require() in dist/main.cjs and dist/preload.cjs must be node:* or electron
    // so electron-builder never needs workspace:* packages in runtime dependencies (npmRebuild: false).
    const allowedRequire = /^(?:node:|electron$)/;
    for (const bundleText of [preloadText, await Bun.file(mainPath).text()]) {
      for (const match of bundleText.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
        const spec = match[1]!;
        expect(allowedRequire.test(spec)).toBe(true);
      }
    }
  });

  test('C1 / H4: real Electron app launches, loads preload.cjs, connects to daemon, and quits with zero orphan daemon', async () => {
    const electronBin = resolve(import.meta.dirname, '../node_modules/.bin/electron');
    const desktopDir = resolve(import.meta.dirname, '..');
    const compiledBin = resolve(import.meta.dirname, '../dist/bin/counsel-os');
    if (!existsSync(electronBin) || (process.platform === 'linux' && !process.env['DISPLAY'])) {
      return;
    }

    const ws = mkdtempSync(join(tmpdir(), 'counsel-v2-electron-ws-'));
    const home = mkdtempSync(join(tmpdir(), 'counsel-v2-electron-home-'));
    tempDirs.push(ws, home);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      COUNSEL_OS_HOME: home,
      COUNSEL_OS_WORKSPACE: ws,
      COUNSEL_OS_BIN: compiledBin,
      COUNSEL_OS_ALLOW_MULTI_INSTANCE: '1',
      COUNSEL_OS_FAKE_DAEMON: '1',
      COUNSEL_OS_SMOKE_QUIT_AFTER_LOAD: '1',
    };
    delete childEnv['ELECTRON_RUN_AS_NODE'];

    const proc = spawn(electronBin, [desktopDir], {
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
        rejectExit(new Error(`Electron smoke test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 20_000);
      proc.once('exit', code => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(exitCode).toBe(0);
    const match = /COUNSEL_ELECTRON_SMOKE_OK (\{.*\})/.exec(stdout);
    expect(match).not.toBeNull();
    const payload = JSON.parse(match![1]!) as { hasBridge: boolean; connected: boolean; daemonPid: number | null };
    expect(payload.hasBridge).toBe(true);
    expect(payload.connected).toBe(true);
    expect(payload.daemonPid).toBeGreaterThan(0);

    // Confirm daemon exited cleanly with zero orphans after Electron quit
    await new Promise(r => setTimeout(r, 300));
    let daemonStillAlive = false;
    try {
      process.kill(payload.daemonPid!, 0);
      daemonStillAlive = true;
    } catch {
      daemonStillAlive = false;
    }
    expect(daemonStillAlive).toBe(false);
  }, 25_000);
});
