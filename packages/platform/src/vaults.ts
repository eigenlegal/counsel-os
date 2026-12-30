import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  AutonomyCeiling,
  CredentialScope,
  MatterLocality,
  VaultId,
  VaultKind,
  VaultManifest,
  VaultRegistry,
  VaultRegistryEntry,
  type VaultActorIdentity,
} from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';

const SECRET_FIELD_RE = /(key|secret|token|pass|auth|cred|bearer|cookie|session)/i;
const VAULT_FILE_MODE = { mode: 0o600, dirMode: 0o700 } as const;

export function vaultsRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(counselHome(env), 'vaults.json');
}

export function vaultManifestPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.counsel', 'vault.json');
}

function canonicalDirPath(dir: string): string {
  const abs = resolve(dir);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  return abs;
}

/** Builds a clean, valid `VaultId` slug from a human name or folder basename. */
export function slugifyVaultId(raw: string, fallback = 'vault'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const candidate = cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : fallback;
  return VaultId.parse(candidate);
}

/**
 * Deterministic vault ID for legacy single-folder workspaces that do not yet have
 * `.counsel/vault.json`. Incorporates a short hash of the canonical folder path so
 * two distinct folders with the same basename never collide in Keychain.
 */
export function deriveLegacyVaultId(workspaceRoot: string): string {
  const canonical = canonicalDirPath(workspaceRoot);
  const slug = slugifyVaultId(basename(canonical) || 'workspace', 'workspace').slice(0, 32);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 8);
  return `${slug}-${hash}`;
}

function backupCorruptFile(file: string): void {
  try {
    if (existsSync(file)) {
      copyFileSync(file, `${file}.bak`);
    }
  } catch {
    /* non-fatal */
  }
}

export interface LoadedVaultManifest {
  manifest: VaultManifest;
  existsOnDisk: boolean;
  corrupt?: boolean;
}

/**
 * Loads `<workspaceRoot>/.counsel/vault.json` if present, or synthesizes a
 * backward-compatible legacy manifest for existing single-folder workspaces.
 *
 * Security invariant: if `.counsel/vault.json` exists on disk but is corrupt or
 * unreadable, we back it up to `.bak` and FAIL CLOSED (`local_only` + `isolated`
 * + `L1`) so corruption can never silently downgrade vault privacy or credentials.
 */
export function loadVaultManifest(
  workspaceRoot: string,
  opts: { createIfMissing?: boolean } = {},
): LoadedVaultManifest {
  const canonical = canonicalDirPath(workspaceRoot);
  const file = vaultManifestPath(canonical);
  if (!existsSync(file)) {
    const manifest = VaultManifest.parse({
      version: 1,
      id: deriveLegacyVaultId(canonical),
      name: basename(canonical) || 'Default Vault',
      kind: 'personal',
      defaultLocality: 'standard',
      autonomyCeiling: 'L2',
      // Backward-compatible fallback for legacy single-folder workspaces:
      // personal API keys still resolve from shared Keychain, while OAuth & MCP
      // credentials remain strictly vault-scoped.
      credentialScope: 'shared_local_only',
      connectors: {},
      mcpServers: [],
    });
    if (opts.createIfMissing) {
      saveVaultManifest(canonical, manifest);
      return { manifest, existsOnDisk: true };
    }
    return { manifest, existsOnDisk: false };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    backupCorruptFile(file);
    return {
      existsOnDisk: true,
      corrupt: true,
      manifest: VaultManifest.parse({
        version: 1,
        id: deriveLegacyVaultId(canonical),
        name: basename(canonical) || 'Vault (Corrupt Manifest)',
        kind: 'personal',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L1',
        credentialScope: 'isolated',
        connectors: {},
        mcpServers: [],
      }),
    };
  }

  const parsed = VaultManifest.safeParse(raw);
  if (parsed.success) {
    return { manifest: parsed.data, existsOnDisk: true };
  }

  backupCorruptFile(file);
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const id = VaultId.safeParse(obj['id']).success ? (obj['id'] as string) : deriveLegacyVaultId(canonical);
  const name =
    typeof obj['name'] === 'string' && obj['name'].trim()
      ? obj['name'].trim().slice(0, 120)
      : basename(canonical) || 'Vault';
  const kind = VaultKind.safeParse(obj['kind']).success ? (obj['kind'] as VaultKind) : 'personal';
  const locality = MatterLocality.safeParse(obj['defaultLocality']).success
    ? (obj['defaultLocality'] as MatterLocality)
    : 'local_only';
  const autonomy = AutonomyCeiling.safeParse(obj['autonomyCeiling']).success
    ? (obj['autonomyCeiling'] as AutonomyCeiling)
    : 'L1';
  const scope = CredentialScope.safeParse(obj['credentialScope']).success
    ? (obj['credentialScope'] as CredentialScope)
    : 'isolated';

  return {
    existsOnDisk: true,
    corrupt: true,
    manifest: VaultManifest.parse({
      version: 1,
      id,
      name,
      kind,
      defaultLocality: locality,
      autonomyCeiling: autonomy,
      credentialScope: scope,
      connectors: {},
      mcpServers: [],
    }),
  };
}

/** Atomically writes `<workspaceRoot>/.counsel/vault.json` at mode 0600. */
export function saveVaultManifest(workspaceRoot: string, manifest: VaultManifest): VaultManifest {
  const now = new Date().toISOString();
  const parsed = VaultManifest.parse({
    ...manifest,
    version: 1,
    createdAt: manifest.createdAt ?? now,
    updatedAt: now,
  });
  writeFileAtomic(vaultManifestPath(workspaceRoot), `${JSON.stringify(parsed, null, 2)}\n`, VAULT_FILE_MODE);
  return parsed;
}

/**
 * Returns an export-safe copy of `VaultManifest` guaranteed free of any secret-like
 * fields, OAuth tokens, or MCP credentials.
 */
export function sanitizeVaultManifest(manifest: VaultManifest): VaultManifest {
  const parsed = VaultManifest.parse(manifest);
  const cleanProviders = parsed.providers?.map(p => {
    const cleanExtra: Record<string, string> = {};
    if (p.extra) {
      for (const [k, v] of Object.entries(p.extra)) {
        if (!SECRET_FIELD_RE.test(k)) cleanExtra[k] = v;
      }
    }
    return {
      id: p.id,
      ...(p.baseURL ? { baseURL: p.baseURL } : {}),
      ...(Object.keys(cleanExtra).length > 0 ? { extra: cleanExtra } : {}),
    };
  });

  return VaultManifest.parse({
    version: 1,
    id: parsed.id,
    name: parsed.name,
    kind: parsed.kind,
    ...(parsed.principal ? { principal: parsed.principal } : {}),
    defaultLocality: parsed.defaultLocality,
    autonomyCeiling: parsed.autonomyCeiling,
    ...(parsed.defaultActor ? { defaultActor: parsed.defaultActor } : {}),
    credentialScope: parsed.credentialScope,
    ...(parsed.defaultProvider ? { defaultProvider: parsed.defaultProvider } : {}),
    ...(cleanProviders !== undefined ? { providers: cleanProviders } : {}),
    connectors: { ...parsed.connectors },
    mcpServers: parsed.mcpServers.map(s => ({ ...s })),
    ...(parsed.createdAt ? { createdAt: parsed.createdAt } : {}),
    ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
  });
}

/**
 * Loads `<counselHome>/vaults.json` resiliently: validates each vault row
 * independently and backs up corrupt JSON to `.bak`.
 */
export function loadVaultRegistry(env: NodeJS.ProcessEnv = process.env): VaultRegistry {
  const file = vaultsRegistryPath(env);
  if (!existsSync(file)) return VaultRegistry.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    backupCorruptFile(file);
    return VaultRegistry.parse({});
  }
  const direct = VaultRegistry.safeParse(raw);
  if (direct.success) return direct.data;

  backupCorruptFile(file);
  if (!raw || typeof raw !== 'object') return VaultRegistry.parse({});
  const obj = raw as Record<string, unknown>;
  const vaults: VaultRegistryEntry[] = [];
  if (Array.isArray(obj['vaults'])) {
    for (const item of obj['vaults']) {
      const parsed = VaultRegistryEntry.safeParse(item);
      if (parsed.success) vaults.push(parsed.data);
    }
  }
  const activeVaultId =
    typeof obj['activeVaultId'] === 'string' && vaults.some(v => v.id === obj['activeVaultId'])
      ? obj['activeVaultId']
      : undefined;
  return {
    version: 1,
    ...(activeVaultId ? { activeVaultId } : {}),
    vaults,
  };
}

/** Atomically writes `<counselHome>/vaults.json` at mode 0600 inside a 0700 directory. */
export function saveVaultRegistry(registry: VaultRegistry, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = VaultRegistry.parse(registry);
  writeFileAtomic(vaultsRegistryPath(env), `${JSON.stringify(parsed, null, 2)}\n`, VAULT_FILE_MODE);
}

/** Upserts a vault entry into `<counselHome>/vaults.json` (0600). */
export function registerVault(
  workspaceRoot: string,
  manifest: VaultManifest,
  opts: { setActive?: boolean; env?: NodeJS.ProcessEnv } = {},
): VaultRegistry {
  const env = opts.env ?? process.env;
  const canonical = canonicalDirPath(workspaceRoot);
  const reg = loadVaultRegistry(env);
  const now = new Date().toISOString();
  const existing = reg.vaults.find(v => v.id === manifest.id || canonicalDirPath(v.path) === canonical);

  const entry: VaultRegistryEntry = VaultRegistryEntry.parse({
    id: manifest.id,
    name: manifest.name,
    kind: manifest.kind,
    ...(manifest.principal ? { principal: manifest.principal } : {}),
    path: canonical,
    defaultLocality: manifest.defaultLocality,
    autonomyCeiling: manifest.autonomyCeiling,
    credentialScope: manifest.credentialScope,
    createdAt: manifest.createdAt ?? existing?.createdAt ?? now,
    lastOpenedAt: opts.setActive ? now : existing?.lastOpenedAt ?? now,
  });

  const nextVaults = reg.vaults.filter(v => v.id !== entry.id && canonicalDirPath(v.path) !== canonical);
  nextVaults.push(entry);
  nextVaults.sort((a, b) => a.name.localeCompare(b.name));

  const next: VaultRegistry = {
    version: 1,
    ...(opts.setActive
      ? { activeVaultId: entry.id }
      : reg.activeVaultId
        ? { activeVaultId: reg.activeVaultId }
        : {}),
    vaults: nextVaults,
  };
  saveVaultRegistry(next, env);
  return next;
}

export interface CreateVaultInput {
  path: string;
  name: string;
  kind?: VaultKind;
  id?: string;
  principal?: string;
  defaultLocality?: MatterLocality;
  autonomyCeiling?: AutonomyCeiling;
  defaultActor?: VaultActorIdentity;
  credentialScope?: CredentialScope;
  defaultProvider?: string;
  setActive?: boolean;
}

/**
 * Creates a sovereign vault folder, writes `.counsel/vault.json` (0600), ensures
 * standard subfolders exist, and registers the vault in `<counselHome>/vaults.json`.
 */
export function createVault(
  input: CreateVaultInput,
  env: NodeJS.ProcessEnv = process.env,
): { manifest: VaultManifest; path: string; registry: VaultRegistry } {
  const absPath = resolve(input.path);
  mkdirSync(absPath, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(absPath);

  for (const sub of ['practice/library', 'practice/authorities', 'counterparties', 'matters', '.counsel/backups']) {
    mkdirSync(join(canonical, sub), { recursive: true, mode: 0o700 });
  }

  const reg = loadVaultRegistry(env);
  let id = input.id ? VaultId.parse(input.id) : slugifyVaultId(input.name, 'vault');
  if (!input.id) {
    let suffix = 2;
    while (reg.vaults.some(v => v.id.toLowerCase() === id.toLowerCase() && canonicalDirPath(v.path) !== canonical)) {
      id = VaultId.parse(`${slugifyVaultId(input.name, 'vault').slice(0, 48)}-${suffix}`);
      suffix += 1;
    }
  } else if (reg.vaults.some(v => v.id.toLowerCase() === id.toLowerCase() && canonicalDirPath(v.path) !== canonical)) {
    throw new Error(`Vault ID "${id}" is already registered at another path.`);
  }

  const kind = input.kind ?? 'personal';
  const now = new Date().toISOString();
  const manifest = saveVaultManifest(
    canonical,
    VaultManifest.parse({
      version: 1,
      id,
      name: input.name.trim(),
      kind,
      ...(input.principal?.trim() ? { principal: input.principal.trim() } : {}),
      defaultLocality: input.defaultLocality ?? 'standard',
      autonomyCeiling: input.autonomyCeiling ?? 'L2',
      ...(input.defaultActor ? { defaultActor: input.defaultActor } : {}),
      credentialScope: input.credentialScope ?? 'isolated',
      ...(input.defaultProvider ? { defaultProvider: input.defaultProvider } : {}),
      providers: [],
      connectors: {},
      mcpServers: [],
      createdAt: now,
      updatedAt: now,
    }),
  );

  const registry = registerVault(canonical, manifest, { setActive: input.setActive ?? false, env });
  return { manifest, path: canonical, registry };
}

/**
 * Resolves a `--vault <id|name>` reference against `<counselHome>/vaults.json`.
 * Matches exact id (case-insensitive) first, then exact name (case-insensitive).
 */
export function resolveVaultRef(ref: string, env: NodeJS.ProcessEnv = process.env): VaultRegistryEntry | null {
  const needle = ref.trim().toLowerCase();
  if (!needle) return null;
  const reg = loadVaultRegistry(env);
  const byId = reg.vaults.find(v => v.id.toLowerCase() === needle);
  if (byId) return byId;
  const byName = reg.vaults.find(v => v.name.toLowerCase() === needle);
  if (byName) return byName;
  return null;
}

export function removeVaultFromRegistry(vaultId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const reg = loadVaultRegistry(env);
  const nextVaults = reg.vaults.filter(v => v.id !== vaultId);
  if (nextVaults.length === reg.vaults.length) return false;
  saveVaultRegistry(
    {
      version: 1,
      ...(reg.activeVaultId && reg.activeVaultId !== vaultId ? { activeVaultId: reg.activeVaultId } : {}),
      vaults: nextVaults,
    },
    env,
  );
  return true;
}
