import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { isSafeExternalUrl, resolveSafeDesktopOpenPath } from './security';

let mainWindow: BrowserWindow | null = null;
let daemonProc: ChildProcess | null = null;

interface DaemonConnection {
  url: string;
  wsUrl: string;
  token: string;
  workspaceRoot: string;
}

let activeConn: DaemonConnection | null = null;

function defaultWorkspace(): string {
  return process.env['COUNSEL_OS_WORKSPACE'] ?? join(homedir(), 'Documents', 'Counsel OS');
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for local Counsel OS daemon to start.');
}

async function startLocalDaemon(workspaceRoot: string): Promise<DaemonConnection> {
  const token = randomBytes(32).toString('hex');
  const port = Number(process.env['COUNSEL_OS_PORT'] ?? 7431);
  const webDistDir = resolve(import.meta.dirname, '../../web/dist');
  const cliEntry = resolve(import.meta.dirname, '../../cli/src/index.ts');
  const packagedBin = join(process.resourcesPath ?? '', 'counsel-os');

  const cmd = existsSync(packagedBin) ? packagedBin : 'bun';
  const args = existsSync(packagedBin)
    ? ['serve', '--workspace', workspaceRoot, '--port', String(port)]
    : [cliEntry, 'serve', '--workspace', workspaceRoot, '--port', String(port)];

  // Pass token & webDistDir via environment (never CLI argv so `ps` cannot read the token).
  daemonProc = spawn(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      COUNSEL_OS_DAEMON_TOKEN: token,
      COUNSEL_OS_WEB_DIST: existsSync(webDistDir) ? webDistDir : '',
    },
  });

  const url = `http://127.0.0.1:${port}`;
  await waitForHealth(url);
  return { url, wsUrl: `ws://127.0.0.1:${port}/ws`, token, workspaceRoot };
}

function stopLocalDaemon(): void {
  if (daemonProc && !daemonProc.killed) {
    daemonProc.kill('SIGTERM');
    daemonProc = null;
  }
}

async function createMainWindow(conn: DaemonConnection): Promise<void> {
  const preloadPath = resolve(import.meta.dirname, 'preload.js');
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'Counsel OS',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Block untrusted navigations; open http(s) links safely in the OS browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith(conn.url) && !targetUrl.startsWith('http://127.0.0.1:5173')) {
      event.preventDefault();
      if (isSafeExternalUrl(targetUrl)) void shell.openExternal(targetUrl);
    }
  });

  const devUrl = process.env['COUNSEL_DESKTOP_DEV_URL'];
  await mainWindow.loadURL(devUrl || conn.url);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('counsel:getConnection', () => {
  if (!activeConn) throw new Error('Daemon not initialized');
  return activeConn;
});

ipcMain.handle('counsel:openFile', async (_event, relPath: unknown) => {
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

ipcMain.handle('counsel:chooseWorkspace', async () => {
  if (!mainWindow) return { path: null };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose Counsel OS Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return { path: picked.canceled ? null : picked.filePaths[0] ?? null };
});

app.whenReady().then(async () => {
  activeConn = await startLocalDaemon(defaultWorkspace());
  await createMainWindow(activeConn);
});

app.on('before-quit', () => {
  stopLocalDaemon();
});

app.on('window-all-closed', () => {
  stopLocalDaemon();
  if (process.platform !== 'darwin') app.quit();
});
