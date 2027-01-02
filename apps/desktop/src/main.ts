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
  systemPreferences,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  AutonomyCeiling,
  CredentialScope,
  MatterLocality,
  VaultKind,
} from '@counsel-os/contracts';
import {
  canonicalVaultPath,
  counselHome,
  createVault,
  ensureUniqueVaultManifest,
  loadVaultManifest,
  loadVaultRegistry,
  loadVaultRegistryWithStatus,
  registerVault,
  removeVaultFromRegistry,
  resolveVaultRef,
  sanitizeVaultManifest,
  stripIsolatedVaultEnv,
  VaultAlreadyExistsError,
  VaultPrivacyDowngradeError,
  writeFileAtomic,
} from '@counsel-os/platform';
import { ALLOWED_EXTERNAL_OPEN_EXTS, extractExternalFileArgs } from './external-open';
import { buildApplicationMenuTemplate } from './menu';
import {
  createExternalLinkOpener,
  isAllowedAppOrigin,
  isSafeExternalUrl,
  resolveSafeDesktopOpenPath,
} from './security';

let mainWindow: BrowserWindow | null = null;
const openLinkAfterConfirmation = createExternalLinkOpener({
  confirm: async ({ message, detail }) => {
    if (!mainWindow) return false;
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Open Link', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Open External Link',
      message,
      detail,
    });
    return choice.response === 0;
  },
  open: href => shell.openExternal(href),
});
let windowPageLoaded = false;
let daemonProc: ChildProcess | null = null;
let voiceProc: ChildProcess | null = null;
let voiceGeneration = 0;
let tray: Tray | null = null;
let intentionallyStoppingDaemon = false;
let isQuitting = false;
const daemonLogs: string[] = [];
const pendingExternalFiles: Array<{ name: string; base64: string }> = [];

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
  if (process.env['COUNSEL_OS_WORKSPACE']) return process.env['COUNSEL_OS_WORKSPACE'];
  const reg = loadVaultRegistry();
  if (reg.activeVaultId) {
    const active = reg.vaults.find(v => v.id === reg.activeVaultId);
    if (active && existsSync(active.path)) return active.path;
  }
  return loadSavedWorkspace() ?? join(homedir(), 'Documents', 'Counsel OS');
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

function resolveRuntimeAssets(): { cmd: string; argsPrefix: string[]; webDistDir: string; pdfResourcesDir: string } {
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
    const packagedPdf = join(resources, 'pdfjs-resources');
    return {
      cmd: packagedBin,
      argsPrefix: [],
      webDistDir: existsSync(packagedWeb) ? packagedWeb : '',
      pdfResourcesDir: existsSync(packagedPdf) ? packagedPdf : '',
    };
  }

  // Dev / unpacked mode: prefer explicit COUNSEL_OS_BIN or compiled dist/bin/counsel-os, else bun + CLI source.
  const baseDir = runtimeDir();
  const webDistDir = resolve(baseDir, '../../web/dist');
  const localPdf = resolve(baseDir, 'pdfjs-resources');
  const pdfResourcesDir = existsSync(localPdf) ? localPdf : '';
  const overrideBin = process.env['COUNSEL_OS_BIN'];
  const localCompiled = resolve(baseDir, 'bin', exeName);
  const cliEntry = resolve(baseDir, '../../cli/src/index.ts');

  if (overrideBin && existsSync(overrideBin)) {
    return { cmd: overrideBin, argsPrefix: [], webDistDir: existsSync(webDistDir) ? webDistDir : '', pdfResourcesDir };
  }
  if (existsSync(localCompiled)) {
    return { cmd: localCompiled, argsPrefix: [], webDistDir: existsSync(webDistDir) ? webDistDir : '', pdfResourcesDir };
  }
  const bunBin = process.env['COUNSEL_OS_BUN'] ?? 'bun';
  return {
    cmd: bunBin,
    argsPrefix: [cliEntry],
    webDistDir: existsSync(webDistDir) ? webDistDir : '',
    pdfResourcesDir,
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
  const { cmd, argsPrefix, webDistDir, pdfResourcesDir } = resolveRuntimeAssets();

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
  // Strip shared shell credential env vars before spawning the daemon when the target vault is isolated.
  const loadedVault = loadVaultManifest(workspaceRoot);
  const childBaseEnv =
    loadedVault.manifest.credentialScope === 'isolated' ? stripIsolatedVaultEnv(process.env) : { ...process.env };
  const proc = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...childBaseEnv,
      COUNSEL_OS_WEB_DIST: webDistDir,
      ...(pdfResourcesDir ? { COUNSEL_OS_PDF_RESOURCES_DIR: pdfResourcesDir } : {}),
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
                stopVoiceHelper(true);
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
    void openLinkAfterConfirmation(url);
    return { action: 'deny' };
  });
  const guardNavigation = (event: Electron.Event, targetUrl: string) => {
    const currentOrigin = activeConn?.url ?? conn.url;
    if (!isAllowedAppOrigin(targetUrl, currentOrigin, devOrigin)) {
      event.preventDefault();
      void openLinkAfterConfirmation(targetUrl);
    }
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);
  // H6: Never keep the microphone recording across a page reload, navigation, or renderer crash!
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isInPlace && isMainFrame) stopVoiceHelper(true);
  });
  mainWindow.webContents.on('render-process-gone', () => {
    stopVoiceHelper(true);
  });

  const loadTarget = !app.isPackaged && process.env['COUNSEL_DESKTOP_DEV_URL'] ? process.env['COUNSEL_DESKTOP_DEV_URL'] : conn.url;
  windowPageLoaded = false;
  mainWindow.webContents.on('did-finish-load', () => {
    windowPageLoaded = true;
  });
  await mainWindow.loadURL(loadTarget);
  mainWindow.on('closed', () => {
    stopVoiceHelper(true);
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

function stopVoiceHelper(discard = false): void {
  if (discard) {
    voiceGeneration += 1;
  }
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

// Crisp 16x16 monochrome scales-of-justice template PNG for macOS menu bar (M5: nativeImage decodes PNG, not SVG)
const TRAY_ICON_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAATklEQVR4nGNgwA/+QzHZgGQD/hOJcWom1gX/qW7AfxwS2AzAqpYiA3ApwGYAVrX4QhkXH0MtrijCJ0ZU+qB/SmSghgFkJWNiNVPsJQwAAAFMU630GOn6AAAAAElFTkSuQmCC';

function setupTrayAndGlobalShortcut(): void {
  if (process.env['COUNSEL_OS_SMOKE_QUIT_AFTER_LOAD'] === '1') return;
  // M6: Check register() return value and fall back if 1Password or another app owns Cmd+Shift+Space
  let registeredAccelerator: string | null = null;
  for (const candidate of ['CommandOrControl+Shift+Space', 'CommandOrControl+Shift+L']) {
    try {
      if (globalShortcut.register(candidate, () => summonMainWindowAndFocusComposer())) {
        registeredAccelerator = candidate;
        break;
      }
    } catch {
      /* try fallback */
    }
  }
  if (process.platform === 'darwin' && !tray) {
    try {
      const img = nativeImage.createFromDataURL(TRAY_ICON_PNG_DATA_URL);
      img.setTemplateImage(true);
      tray = new Tray(img);
      const shortcutLabel =
        registeredAccelerator === 'CommandOrControl+Shift+Space'
          ? ' (⌘⇧Space)'
          : registeredAccelerator === 'CommandOrControl+Shift+L'
            ? ' (⌘⇧L)'
            : '';
      tray.setToolTip(`Counsel OS${shortcutLabel}`);
      tray.setContextMenu(
        Menu.buildFromTemplate([
          {
            label: 'Open Counsel OS',
            ...(registeredAccelerator ? { accelerator: registeredAccelerator } : {}),
            click: summonMainWindowAndFocusComposer,
          },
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
    let proc: ChildProcess;
    try {
      proc = spawn(bin, ['--check'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({
        available: false,
        onDevice: false,
        engine: 'macos-speech',
        reason: err instanceof Error ? err.message : 'Voice helper could not start.',
      });
      return;
    }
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

ipcMain.handle('counsel:voiceStart', async event => {
  assertAuthorizedSender(event);
  const bin = resolveVoiceHelperBinary();
  if (!bin) {
    return { ok: false, error: 'On-device voice dictation is not available on this platform.' };
  }
  stopVoiceHelper(true);
  const myGen = ++voiceGeneration;

  // On macOS, request microphone TCC permission from the host .app bundle BEFORE spawning
  // the child `counsel-voice` helper so macOS 15+ hardened runtime attributes permission cleanly.
  if (process.platform === 'darwin' && typeof systemPreferences.getMediaAccessStatus === 'function') {
    const micStatus = systemPreferences.getMediaAccessStatus('microphone');
    if (micStatus === 'not-determined' && typeof systemPreferences.askForMediaAccess === 'function') {
      const granted = await systemPreferences.askForMediaAccess('microphone');
      if (voiceGeneration !== myGen) {
        return { ok: false, error: 'Voice dictation was cancelled before starting.' };
      }
      if (!granted) {
        return {
          ok: false,
          error: 'Microphone access was denied. Enable Counsel OS in System Settings → Privacy & Security → Microphone.',
        };
      }
    } else if (micStatus === 'denied' || micStatus === 'restricted') {
      return {
        ok: false,
        error: 'Microphone access is disabled. Enable Counsel OS in System Settings → Privacy & Security → Microphone.',
      };
    }
  }

  let proc: ChildProcess;
  try {
    proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Could not launch on-device voice helper.' };
  }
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
          mainWindow.webContents.send('counsel:voiceEvent', { ...parsed, sessionId: myGen });
        }
      } catch {
        /* ignore malformed line */
      }
    }
  });
  proc.on('error', err => {
    if (voiceProc === proc) voiceProc = null;
    if (voiceGeneration === myGen && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'error', message: err.message, sessionId: myGen });
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'stopped', sessionId: myGen });
    }
  });
  proc.on('close', () => {
    if (voiceProc === proc) voiceProc = null;
    if (voiceGeneration === myGen && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('counsel:voiceEvent', { type: 'stopped', sessionId: myGen });
    }
  });
  return { ok: true, sessionId: myGen };
});

ipcMain.handle('counsel:voiceStop', (event, opts?: unknown) => {
  assertAuthorizedSender(event);
  const discard = Boolean(opts && typeof opts === 'object' && (opts as { discard?: unknown }).discard);
  stopVoiceHelper(discard);
  return { ok: true };
});

ipcMain.handle('counsel:confirmTouchId', async (event, payload?: unknown) => {
  assertAuthorizedSender(event);
  if (process.platform !== 'darwin' || typeof systemPreferences.canPromptTouchID !== 'function' || !systemPreferences.canPromptTouchID()) {
    return { supported: false, verified: false };
  }
  const rawReason =
    payload && typeof payload === 'object' && typeof (payload as { reason?: unknown }).reason === 'string'
      ? (payload as { reason: string }).reason.trim()
      : 'allow cloud AI access for this Local Only matter';
  const reason = (rawReason || 'allow cloud AI access for this Local Only matter').slice(0, 160);
  try {
    await systemPreferences.promptTouchID(reason);
    return { supported: true, verified: true };
  } catch (err) {
    return {
      supported: true,
      verified: false,
      error: err instanceof Error ? err.message : 'Touch ID verification cancelled.',
    };
  }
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

async function switchToWorkspacePath(
  nextPath: string,
): Promise<{ ok: boolean; workspaceRoot?: string; error?: string }> {
  if (!mainWindow) return { ok: false, error: 'No window' };
  // Start and verify the NEW daemon BEFORE stopping the old one so a failed switch never leaves the app without an engine (M12).
  const previousProc = daemonProc;
  try {
    const { proc: nextProc, conn: nextConn } = await spawnAndVerifyDaemon(nextPath);
    daemonProc = nextProc;
    activeConn = nextConn;
    saveWorkspace(nextPath);
    try {
      const { manifest, corrupt } = ensureUniqueVaultManifest(nextPath, loadVaultManifest(nextPath));
      registerVault(nextPath, manifest, { setActive: true, ...(corrupt ? { corrupt } : {}) });
    } catch {
      /* non-fatal registry sync */
    }
    stopVoiceHelper(true);
    const loadTarget =
      !app.isPackaged && process.env['COUNSEL_DESKTOP_DEV_URL']
        ? process.env['COUNSEL_DESKTOP_DEV_URL']
        : nextConn.url;
    await mainWindow.loadURL(loadTarget);
    if (previousProc && previousProc !== nextProc) {
      await terminateDaemonProc(previousProc);
    }
    return { ok: true, workspaceRoot: nextPath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    dialog.showErrorBox('Failed to Switch Vault', msg);
    return { ok: false, error: msg };
  }
}

async function promptAndSwitchWorkspace(): Promise<{
  ok: boolean;
  workspaceRoot?: string;
  canceled?: boolean;
  error?: string;
}> {
  if (!mainWindow) return { ok: false, error: 'No window' };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Switch Counsel OS Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  const nextPath = picked.canceled ? null : picked.filePaths[0] ?? null;
  if (!nextPath) return { ok: false, canceled: true };
  return switchToWorkspacePath(nextPath);
}

ipcMain.handle('counsel:switchWorkspace', async event => {
  assertAuthorizedSender(event);
  return promptAndSwitchWorkspace();
});

ipcMain.handle('counsel:listVaults', event => {
  assertAuthorizedSender(event);
  return loadVaultRegistryWithStatus();
});

ipcMain.handle('counsel:removeVault', async (event, rawVaultId: unknown, rawOpts?: unknown) => {
  assertAuthorizedSender(event);
  if (typeof rawVaultId !== 'string' || !rawVaultId.trim()) {
    return { ok: false, code: 'invalid_vault_id', error: 'Invalid vault identifier.' };
  }
  const vaultId = rawVaultId.trim();
  const opts = rawOpts && typeof rawOpts === 'object' ? (rawOpts as { switchToVaultId?: unknown }) : {};
  const switchToVaultId =
    typeof opts.switchToVaultId === 'string' && opts.switchToVaultId.trim() ? opts.switchToVaultId.trim() : undefined;

  const reg = loadVaultRegistryWithStatus();
  const target = reg.vaults.find(v => v.id.toLowerCase() === vaultId.toLowerCase());
  if (!target) {
    return { ok: false, code: 'vault_not_found', error: `Vault "${vaultId}" was not found in the vault registry.` };
  }

  const activePath = activeConn?.workspaceRoot ? canonicalVaultPath(activeConn.workspaceRoot) : null;
  const activeId = reg.activeVaultId?.toLowerCase();
  const isTargetActive =
    (activePath !== null && canonicalVaultPath(target.path) === activePath) ||
    (activeId !== undefined && target.id.toLowerCase() === activeId);

  let switchedToVaultId: string | undefined;
  if (isTargetActive) {
    const replacement = switchToVaultId
      ? reg.vaults.find(
          v =>
            v.id.toLowerCase() === switchToVaultId.toLowerCase() &&
            v.id.toLowerCase() !== target.id.toLowerCase() &&
            v.existsOnDisk,
        )
      : undefined;
    if (!replacement) {
      return {
        ok: false,
        code: 'vault_active',
        error: 'Cannot remove the currently active vault. Switch to another existing vault first.',
      };
    }
    const switched = await switchToWorkspacePath(replacement.path);
    if (!switched.ok) {
      return {
        ok: false,
        code: 'switch_failed',
        error: switched.error ?? `Failed to switch to "${replacement.name}" before removing "${target.name}".`,
      };
    }
    switchedToVaultId = replacement.id;
  }

  const removed = removeVaultFromRegistry(target.id);
  if (!removed) {
    return { ok: false, code: 'vault_not_found', error: `Vault "${vaultId}" was not found in the vault registry.` };
  }
  return {
    ok: true,
    removedVaultId: target.id,
    ...(switchedToVaultId ? { switchedToVaultId } : {}),
    registry: loadVaultRegistryWithStatus(),
  };
});

ipcMain.handle('counsel:switchVault', async (event, vaultId: unknown) => {
  assertAuthorizedSender(event);
  if (typeof vaultId !== 'string' || !vaultId.trim()) {
    return { ok: false, error: 'Invalid vault identifier.' };
  }
  const entry = resolveVaultRef(vaultId.trim());
  if (!entry) {
    return { ok: false, error: `Vault "${vaultId}" was not found in the vault registry.` };
  }
  if (!existsSync(entry.path)) {
    return { ok: false, error: `Vault folder no longer exists on disk: ${entry.path}` };
  }
  return switchToWorkspacePath(entry.path);
});

ipcMain.handle('counsel:createVault', async (event, rawInput: unknown) => {
  assertAuthorizedSender(event);
  if (!mainWindow) return { ok: false, error: 'No window' };
  if (!rawInput || typeof rawInput !== 'object') {
    return { ok: false, error: 'Invalid vault creation payload.' };
  }
  const obj = rawInput as Record<string, unknown>;
  const name = typeof obj['name'] === 'string' ? obj['name'].trim() : '';
  if (!name) return { ok: false, error: 'Vault name is required.' };

  let targetPath = typeof obj['path'] === 'string' && obj['path'].trim() ? obj['path'].trim() : '';
  if (!targetPath) {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: `Choose Folder for "${name}" Vault`,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    targetPath = picked.filePaths[0];
  }

  try {
    const kind = VaultKind.parse(obj['kind'] ?? 'personal');
    const defaultLocality = MatterLocality.parse(obj['defaultLocality'] ?? 'standard');
    const autonomyCeiling = AutonomyCeiling.parse(obj['autonomyCeiling'] ?? 'L2');
    const credentialScope = CredentialScope.parse(obj['credentialScope'] ?? 'isolated');
    const principal = typeof obj['principal'] === 'string' && obj['principal'].trim() ? obj['principal'].trim() : undefined;
    const switchNow = obj['switchNow'] !== false;

    const input = {
      path: targetPath,
      name,
      kind,
      ...(principal ? { principal } : {}),
      defaultLocality,
      autonomyCeiling,
      credentialScope,
      setActive: switchNow,
    };
    let created: ReturnType<typeof createVault>;
    try {
      created = createVault(input);
    } catch (err) {
      if (!(err instanceof VaultPrivacyDowngradeError)) throw err;
      const choice = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancel', 'Use Weaker Policy'],
        defaultId: 0,
        cancelId: 0,
        title: 'Weaker Privacy Policy',
        message: 'This folder had a stricter privacy policy.',
        detail: `The new vault would change:\n\n${err.downgrades.join('\n')}\n\nFiles in this folder can then reach more AI providers.`,
      });
      if (choice.response !== 1) return { ok: false, canceled: true };
      created = createVault({ ...input, confirmPrivacyDowngrade: true });
    }

    if (switchNow) {
      const switched = await switchToWorkspacePath(created.path);
      if (!switched.ok) return switched;
    }
    return {
      ok: true,
      manifest: sanitizeVaultManifest(created.manifest),
      workspaceRoot: created.path,
      registry: loadVaultRegistryWithStatus(),
    };
  } catch (err) {
    if (err instanceof VaultAlreadyExistsError) {
      const existingManifest = sanitizeVaultManifest(err.existing.manifest);
      const choice = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Open Existing Vault', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        title: 'Vault Already Exists',
        message: 'This folder already contains a Counsel OS vault.',
        detail: `"${existingManifest.name}" (${existingManifest.kind.toUpperCase()}, ${existingManifest.defaultLocality}) already exists at ${err.path}.\n\nOpening it preserves its privacy floor, providers, and credentials.`,
      });
      if (choice.response === 0) {
        const switched = await switchToWorkspacePath(err.path);
        if (!switched.ok) return switched;
        return {
          ok: true,
          openedExisting: true,
          manifest: existingManifest,
          workspaceRoot: err.path,
          registry: loadVaultRegistryWithStatus(),
        };
      }
      return {
        ok: false,
        canceled: true,
        alreadyExists: true,
        existingPath: err.path,
        manifest: existingManifest,
        error: err.message,
      };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle('counsel:exportVault', async event => {
  assertAuthorizedSender(event);
  if (!mainWindow || !activeConn) return { ok: false, error: 'Daemon not initialized' };
  const { manifest } = loadVaultManifest(activeConn.workspaceRoot);
  const date = new Date().toISOString().slice(0, 10);
  const defaultName = `${manifest.id}-export-${date}.zip`;
  const picked = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Sanitized Vault Archive',
    defaultPath: join(homedir(), 'Desktop', defaultName),
    filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
  });
  if (picked.canceled || !picked.filePath) {
    return { ok: false, canceled: true };
  }
  try {
    const res = await fetch(`${activeConn.url}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${activeConn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'desktop-vault-export',
        method: 'vault.export',
        params: { outputPath: picked.filePath, overwrite: true },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json()) as {
      ok: boolean;
      result?: { outputPath?: string; fileName?: string; bytes?: number; manifest?: { fileCount?: number } };
      message?: string;
    };
    if (!body.ok) {
      return { ok: false, error: body.message ?? 'Vault export failed.' };
    }
    if (body.result?.outputPath) {
      shell.showItemInFolder(body.result.outputPath);
    }
    return {
      ok: true,
      outputPath: body.result?.outputPath,
      fileName: body.result?.fileName,
      bytes: body.result?.bytes,
      fileCount: body.result?.manifest?.fileCount,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

function handleExternalOpenFile(filePath: string): void {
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
}

const singleInstance =
  process.env['COUNSEL_OS_ALLOW_MULTI_INSTANCE'] === '1' ? true : app.requestSingleInstanceLock();

if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine, workingDirectory) => {
    for (const filePath of extractExternalFileArgs(commandLine, app.isPackaged, workingDirectory)) {
      handleExternalOpenFile(filePath);
    }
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

    const noticesDir = app.isPackaged
      ? join(process.resourcesPath ?? '', 'notices')
      : resolve(runtimeDir(), '../notices');
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildApplicationMenuTemplate({
          appName: app.name || 'Counsel OS',
          isMac: process.platform === 'darwin',
          isPackaged: app.isPackaged,
          onSwitchWorkspace: () => {
            void promptAndSwitchWorkspace();
          },
          onOpenWorkspaceFolder: () => {
            if (activeConn?.workspaceRoot) void shell.openPath(activeConn.workspaceRoot);
          },
          onOpenExternalUrl: url => {
            if (isSafeExternalUrl(url)) void shell.openExternal(url);
          },
          ...(existsSync(noticesDir)
            ? {
                onOpenNoticesFolder: () => {
                  void shell.openPath(noticesDir);
                },
              }
            : {}),
        }),
      ),
    );

    // Queue any document paths passed on initial launch (Windows/Linux file associations).
    for (const filePath of extractExternalFileArgs(process.argv, app.isPackaged)) {
      const payload = readExternalDropFile(filePath);
      if (payload) pendingExternalFiles.push(payload);
    }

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
    handleExternalOpenFile(filePath);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && activeConn) {
      void createMainWindow(activeConn);
    }
  });

  app.on('before-quit', event => {
    stopVoiceHelper(true);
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
