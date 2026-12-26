import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron';
import { counselHome, writeFileAtomic } from '@counsel-os/platform';
import { isAllowedAppOrigin, isSafeExternalUrl, resolveSafeDesktopOpenPath } from './security';

let mainWindow: BrowserWindow | null = null;
let windowPageLoaded = false;
let daemonProc: ChildProcess | null = null;
let voiceProc: ChildProcess | null = null;
let voiceGeneration = 0;
let tray: Tray | null = null;
let intentionallyStoppingDaemon = false;
let isQuitting = false;
const daemonLogs: string[] = [];
const pendingExternalFiles: Array<{ name: string; base64: string }> = [];

const ALLOWED_EXTERNAL_OPEN_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);
const MAX_EXTERNAL_OPEN_BYTES = 25 * 1024 * 1024;

function readExternalDropFile(absPath: string): { name: string; base64: string } | null {
  try {
    const ext = extname(absPath).toLowerCase();
    if (!ALLOWED_EXTERNAL_OPEN_EXTS.has(ext)) return null;
    // Use lstatSync to avoid silently following symlinks (L5)
    const st = lstatSync(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_EXTERNAL_OPEN_BYTES) return null;
    const buf = readFileSync(absPath);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_EXTERNAL_OPEN_BYTES) return null;
    return { name: basename(absPath), base64: buf.toString('base64') };
  } catch {
    return null;
  }
}

interface DaemonConnection {
  url: string;
  wsUrl: string;
  token: string;
  workspaceRoot: string;
}

let activeConn: DaemonConnection | null = null;

function desktopStatePath(): string {
  return join(counselHome(), 'desktop-state.json');
}

function loadSavedWorkspace(): string | null {
  try {
    const raw = readFileSync(desktopStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as { workspaceRoot?: unknown };
    if (typeof parsed.workspaceRoot === 'string' && parsed.workspaceRoot.trim()) {
      return parsed.workspaceRoot.trim();
    }
  } catch {
    /* first run */
  }
  return null;
}

function saveWorkspace(workspaceRoot: string): void {
  try {
    writeFileAtomic(desktopStatePath(), JSON.stringify({ workspaceRoot }, null, 2), { mode: 0o600, dirMode: 0o700 });
  } catch {
    /* non-fatal */
  }
}

function defaultWorkspace(): string {
  return process.env['COUNSEL_OS_WORKSPACE'] ?? loadSavedWorkspace() ?? join(homedir(), 'Documents', 'Counsel OS');
}

function activeDevOrigin(): string | undefined {
  if (app.isPackaged) return undefined;
  const raw = process.env['COUNSEL_DESKTOP_DEV_URL'];
  if (!raw) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function assertAuthorizedSender(event: IpcMainInvokeEvent): void {
  if (!activeConn) throw new Error('Daemon not initialized');
  const senderUrl = event.senderFrame?.url ?? '';
  if (!isAllowedAppOrigin(senderUrl, activeConn.url, activeDevOrigin())) {
    throw new Error(`Rejected IPC call from unauthorized origin: ${senderUrl || '(empty)'}`);
  }
}

function pushDaemonLog(line: string): void {
  daemonLogs.push(line);
  if (daemonLogs.length > 200) daemonLogs.shift();
}

function runtimeDir(): string {
  // Use Electron's runtime app.getAppPath() so bundlers never inline a build-time `src/` directory.
  return join(app.getAppPath(), 'dist');
}

function resolveRuntimeAssets(): { cmd: string; argsPrefix: string[]; webDistDir: string } {
  const exeName = process.platform === 'win32' ? 'counsel-os.exe' : 'counsel-os';
  const resources = process.resourcesPath ?? '';

  if (app.isPackaged) {
    const packagedBin = existsSync(join(resources, 'bin', exeName))
      ? join(resources, 'bin', exeName)
      : join(resources, exeName);
    if (!existsSync(packagedBin)) {
      throw new Error(`Packaged Counsel OS daemon binary not found at ${packagedBin}`);
    }
    const packagedWeb = join(resources, 'web-dist');
    return {
      cmd: packagedBin,
      argsPrefix: [],
      webDistDir: existsSync(packagedWeb) ? packagedWeb : '',
    };
  }

  // Dev / unpacked mode: prefer explicit COUNSEL_OS_BIN or compiled dist/bin/counsel-os, else bun + CLI source.
  const baseDir = runtimeDir();
  const webDistDir = resolve(baseDir, '../../web/dist');
  const overrideBin = process.env['COUNSEL_OS_BIN'];
  const localCompiled = resolve(baseDir, 'bin', exeName);
  const cliEntry = resolve(baseDir, '../../cli/src/index.ts');

  if (overrideBin && existsSync(overrideBin)) {
    return { cmd: overrideBin, argsPrefix: [], webDistDir: existsSync(webDistDir) ? webDistDir : '' };
  }
  if (existsSync(localCompiled)) {
    return { cmd: localCompiled, argsPrefix: [], webDistDir: existsSync(webDistDir) ? webDistDir : '' };
  }
  const bunBin = process.env['COUNSEL_OS_BUN'] ?? 'bun';
  return {
    cmd: bunBin,
    argsPrefix: [cliEntry],
    webDistDir: existsSync(webDistDir) ? webDistDir : '',
  };
}

async function verifyDaemonIdentity(url: string, token: string): Promise<void> {
  const res = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: 'desktop-ping', method: 'workspace.info' }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Local daemon failed authentication handshake (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as { ok?: boolean };
  if (!body.ok) {
    throw new Error('Local daemon rejected desktop authentication handshake.');
  }
}

async function spawnAndVerifyDaemon(workspaceRoot: string): Promise<{ proc: ChildProcess; conn: DaemonConnection }> {
  const token = randomBytes(32).toString('hex');
  const requestedPort = process.env['COUNSEL_OS_PORT'] ?? '0';
  const { cmd, argsPrefix, webDistDir } = resolveRuntimeAssets();

  const args = [
    ...argsPrefix,
    'serve',
    '--workspace',
    workspaceRoot,
    '--port',
    requestedPort,
    '--stdin-token',
    ...(process.env['COUNSEL_OS_FAKE_DAEMON'] === '1' ? ['--fake'] : []),
  ];

  // Pass token exclusively over stdin (never argv or env) and keep stdin open so OS EOF kills daemon on crash (H4, L6).
  const proc = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      COUNSEL_OS_WEB_DIST: webDistDir,
    },
  });

  const decoder = new TextDecoder();
  const readyInfo = await new Promise<{ port: number; url: string; wsUrl: string }>((resolveReady, rejectReady) => {
    let stdoutBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error(`Timed out waiting for local Counsel OS daemon to start.\n${daemonLogs.slice(-10).join('\n')}`));
      }
    }, 15_000);

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(err);
      }
    };

    proc.on('error', err => {
      pushDaemonLog(`[spawn error] ${err.message}`);
      fail(new Error(`Failed to launch Counsel OS engine (${cmd}): ${err.message}`));
    });

    proc.stdout?.on('data', (chunk: Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true });
      stdoutBuf += text;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        pushDaemonLog(line);
        if (!settled && line.startsWith('COUNSEL_DAEMON_READY ')) {
          try {
            const parsed = JSON.parse(line.slice('COUNSEL_DAEMON_READY '.length)) as {
              port: number;
              url: string;
              wsUrl: string;
            };
            settled = true;
            clearTimeout(timer);
            resolveReady(parsed);
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
    });

    proc.stderr?.on('data', (chunk: Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true }).trim();
      if (text) {
        pushDaemonLog(`[stderr] ${text}`);
        console.error(`[counsel-daemon] ${text}`);
      }
    });

    proc.on('exit', (code, signal) => {
      const detail = `code=${code ?? 'null'} signal=${signal ?? 'null'}`;
      pushDaemonLog(`[exit] ${detail}`);
      if (!settled) {
        fail(new Error(`Counsel OS daemon exited before ready (${detail}).\n${daemonLogs.slice(-8).join('\n')}`));
      } else if (daemonProc === proc && !intentionallyStoppingDaemon && !isQuitting) {
        console.error(`[counsel-desktop] Daemon exited unexpectedly (${detail}); attempting recovery.`);
        daemonProc = null;
        if (activeConn) {
          const prevRoot = activeConn.workspaceRoot;
          void startLocalDaemon(prevRoot)
            .then(conn => {
              activeConn = conn;
              if (mainWindow && !mainWindow.isDestroyed()) {
                void mainWindow.loadURL(activeDevOrigin() ? process.env['COUNSEL_DESKTOP_DEV_URL']! : conn.url);
              }
            })
            .catch(err => {
              dialog.showErrorBox(
                'Counsel OS Engine Stopped',
                err instanceof Error ? err.message : String(err),
              );
            });
        }
      }
    });

    // Deliver auth token via stdin pipe without closing stdin (open pipe acts as parent liveness monitor).
    proc.stdin?.write(`${JSON.stringify({ token })}\n`);
  });

  // Prove the bound server owns our exact token before pointing BrowserWindow at it (H4).
  try {
    await verifyDaemonIdentity(readyInfo.url, token);
  } catch (err) {
    await terminateDaemonProc(proc);
    throw err;
  }
  return { proc, conn: { url: readyInfo.url, wsUrl: readyInfo.wsUrl, token, workspaceRoot } };
}

async function startLocalDaemon(workspaceRoot: string): Promise<DaemonConnection> {
  intentionallyStoppingDaemon = false;
  const { proc, conn } = await spawnAndVerifyDaemon(workspaceRoot);
  daemonProc = proc;
  return conn;
}

async function terminateDaemonProc(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise<void>(resolveStop => {
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolveStop();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(killTimer);
      resolveStop();
    });
    try {
      proc.stdin?.end();
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      resolveStop();
    }
  });
}

async function stopLocalDaemon(): Promise<void> {
  const proc = daemonProc;
  if (!proc) return;
  intentionallyStoppingDaemon = true;
  daemonProc = null;
  await terminateDaemonProc(proc);
}

async function createMainWindow(conn: DaemonConnection): Promise<void> {
  const preloadPath = resolve(runtimeDir(), 'preload.cjs');
  const devOrigin = activeDevOrigin();

  const smokeMode = process.env['COUNSEL_OS_SMOKE_QUIT_AFTER_LOAD'] === '1';
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#f7f5f0',
    title: 'Counsel OS',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  if (!smokeMode) {
    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
    });
  }

  // Block untrusted navigations and redirects using exact origin matching (H3).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  const guardNavigation = (event: Electron.Event, targetUrl: string) => {
    const currentOrigin = activeConn?.url ?? conn.url;
    if (!isAllowedAppOrigin(targetUrl, currentOrigin, devOrigin)) {
      event.preventDefault();
      if (isSafeExternalUrl(targetUrl)) void shell.openExternal(targetUrl);
    }
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);

  const loadTarget = !app.isPackaged && process.env['COUNSEL_DESKTOP_DEV_URL'] ? process.env['COUNSEL_DESKTOP_DEV_URL'] : conn.url;
  windowPageLoaded = false;
  mainWindow.webContents.on('did-finish-load', () => {
    windowPageLoaded = true;
  });
  await mainWindow.loadURL(loadTarget);
  mainWindow.on('closed', () => {
    stopVoiceHelper();
    windowPageLoaded = false;
    mainWindow = null;
  });

  if (smokeMode) {
    const ok = await mainWindow.webContents.executeJavaScript(
      `new Promise((resolve) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          const hasBridge = typeof window.counselDesktop?.getConnection === 'function';
          const connected = document.querySelector('[data-connection-status="connected"]') !== null;
          if (hasBridge && connected) return resolve({ hasBridge, connected });
          if (Date.now() > deadline) return resolve({ hasBridge, connected, text: document.body.innerText.slice(0, 300) });
          setTimeout(tick, 100);
        };
        tick();
      })`,
    );
    console.log(`COUNSEL_ELECTRON_SMOKE_OK ${JSON.stringify({ ...ok, daemonPid: daemonProc?.pid ?? null, url: conn.url })}`);
    app.quit();
  }
}

ipcMain.handle('counsel:getConnection', event => {
  assertAuthorizedSender(event);
  return activeConn!;
});

ipcMain.handle('counsel:openFile', async (event, relPath: unknown) => {
  assertAuthorizedSender(event);
  if (!activeConn || typeof relPath !== 'string') {
    return { ok: false, error: 'Invalid path' };
  }
  try {
    const abs = resolveSafeDesktopOpenPath(activeConn.workspaceRoot, relPath);
    const err = await shell.openPath(abs);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle('counsel:revealInFolder', async (event, relPath: unknown) => {
  assertAuthorizedSender(event);
  if (!activeConn || typeof relPath !== 'string') {
    return { ok: false, error: 'Invalid path' };
  }
  try {
    const abs = resolveSafeDesktopOpenPath(activeConn.workspaceRoot, relPath);
    shell.showItemInFolder(abs);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

function resolveVoiceHelperBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'bin', 'counsel-voice')]
    : [resolve(runtimeDir(), 'bin', 'counsel-voice')];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function stopVoiceHelper(): void {
  const proc = voiceProc;
  voiceProc = null;
  if (!proc) return;
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write('stop\n');
      proc.stdin.end();
    }
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  }, 500);
  setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, 2000);
}

function summonMainWindowAndFocusComposer(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (windowPageLoaded) {
      mainWindow.webContents.send('counsel:focusComposer');
    }
  } else if (activeConn) {
    void createMainWindow(activeConn).then(() => {
      mainWindow?.webContents.send('counsel:focusComposer');
    });
  }
}

function setupTrayAndGlobalShortcut(): void {
  if (process.env['COUNSEL_OS_SMOKE_QUIT_AFTER_LOAD'] === '1') return;
  try {
    globalShortcut.register('CommandOrControl+Shift+Space', () => {
      summonMainWindowAndFocusComposer();
    });
  } catch {
    /* shortcut already claimed by another app */
  }
  if (process.platform === 'darwin' && !tray) {
    try {
      // Minimal 16x16 template SVG icon for macOS menu bar
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
        '<path fill="black" d="M8 1.5a.75.75 0 0 1 .75.75V3h3.5a.75.75 0 0 1 0 1.5h-.6l1.7 3.85a.75.75 0 0 1-.15.83A2.75 2.75 0 0 1 11.25 10a2.75 2.75 0 0 1-1.95-.82.75.75 0 0 1-.15-.83L10.85 4.5H8.75v8h2.5a.75.75 0 0 1 0 1.5h-6.5a.75.75 0 0 1 0-1.5h2.5v-8H5.15l1.7 3.85a.75.75 0 0 1-.15.83A2.75 2.75 0 0 1 4.75 10a2.75 2.75 0 0 1-1.95-.82.75.75 0 0 1-.15-.83L4.35 4.5h-.6a.75.75 0 0 1 0-1.5h3.5v-.75A.75.75 0 0 1 8 1.5Z"/>' +
        '</svg>';
      const img = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
      img.setTemplateImage(true);
      tray = new Tray(img);
      tray.setToolTip('Counsel OS (⌘⇧Space)');
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Open Counsel OS', accelerator: 'CommandOrControl+Shift+Space', click: summonMainWindowAndFocusComposer },
          {
            label: 'Open Workspace Folder',
            click: () => {
              if (activeConn?.workspaceRoot) void shell.openPath(activeConn.workspaceRoot);
            },
          },
          { type: 'separator' },
          { label: 'Quit Counsel OS', click: () => app.quit() },
        ]),
      );
    } catch {
      tray = null;
    }
  }
}

ipcMain.handle('counsel:consumePendingExternalFiles', event => {
  assertAuthorizedSender(event);
  return pendingExternalFiles.splice(0, pendingExternalFiles.length);
});

ipcMain.handle('counsel:copyRichText', (event, payload: unknown) => {
  assertAuthorizedSender(event);
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid clipboard payload' };
  const text = typeof (payload as { text?: unknown }).text === 'string' ? (payload as { text: string }).text : '';
  const html = typeof (payload as { html?: unknown }).html === 'string' ? (payload as { html: string }).html : undefined;
  if (text.length > 2_000_000 || (html && html.length > 2_000_000)) {
    return { ok: false, error: 'Clipboard content too large' };
  }
  clipboard.write(html ? { text, html } : { text });
  return { ok: true };
});

ipcMain.handle('counsel:voiceStatus', async event => {
  assertAuthorizedSender(event);
  const bin = resolveVoiceHelperBinary();
  if (!bin) {
    return {
      available: false,
      onDevice: false,
      engine: 'none',
      reason: 'On-device voice helper is currently available on macOS (audio never leaves your device).',
    };
  }
  return new Promise(resolveStatus => {
    let settled = false;
    const finish = (val: { available: boolean; onDevice: boolean; engine: string; reason?: string; locale?: string }) => {
      if (settled) return;
      settled = true;
      resolveStatus(val);
    };
    const proc = spawn(bin, ['--check'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      finish({ available: false, onDevice: false, engine: 'macos-speech', reason: 'Voice status check timed out.' });
    }, 3000);
    proc.stdout?.on('data', c => {
      out += String(c);
    });
    proc.on('error', err => {
      clearTimeout(timer);
      finish({ available: false, onDevice: false, engine: 'macos-speech', reason: err.message });
    });
    proc.on('close', () => {
      clearTimeout(timer);
      try {
        const line = out.trim().split('\n')[0] ?? '';
        const parsed = JSON.parse(line) as { available?: boolean; onDevice?: boolean; message?: string; locale?: string };
        finish({
          available: Boolean(parsed.available && parsed.onDevice),
          onDevice: Boolean(parsed.onDevice),
          engine: 'macos-speech',
          reason: parsed.message,
          locale: parsed.locale,
        });
      } catch {
        finish({ available: false, onDevice: false, engine: 'macos-speech', reason: 'Voice check unavailable.' });
      }
    });
  });
});

ipcMain.handle('counsel:voiceStart', event => {
  assertAuthorizedSender(event);
  const bin = resolveVoiceHelperBinary();
  if (!bin) {
    return { ok: false, error: 'On-device voice dictation is not available on this platform.' };
  }
  const myGen = ++voiceGeneration;
  stopVoiceHelper();
  const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  voiceProc = proc;
  let buf = '';
  proc.stdout?.on('data', chunk => {
    if (voiceGeneration !== myGen) return;
    buf += String(chunk);
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { type?: string; text?: string; message?: string };
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('counsel:voiceEvent', parsed);
        }
      } catch {
        /* ignore malformed line */
      }
    }
  });
  proc.on('error', err => {
    if (voiceProc === proc) voiceProc = null;
    if (voiceGeneration === myGen && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'error', message: err.message });
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'stopped' });
    }
  });
  proc.on('close', () => {
    if (voiceProc === proc) voiceProc = null;
    if (voiceGeneration === myGen && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'stopped' });
    }
  });
  return { ok: true };
});

ipcMain.handle('counsel:voiceStop', event => {
  assertAuthorizedSender(event);
  stopVoiceHelper();
  return { ok: true };
});

ipcMain.handle('counsel:chooseWorkspace', async event => {
  assertAuthorizedSender(event);
  if (!mainWindow) return { path: null };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose Counsel OS Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return { path: picked.canceled ? null : picked.filePaths[0] ?? null };
});

ipcMain.handle('counsel:switchWorkspace', async event => {
  assertAuthorizedSender(event);
  if (!mainWindow) return { ok: false, error: 'No window' };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Switch Counsel OS Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  const nextPath = picked.canceled ? null : picked.filePaths[0] ?? null;
  if (!nextPath) return { ok: false, canceled: true };
  // Start and verify the NEW daemon BEFORE stopping the old one so a failed switch never leaves the app without an engine (M12).
  const previousProc = daemonProc;
  try {
    const { proc: nextProc, conn: nextConn } = await spawnAndVerifyDaemon(nextPath);
    daemonProc = nextProc;
    activeConn = nextConn;
    saveWorkspace(nextPath);
    const loadTarget = !app.isPackaged && process.env['COUNSEL_DESKTOP_DEV_URL'] ? process.env['COUNSEL_DESKTOP_DEV_URL'] : nextConn.url;
    await mainWindow.loadURL(loadTarget);
    if (previousProc && previousProc !== nextProc) {
      await terminateDaemonProc(previousProc);
    }
    return { ok: true, workspaceRoot: nextPath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    dialog.showErrorBox('Failed to Switch Workspace', msg);
    return { ok: false, error: msg };
  }
});

const singleInstance =
  process.env['COUNSEL_OS_ALLOW_MULTI_INSTANCE'] === '1' ? true : app.requestSingleInstanceLock();

if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (activeConn) {
      void createMainWindow(activeConn);
    }
  });

  app.whenReady().then(async () => {
    // Deny all browser permissions (camera, microphone, geolocation, notifications) by default (M2).
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);

    try {
      activeConn = await startLocalDaemon(defaultWorkspace());
      await createMainWindow(activeConn);
      setupTrayAndGlobalShortcut();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[counsel-desktop] startup failed:', msg);
      dialog.showErrorBox('Counsel OS Failed to Start', msg);
      app.quit();
    }
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    const payload = readExternalDropFile(filePath);
    if (!payload) return;
    if (mainWindow && !mainWindow.isDestroyed() && windowPageLoaded) {
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('counsel:externalFile', payload);
    } else {
      pendingExternalFiles.push(payload);
      if (!mainWindow && activeConn) {
        void createMainWindow(activeConn);
      }
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && activeConn) {
      void createMainWindow(activeConn);
    }
  });

  app.on('before-quit', event => {
    stopVoiceHelper();
    globalShortcut.unregisterAll();
    if (isQuitting) return;
    isQuitting = true;
    if (daemonProc) {
      event.preventDefault();
      void stopLocalDaemon().finally(() => app.quit());
    }
  });

  app.on('window-all-closed', () => {
    // On macOS keep the app & daemon alive until explicit Cmd+Q so clicking Dock icon reopens cleanly (H4).
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
