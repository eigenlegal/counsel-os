import { VaultExportManifest, type VaultExportEntry, type VaultManifest } from '@counsel-os/contracts';
import { createZipArchive } from '@counsel-os/documents';
import { sanitizeVaultManifest } from '@counsel-os/platform';
import { foldSegment, sha256Bytes, type WorkspaceStore } from './workspace';

const EXPORT_ROOT_DIRS = ['practice', 'counterparties', 'matters', 'kernel', 'processes'] as const;

const EXCLUDED_DATABASE_RE = /\.(db|db-wal|db-shm|sqlite|sqlite3)$/i;
const EXCLUDED_SECRET_NAMES = new Set([
  'secrets.json',
  '.env',
  '.env.local',
  '.env.production',
  'oauth.json',
  'tokens.json',
  'credentials.json',
]);
const EXCLUDED_DIR_SEGMENTS = new Set([
  '.counsel',
  '.git',
  '.obsidian',
  'node_modules',
  'snapshots',
  'redline-snapshots',
  'backups',
]);

function isExcludedExportPath(relPath: string): boolean {
  if (EXCLUDED_DATABASE_RE.test(relPath)) return true;
  const segments = relPath.split('/').map(s => foldSegment(s));
  for (const seg of segments) {
    if (EXCLUDED_DIR_SEGMENTS.has(seg)) return true;
  }
  const fileName = segments[segments.length - 1] ?? '';
  if (EXCLUDED_SECRET_NAMES.has(fileName)) return true;
  if (fileName.endsWith('.keychain') || fileName.endsWith('.keychain-db') || fileName.endsWith('.pem') || fileName.endsWith('.p12')) {
    return true;
  }
  return false;
}

export function vaultExportFileName(vaultId: string, now = new Date()): string {
  const date = now.toISOString().slice(0, 10);
  const safeId = vaultId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'vault';
  return `${safeId}-export-${date}.zip`;
}

export interface VaultExportResult {
  fileName: string;
  zipBytes: Uint8Array;
  manifest: VaultExportManifest;
}

/**
 * Builds a clean, portable, sanitized `.zip` export of a sovereign vault:
 * - Includes: `practice/`, `counterparties/`, `matters/`, sanitized `vault.json`,
 *   and `EXPORT_MANIFEST.json` (complete SHA-256 inventory).
 * - Explicitly excludes: `.counsel/state.db*` cache, snapshots, backups, eval caches,
 *   symlinks, and ALL Keychain secrets, OAuth tokens, and MCP credentials.
 */
export function exportVaultZip(
  workspace: WorkspaceStore,
  manifest: VaultManifest,
  opts: { now?: Date } = {},
): VaultExportResult {
  const now = opts.now ?? new Date();
  const archiveEntries: Record<string, Uint8Array> = {};
  const inventory: VaultExportEntry[] = [];
  const excluded = [
    '.counsel/state.db*',
    '.counsel/kernel.db*',
    '.counsel/snapshots/**',
    '.counsel/backups/**',
    'keychain/secrets',
    'oauth_tokens',
    'mcp_credentials',
  ];

  const encoder = new TextEncoder();

  for (const dir of EXPORT_ROOT_DIRS) {
    if (!workspace.exists(dir)) continue;
    const walked = workspace.walkFiles(dir, (badPath) => {
      excluded.push(badPath);
    });
    for (const entry of walked) {
      if (isExcludedExportPath(entry.path)) {
        excluded.push(entry.path);
        continue;
      }
      const bytes = workspace.readBytes(entry.path);
      archiveEntries[entry.path] = bytes;
      inventory.push({
        path: entry.path,
        sha256: sha256Bytes(bytes),
        bytes: bytes.byteLength,
      });
    }
  }

  // Always include sanitized `vault.json` (zero secrets, zero OAuth/MCP credentials).
  const sanitized = sanitizeVaultManifest(manifest);
  const vaultJsonBytes = encoder.encode(`${JSON.stringify(sanitized, null, 2)}\n`);
  archiveEntries['vault.json'] = vaultJsonBytes;
  inventory.push({
    path: 'vault.json',
    sha256: sha256Bytes(vaultJsonBytes),
    bytes: vaultJsonBytes.byteLength,
  });

  inventory.sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = inventory.reduce((sum, item) => sum + item.bytes, 0);

  const exportManifest: VaultExportManifest = VaultExportManifest.parse({
    version: 1,
    exportedAt: now.toISOString(),
    vaultId: sanitized.id,
    vaultName: sanitized.name,
    kind: sanitized.kind,
    ...(sanitized.principal ? { principal: sanitized.principal } : {}),
    defaultLocality: sanitized.defaultLocality,
    autonomyCeiling: sanitized.autonomyCeiling,
    excluded: [...new Set(excluded)],
    fileCount: inventory.length,
    totalBytes,
    files: inventory,
  });

  archiveEntries['EXPORT_MANIFEST.json'] = encoder.encode(`${JSON.stringify(exportManifest, null, 2)}\n`);

  const zipBytes = createZipArchive(archiveEntries);
  return {
    fileName: vaultExportFileName(sanitized.id, now),
    zipBytes,
    manifest: exportManifest,
  };
}
