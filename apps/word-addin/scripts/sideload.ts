#!/usr/bin/env bun
/**
 * Local HTTPS & Sideload Helper for the Counsel OS Microsoft Word Task-Pane Add-in.
 *
 * Zero cloud relay: generates a local-only loopback TLS certificate (127.0.0.1 / localhost),
 * renders `manifest.xml` for your loopback port, installs/removes the manifest for macOS Word
 * (or writes a local Windows Shared Catalog copy), and optionally starts the local Counsel OS
 * daemon over HTTPS while minting a scoped per-session Word token.
 *
 * Usage:
 *   bun apps/word-addin/scripts/sideload.ts --install [--port 7432]
 *   bun apps/word-addin/scripts/sideload.ts --uninstall
 *   bun apps/word-addin/scripts/sideload.ts --serve [--port 7432] [--workspace <dir>] [--fake]
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_PORT = 7432;
const MANIFEST_FILENAME = 'counsel-os-word-addin.xml';

export function renderManifestXml(templateXml: string, port: number): string {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Port must be an integer between 1024 and 65535 (got ${port}).`);
  }
  return templateXml
    .replaceAll('https://127.0.0.1:7432', `https://127.0.0.1:${port}`)
    .replaceAll('https://localhost:7432', `https://localhost:${port}`);
}

export function macWordWefDir(home = homedir()): string {
  return join(home, 'Library', 'Containers', 'com.microsoft.Word', 'Data', 'Documents', 'wef');
}

export function certStoreDir(home = homedir()): string {
  const base = process.env['COUNSEL_OS_HOME']?.trim() || join(home, '.counsel-os');
  return join(base, 'word-addin-certs');
}

export function ensureLoopbackCert(dir = certStoreDir()): { certPath: string; keyPath: string; created: boolean } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = join(dir, 'loopback-cert.pem');
  const keyPath = join(dir, 'loopback-key.pem');
  if (existsSync(certPath) && existsSync(keyPath)) {
    return { certPath, keyPath, created: false };
  }

  const opensslCfg = [
    '[req]',
    'default_bits = 2048',
    'prompt = no',
    'default_md = sha256',
    'distinguished_name = dn',
    'x509_extensions = v3_ext',
    '[dn]',
    'CN = Counsel OS Local Word Loopback',
    'O = Eigen Software LLC',
    '[v3_ext]',
    'basicConstraints = critical, CA:FALSE',
    'keyUsage = critical, digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = IP:127.0.0.1, DNS:localhost',
  ].join('\n');

  const cfgPath = join(dir, 'openssl-loopback.cnf');
  writeFileSync(cfgPath, opensslCfg, { mode: 0o600 });
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-sha256',
        '-days',
        '365',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-config',
        cfgPath,
      ],
      { stdio: 'pipe' },
    );
    chmodSync(keyPath, 0o600);
    chmodSync(certPath, 0o644);
  } finally {
    rmSync(cfgPath, { force: true });
  }
  return { certPath, keyPath, created: true };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      install: { type: 'boolean' },
      uninstall: { type: 'boolean' },
      serve: { type: 'boolean' },
      port: { type: 'string' },
      workspace: { type: 'string' },
      fake: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help || (!values.install && !values.uninstall && !values.serve)) {
    console.log(`Counsel OS Word Add-in Local Sideload Helper

Usage:
  bun apps/word-addin/scripts/sideload.ts --install [--port 7432]
  bun apps/word-addin/scripts/sideload.ts --uninstall
  bun apps/word-addin/scripts/sideload.ts --serve [--port 7432] [--workspace <dir>] [--fake]`);
    return;
  }

  const port = values.port ? Number(values.port) : DEFAULT_PORT;
  const appRoot = resolve(dirname(import.meta.path), '..');
  const repoRoot = resolve(appRoot, '..', '..');
  const templatePath = join(appRoot, 'manifest.xml');
  const templateXml = readFileSync(templatePath, 'utf8');

  if (values.uninstall) {
    if (process.platform === 'darwin') {
      const target = join(macWordWefDir(), MANIFEST_FILENAME);
      if (existsSync(target)) {
        rmSync(target, { force: true });
        console.log(`Removed macOS Word sideload manifest: ${target}`);
      } else {
        console.log(`No macOS Word manifest found at: ${target}`);
      }
    } else {
      const winTarget = join(certStoreDir(), 'catalog', MANIFEST_FILENAME);
      rmSync(winTarget, { force: true });
      console.log(`Removed staged Windows manifest: ${winTarget}`);
    }
    return;
  }

  const { certPath, keyPath, created } = ensureLoopbackCert();
  if (created) {
    console.log(`Generated local loopback TLS certificate:\n  Cert: ${certPath}\n  Key:  ${keyPath}`);
    if (process.platform === 'darwin') {
      console.log(
        `\nTrust this local cert once for Word on macOS:\n  security add-trusted-cert -d -r trustRoot -k ~/Library/Keychains/login.keychain-db "${certPath}"`,
      );
    } else if (process.platform === 'win32') {
      console.log(
        `\nTrust this local cert once for Word on Windows (PowerShell):\n  Import-Certificate -FilePath "${certPath}" -CertStoreLocation Cert:\\CurrentUser\\Root`,
      );
    }
  }

  if (values.install) {
    const rendered = renderManifestXml(templateXml, port);
    if (process.platform === 'darwin') {
      const wefDir = macWordWefDir();
      mkdirSync(wefDir, { recursive: true });
      const outPath = join(wefDir, MANIFEST_FILENAME);
      writeFileSync(outPath, rendered, 'utf8');
      console.log(`Installed macOS Word add-in manifest to:\n  ${outPath}`);
      console.log('Restart Microsoft Word, open a document, and go to Home -> Add-ins -> My Add-ins -> Counsel OS.');
    } else {
      const catalogDir = join(certStoreDir(), 'catalog');
      mkdirSync(catalogDir, { recursive: true });
      const outPath = join(catalogDir, MANIFEST_FILENAME);
      writeFileSync(outPath, rendered, 'utf8');
      console.log(`Wrote Windows Word add-in manifest to:\n  ${outPath}`);
      console.log(
        'In Microsoft Word for Windows: File -> Options -> Trust Center -> Trust Center Settings -> Trusted Add-in Catalogs -> add the folder above as a shared catalog, restart Word, then Insert -> My Add-ins -> Shared Folder -> Counsel OS.',
      );
    }
  }

  if (values.serve) {
    console.log('Building Word task-pane bundle…');
    execFileSync('bun', ['run', '--cwd', appRoot, 'build'], { stdio: 'inherit' });
    const distDir = join(appRoot, 'dist');
    const rendered = renderManifestXml(templateXml, port);
    writeFileSync(join(distDir, 'manifest.xml'), rendered, 'utf8');

    const { startDaemon } = await import(join(repoRoot, 'apps', 'daemon', 'src', 'index.ts'));
    const { FakeDriver } = await import(join(repoRoot, 'packages', 'providers', 'src', 'index.ts'));

    const workspaceRoot = resolve(values.workspace ?? join(homedir(), 'Documents', 'Counsel OS'));
    const tls = { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') };
    const daemon = await startDaemon({
      workspaceRoot,
      port,
      tls,
      wordAddinDistDir: distDir,
      writeStateFile: true,
      ...(values.fake ? { drivers: [new FakeDriver([{ text: '{}' }])] } : {}),
    });

    // Mint a dedicated, origin-pinned per-session Word token
    const sessionRes = await fetch(`${daemon.url}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'pair-1',
        method: 'word.sessionCreate',
        params: {
          label: 'Local Word Sideload Session',
          allowedOrigin: `https://127.0.0.1:${port}`,
        },
      }),
      // Local self-signed cert in dev sideload helper
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    const sessionJson = (await sessionRes.json()) as {
      ok: boolean;
      result?: { sessionId: string; token: string; expiresAt: string };
    };

    console.log(`\nCounsel OS Word Add-in listening locally on https://127.0.0.1:${port}/word-addin/taskpane.html`);
    if (sessionJson.ok && sessionJson.result) {
      console.log(`Word Session ID:    ${sessionJson.result.sessionId}`);
      console.log(`Word Session Token: ${sessionJson.result.token}`);
      console.log(`Expires At:         ${sessionJson.result.expiresAt}`);
      console.log('\nPaste the Word Session Token above into the Counsel OS task pane inside Word.');
    }

    await new Promise<void>(resolveStop => {
      const stop = async () => {
        await daemon.stop();
        resolveStop();
      };
      process.once('SIGINT', () => void stop());
      process.once('SIGTERM', () => void stop());
    });
  }
}

if (import.meta.main) {
  void main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
