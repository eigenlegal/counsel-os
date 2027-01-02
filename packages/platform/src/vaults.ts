import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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
  type VaultListEntry,
  type VaultListResponse,
} from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';

const SECRET_FIELD_RE = /(key|secret|token|pass|auth|cred|bearer|cookie|session)/i;
const VAULT_FILE_MODE = { mode: 0o600, dirMode: 0o700 } as const;

export class VaultAlreadyExistsError extends Error {
  readonly code = 'VAULT_ALREADY_EXISTS' as const;
  readonly path: string;
  readonly existing: LoadedVaultManifest;

  constructor(path: string, existing: LoadedVaultManifest) {
    super(
      `A vault already exists at "${path}" (${existing.manifest.name}, ${existing.manifest.kind}, ${existing.manifest.defaultLocality}). Open the existing vault instead of overwriting it.`,
    );
    this.name = 'VaultAlreadyExistsError';
    this.path = path;
    this.existing = existing;
  }
}

export class VaultIdCollisionError extends Error {
  readonly code = 'VAULT_ID_COLLISION' as const;
  readonly vaultId: string;
  readonly existingPath: string;
  readonly attemptedPath: string;

  constructor(vaultId: string, existingPath: string, attemptedPath: string) {
    super(
      `Vault ID "${vaultId}" is already in use by a live vault at "${existingPath}". Refusing to share its Keychain namespace with "${attemptedPath}".`,
    );
    this.name = 'VaultIdCollisionError';
    this.vaultId = vaultId;
    this.existingPath = existingPath;
    this.attemptedPath = attemptedPath;
  }
}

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

/**
 * Canonical identity of a vault folder on this machine: symlinks resolved and, on a file system that
 * ignores case, the real letter case. Two spellings of one folder always give the same path.
 */
export function canonicalVaultPath(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** The policy fields of a vault. A change of any of them to a weaker value is a privacy downgrade. */
export type VaultPrivacyPolicy = Pick<VaultManifest, 'defaultLocality' | 'credentialScope' | 'autonomyCeiling'>;

const LOCALITY_STRICTNESS: Readonly<Record<MatterLocality, number>> = { standard: 0, enterprise_only: 1, local_only: 2 };
const SCOPE_STRICTNESS: Readonly<Record<CredentialScope, number>> = { shared_local_only: 0, isolated: 1 };
const AUTONOMY_STRICTNESS: Readonly<Record<AutonomyCeiling, number>> = { L3: 0, L2: 1, L1: 2 };

/** Combines two vault policies. The stricter value of each field wins. */
export function stricterVaultPolicy(a: VaultPrivacyPolicy, b: VaultPrivacyPolicy): VaultPrivacyPolicy {
  return {
    defaultLocality:
      LOCALITY_STRICTNESS[a.defaultLocality] >= LOCALITY_STRICTNESS[b.defaultLocality]
        ? a.defaultLocality
        : b.defaultLocality,
    credentialScope:
      SCOPE_STRICTNESS[a.credentialScope] >= SCOPE_STRICTNESS[b.credentialScope] ? a.credentialScope : b.credentialScope,
    autonomyCeiling:
      AUTONOMY_STRICTNESS[a.autonomyCeiling] >= AUTONOMY_STRICTNESS[b.autonomyCeiling]
        ? a.autonomyCeiling
        : b.autonomyCeiling,
  };
}

/** Names each policy field that `next` makes weaker than `current`. Empty when `next` is not a downgrade. */
export function listPrivacyDowngrades(current: VaultPrivacyPolicy, next: VaultPrivacyPolicy): string[] {
  const floor = stricterVaultPolicy(current, next);
  return (['defaultLocality', 'credentialScope', 'autonomyCeiling'] as const)
    .filter(field => floor[field] !== next[field])
    .map(field => `${field}: ${current[field]} → ${next[field]}`);
}

export class VaultPrivacyDowngradeError extends Error {
  readonly code = 'PRIVACY_DOWNGRADE_REQUIRES_CONFIRMATION' as const;
  readonly downgrades: string[];

  constructor(downgrades: string[], message?: string) {
    super(
      message ??
        `This change makes the vault privacy policy weaker (${downgrades.join('; ')}). Confirm the change to continue.`,
    );
    this.name = 'VaultPrivacyDowngradeError';
    this.downgrades = downgrades;
  }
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
 * Generates a unique `VaultId` by appending an 8-hex-char cryptographic random
 * suffix to the name slug so deleted/recreated vaults with the same name never
 * reuse an earlier Keychain namespace or inherit stale OAuth tokens.
 */
export function generateUniqueVaultId(
  name: string,
  existingIds: ReadonlySet<string> = new Set(),
): string {
  const slug = slugifyVaultId(name, 'vault').slice(0, 48);
  for (let attempt = 0; attempt < 32; attempt++) {
    const suffix = randomBytes(4).toString('hex');
    const candidate = VaultId.parse(`${slug}-${suffix}`);
    if (!existingIds.has(candidate.toLowerCase())) return candidate;
  }
  return VaultId.parse(`${slug.slice(0, 32)}-${randomBytes(8).toString('hex')}`);
}

/**
 * Shared shell environment variables stripped whenever a vault operates with
 * `credentialScope === 'isolated'` so company/client vaults never silently
 * inherit personal shell API keys, cloud profiles, or OAuth apps.
 */
export const ISOLATED_ENV_CREDENTIAL_KEYS: readonly string[] = [
  // Hosted provider API keys & base URL overrides
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'AZURE_API_KEY',
  'AZURE_RESOURCE_NAME',
  // AWS Bedrock / SigV4 credentials, bearer token, and profile/region selectors
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  // Google Cloud / Vertex AI credentials, express API key, and project/location selectors
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'CLOUDSDK_CONFIG',
  'GOOGLE_VERTEX_API_KEY',
  'GOOGLE_VERTEX_PROJECT',
  'GOOGLE_VERTEX_LOCATION',
  // Primary-law & web-search connector credentials
  'COURTLISTENER_API_TOKEN',
  'COURTLISTENER_TOKEN',
  'BRAVE_API_KEY',
  'TAVILY_API_KEY',
  'EXA_API_KEY',
  // Cloud OAuth client credentials
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
];

/**
 * Returns a copy of `env` with all shared shell credential variables removed.
 * Accepts optional `extraKeys` so callers (e.g. daemon with `VENDOR_CATALOG`)
 * can add dynamically derived keys.
 */
export function stripIsolatedVaultEnv(
  env: NodeJS.ProcessEnv,
  extraKeys: Iterable<string> = [],
): NodeJS.ProcessEnv {
  const blocked = new Set<string>(ISOLATED_ENV_CREDENTIAL_KEYS);
  for (const k of extraKeys) {
    if (k) blocked.add(k);
  }
  const filtered: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!blocked.has(k)) filtered[k] = v;
  }
  return filtered;
}

/**
 * Strips URL userinfo (`user:pass@`), query string (`?token=...`), and fragment
 * (`#...`) so exported/API manifests never leak inline credentials.
 * When `originOnly` is true (used for MCP server URLs), strips the path as well
 * so hosted MCP endpoints with path-embedded secrets export only `scheme://host[:port]`.
 */
export function sanitizeUrlForExport(raw: string, opts: { originOnly?: boolean } = {}): string {
  try {
    const u = new URL(raw);
    if (opts.originOnly) {
      return u.origin;
    }
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return opts.originOnly ? '' : raw.replace(/[?#].*$/, '');
  }
}

/**
 * Returns `true` when `dirPath` still exists on disk as a live vault owning `vaultId`.
 * Used to distinguish a copied vault folder (two live paths sharing one ID) from a
 * legitimately moved folder (old path no longer exists).
 */
function isLiveVaultAtPath(dirPath: string, vaultId: string): boolean {
  const abs = resolve(dirPath);
  if (!existsSync(abs)) return false;
  const canonical = canonicalDirPath(abs);
  const file = vaultManifestPath(canonical);
  if (!existsSync(file)) {
    // Legacy folder without .counsel/vault.json: live if it resolves to the same legacy ID
    return deriveLegacyVaultId(canonical).toLowerCase() === vaultId.toLowerCase();
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof raw?.['id'] === 'string') {
      return raw['id'].trim().toLowerCase() === vaultId.toLowerCase();
    }
    // Corrupt manifest on disk — fail closed and treat as live collision
    return true;
  } catch {
    return true;
  }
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
  /** True when `.counsel/vault.json` was missing and the policy came from the vault registry. */
  restoredFromRegistry?: true;
  /** Messages for the operator, for example a stricter recorded policy that replaced the one on disk. */
  notices?: string[];
}

function findRegisteredVault(canonical: string, env: NodeJS.ProcessEnv): VaultRegistryEntry | undefined {
  const target = canonicalVaultPath(canonical);
  return loadVaultRegistry(env).vaults.find(v => canonicalVaultPath(v.path) === target);
}

/** True when this machine has a recorded policy for the folder. */
export function isVaultRegistered(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return findRegisteredVault(workspaceRoot, env) !== undefined;
}

/** Keeps the stricter policy of the registry row when the manifest on disk is weaker. */
function applyRegistryFloor(
  loaded: LoadedVaultManifest,
  registered: VaultRegistryEntry | undefined,
): LoadedVaultManifest {
  if (!registered) return loaded;
  const downgrades = listPrivacyDowngrades(registered, loaded.manifest);
  if (downgrades.length === 0) return loaded;
  return {
    ...loaded,
    manifest: VaultManifest.parse({ ...loaded.manifest, ...stricterVaultPolicy(registered, loaded.manifest) }),
    notices: [
      ...(loaded.notices ?? []),
      `vault.json is weaker than the policy recorded on this machine (${downgrades.join('; ')}). The stricter policy stays active. To change it, edit the vault settings in Counsel OS and confirm the downgrade.`,
    ],
  };
}

/**
 * Loads `<workspaceRoot>/.counsel/vault.json` if present, or synthesizes a
 * backward-compatible legacy manifest for existing single-folder workspaces.
 *
 * Security invariant: if `.counsel/vault.json` exists on disk but is corrupt or
 * unreadable, we back it up to `.bak` and FAIL CLOSED (`local_only` + `isolated`
 * + `L1`) so corruption can never silently downgrade vault privacy or credentials.
 *
 * The registry row of this path is a policy floor: a manifest that is missing or weaker than the row
 * never lowers the locality, credential scope, or autonomy ceiling (H4).
 */
export function loadVaultManifest(
  workspaceRoot: string,
  opts: { createIfMissing?: boolean; env?: NodeJS.ProcessEnv } = {},
): LoadedVaultManifest {
  const canonical = canonicalDirPath(workspaceRoot);
  const registered = findRegisteredVault(canonical, opts.env ?? process.env);
  return applyRegistryFloor(readVaultManifest(canonical, registered, opts.createIfMissing === true), registered);
}

/** A legacy folder that was registered but never had its own `vault.json` or a policy of its own. */
function isUnconfiguredLegacyRow(canonical: string, row: VaultRegistryEntry): boolean {
  return (
    row.id.toLowerCase() === deriveLegacyVaultId(canonical).toLowerCase() &&
    row.defaultLocality === 'standard' &&
    row.credentialScope === 'shared_local_only'
  );
}

function readVaultManifest(
  canonical: string,
  registered: VaultRegistryEntry | undefined,
  createIfMissing: boolean,
): LoadedVaultManifest {
  const file = vaultManifestPath(canonical);
  if (!existsSync(file)) {
    if (registered && !isUnconfiguredLegacyRow(canonical, registered)) {
      const manifest = VaultManifest.parse({
        version: 1,
        id: registered.id,
        name: registered.name,
        kind: registered.kind,
        ...(registered.principal ? { principal: registered.principal } : {}),
        defaultLocality: registered.defaultLocality,
        autonomyCeiling: registered.autonomyCeiling,
        credentialScope: registered.credentialScope,
        providers: [],
        connectors: {},
        mcpServers: [],
        ...(registered.createdAt ? { createdAt: registered.createdAt } : {}),
      });
      // `existsOnDisk` stays true: this vault has its own settings, so it must not use the global ones.
      return {
        manifest: createIfMissing ? saveVaultManifest(canonical, manifest) : manifest,
        existsOnDisk: true,
        restoredFromRegistry: true,
        notices: [
          'vault.json was missing. The privacy policy was restored from the record on this machine. Set up the model providers and connectors again.',
        ],
      };
    }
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
    if (createIfMissing) {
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
 * fields, OAuth tokens, MCP CLI args, URL credentials/queries/fragments, or MCP credentials.
 */
export function sanitizeVaultManifest(manifest: VaultManifest): VaultManifest {
  const parsed = VaultManifest.parse(manifest);
  const cleanProviders = parsed.providers?.map(p => {
    const cleanExtra: Record<string, string> = {};
    if (p.extra) {
      for (const [k, v] of Object.entries(p.extra)) {
        if (!SECRET_FIELD_RE.test(k)) {
          cleanExtra[k] = /^https?:\/\//i.test(v) ? sanitizeUrlForExport(v) : v;
        }
      }
    }
    return {
      id: p.id,
      ...(p.baseURL ? { baseURL: sanitizeUrlForExport(p.baseURL) } : {}),
      ...(Object.keys(cleanExtra).length > 0 ? { extra: cleanExtra } : {}),
    };
  });

  const cleanMcpServers = parsed.mcpServers.map(s => {
    const { args: _droppedArgs, url, ...rest } = s;
    const originUrl = url ? sanitizeUrlForExport(url, { originOnly: true }) : '';
    return {
      ...rest,
      ...(originUrl ? { url: originUrl } : {}),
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
    ...(parsed.reasoningEffort ? { reasoningEffort: parsed.reasoningEffort } : {}),
    ...(cleanProviders !== undefined ? { providers: cleanProviders } : {}),
    connectors: { ...parsed.connectors },
    mcpServers: cleanMcpServers,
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

/**
 * Checks whether a registered vault directory currently exists on disk.
 * Uses `statSync` so symlinks to deleted targets and non-directory files return `false`.
 */
export function vaultPathExistsOnDisk(dirPath: string): boolean {
  try {
    return statSync(resolve(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Loads `<counselHome>/vaults.json` and annotates each vault with a live
 * `existsOnDisk` boolean. The check is computed at read time and never written
 * back into `vaults.json`.
 */
export function loadVaultRegistryWithStatus(env: NodeJS.ProcessEnv = process.env): VaultListResponse {
  const reg = loadVaultRegistry(env);
  return {
    version: reg.version,
    ...(reg.activeVaultId ? { activeVaultId: reg.activeVaultId } : {}),
    vaults: reg.vaults.map(v => ({
      ...v,
      existsOnDisk: vaultPathExistsOnDisk(v.path),
    })),
  };
}

/** Atomically writes `<counselHome>/vaults.json` at mode 0600 inside a 0700 directory. */
export function saveVaultRegistry(registry: VaultRegistry, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = VaultRegistry.parse(registry);
  writeFileAtomic(vaultsRegistryPath(env), `${JSON.stringify(parsed, null, 2)}\n`, VAULT_FILE_MODE);
}

/**
 * Detects a live Vault ID collision (e.g. a user copied a vault folder on disk so
 * two live directories share `.counsel/vault.json` with the same `id`).
 *
 * When detected, re-keys the newly opened copy to a fresh unique ID (preserving the
 * original vault's registry row and Keychain credentials untouched). If `.counsel/vault.json`
 * cannot be persisted, fails closed with `VaultIdCollisionError`.
 */
export function ensureUniqueVaultManifest(
  workspaceRoot: string,
  loaded: LoadedVaultManifest,
  env: NodeJS.ProcessEnv = process.env,
): LoadedVaultManifest {
  const canonical = canonicalDirPath(workspaceRoot);
  const reg = loadVaultRegistry(env);
  // Callers can load the manifest without `env`, so apply the floor of this registry again.
  loaded = applyRegistryFloor(loaded, findRegisteredVault(canonical, env));
  if (loaded.restoredFromRegistry && !existsSync(vaultManifestPath(canonical))) {
    try {
      loaded = { ...loaded, manifest: saveVaultManifest(canonical, loaded.manifest) };
    } catch {
      /* The folder is read-only. The restored policy still applies in memory. */
    }
  }
  const idLower = loaded.manifest.id.toLowerCase();
  const colliding = reg.vaults.find(
    v => v.id.toLowerCase() === idLower && canonicalDirPath(v.path) !== canonical && isLiveVaultAtPath(v.path, v.id),
  );
  if (!colliding) return loaded;

  const existingIds = new Set(reg.vaults.map(v => v.id.toLowerCase()));
  existingIds.add(idLower);

  if (loaded.corrupt) {
    // Do not overwrite a corrupt manifest on disk; isolate its in-memory ID by path hash so it can never read the other vault's Keychain namespace.
    const fallbackId = deriveLegacyVaultId(canonical);
    return {
      ...loaded,
      manifest: VaultManifest.parse({ ...loaded.manifest, id: fallbackId }),
    };
  }

  const freshId = generateUniqueVaultId(loaded.manifest.name, existingIds);
  if (loaded.existsOnDisk) {
    try {
      const saved = saveVaultManifest(canonical, { ...loaded.manifest, id: freshId });
      return { ...loaded, manifest: saved };
    } catch {
      throw new VaultIdCollisionError(loaded.manifest.id, colliding.path, canonical);
    }
  }
  return {
    ...loaded,
    manifest: VaultManifest.parse({ ...loaded.manifest, id: freshId }),
  };
}

/**
 * Upserts a vault entry into `<counselHome>/vaults.json` (0600).
 * Refuses with `VaultIdCollisionError` if `manifest.id` is already registered to a
 * different live vault folder on disk (preventing copied folders from clobbering
 * the original vault's registry row or sharing its Keychain namespace).
 *
 * The recorded policy of a path only becomes stricter here. A weaker policy needs
 * `confirmPrivacyDowngrade`, which a caller sets only after the user confirmed the change (H4).
 */
export function registerVault(
  workspaceRoot: string,
  manifest: VaultManifest,
  opts: { setActive?: boolean; env?: NodeJS.ProcessEnv; confirmPrivacyDowngrade?: boolean; corrupt?: boolean } = {},
): VaultRegistry {
  const env = opts.env ?? process.env;
  const canonical = canonicalDirPath(workspaceRoot);
  const reg = loadVaultRegistry(env);
  const idLower = manifest.id.toLowerCase();
  const liveCollision = reg.vaults.find(
    v => v.id.toLowerCase() === idLower && canonicalDirPath(v.path) !== canonical && isLiveVaultAtPath(v.path, v.id),
  );
  if (liveCollision) {
    throw new VaultIdCollisionError(manifest.id, liveCollision.path, canonical);
  }

  const now = new Date().toISOString();
  const existing = reg.vaults.find(v => v.id.toLowerCase() === idLower || canonicalDirPath(v.path) === canonical);

  const samePath = reg.vaults.find(v => canonicalVaultPath(v.path) === canonicalVaultPath(canonical));
  // A damaged manifest loads as Local Only. That is a temporary lock, not a policy that the user recorded.
  const policy: VaultPrivacyPolicy =
    !samePath || opts.confirmPrivacyDowngrade
      ? manifest
      : opts.corrupt
        ? samePath
        : stricterVaultPolicy(samePath, manifest);

  const entry: VaultRegistryEntry = VaultRegistryEntry.parse({
    id: manifest.id,
    name: manifest.name,
    kind: manifest.kind,
    ...(manifest.principal ? { principal: manifest.principal } : {}),
    path: canonical,
    defaultLocality: policy.defaultLocality,
    autonomyCeiling: policy.autonomyCeiling,
    credentialScope: policy.credentialScope,
    createdAt: manifest.createdAt ?? existing?.createdAt ?? now,
    lastOpenedAt: opts.setActive ? now : existing?.lastOpenedAt ?? now,
  });

  const nextVaults = reg.vaults.filter(
    v => v.id.toLowerCase() !== entry.id.toLowerCase() && canonicalDirPath(v.path) !== canonical,
  );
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
  /** The user confirmed a policy weaker than the one recorded for this path. */
  confirmPrivacyDowngrade?: boolean;
}

/**
 * Creates a sovereign vault folder, writes `.counsel/vault.json` (0600), ensures
 * standard subfolders exist, and registers the vault in `<counselHome>/vaults.json`.
 *
 * Refuses with `VaultAlreadyExistsError` if `.counsel/vault.json` already exists at
 * the target path so creating a vault can never silently overwrite an existing
 * vault's privacy floor, providers, or manifest.
 */
export function createVault(
  input: CreateVaultInput,
  env: NodeJS.ProcessEnv = process.env,
): { manifest: VaultManifest; path: string; registry: VaultRegistry } {
  const absPath = resolve(input.path);
  const preCanonical = existsSync(absPath) ? realpathSync(absPath) : absPath;
  if (existsSync(vaultManifestPath(preCanonical))) {
    const existing = loadVaultManifest(preCanonical);
    throw new VaultAlreadyExistsError(preCanonical, existing);
  }

  mkdirSync(absPath, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(absPath);
  if (existsSync(vaultManifestPath(canonical))) {
    const existing = loadVaultManifest(canonical);
    throw new VaultAlreadyExistsError(canonical, existing);
  }

  const reg = loadVaultRegistry(env);
  const requested: VaultPrivacyPolicy = {
    defaultLocality: input.defaultLocality ?? 'standard',
    autonomyCeiling: input.autonomyCeiling ?? 'L2',
    credentialScope: input.credentialScope ?? 'isolated',
  };
  // The folder can hold files of a stricter vault whose vault.json is missing.
  const recorded = findRegisteredVault(canonical, env);
  if (recorded && !input.confirmPrivacyDowngrade) {
    const downgrades = listPrivacyDowngrades(recorded, requested);
    if (downgrades.length > 0) throw new VaultPrivacyDowngradeError(downgrades);
  }
  const existingIds = new Set(reg.vaults.map(v => v.id.toLowerCase()));
  let id: string;
  if (input.id) {
    id = VaultId.parse(input.id);
    const colliding = reg.vaults.find(
      v => v.id.toLowerCase() === id.toLowerCase() && canonicalDirPath(v.path) !== canonical && isLiveVaultAtPath(v.path, v.id),
    );
    if (colliding) {
      throw new VaultIdCollisionError(id, colliding.path, canonical);
    }
    if (reg.vaults.some(v => v.id.toLowerCase() === id.toLowerCase() && canonicalDirPath(v.path) !== canonical)) {
      throw new Error(`Vault ID "${id}" is already registered at another path.`);
    }
  } else {
    id = generateUniqueVaultId(input.name, existingIds);
  }

  for (const sub of ['practice/library', 'practice/authorities', 'counterparties', 'matters', '.counsel/backups']) {
    mkdirSync(join(canonical, sub), { recursive: true, mode: 0o700 });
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
      ...requested,
      ...(input.defaultActor ? { defaultActor: input.defaultActor } : {}),
      ...(input.defaultProvider ? { defaultProvider: input.defaultProvider } : {}),
      providers: [],
      connectors: {},
      mcpServers: [],
      createdAt: now,
      updatedAt: now,
    }),
  );

  const registry = registerVault(canonical, manifest, {
    setActive: input.setActive ?? false,
    env,
    ...(input.confirmPrivacyDowngrade ? { confirmPrivacyDowngrade: true } : {}),
  });
  return { manifest, path: canonical, registry };
}

/**
 * Policy that `loadVaultManifest` falls back to when `.counsel/vault.json` is missing
 * and no registry row enforces a stricter H4 floor on this machine.
 */
const UNREGISTERED_FALLBACK_POLICY: VaultPrivacyPolicy = {
  defaultLocality: 'standard',
  credentialScope: 'shared_local_only',
  autonomyCeiling: 'L2',
};

export interface VaultRemovalPrivacyCheck {
  existsOnDisk: boolean;
  manifestExists: boolean;
  downgrades: string[];
  reason?: 'manifest_weaker' | 'manifest_missing' | 'folder_missing';
}

/**
 * Pure, read-only H4 privacy-floor check before removing a vault entry from `vaults.json`.
 *
 * - Existing folder with valid/corrupt `.counsel/vault.json`: compares the recorded registry floor
 *   against the policy that `loadVaultManifest` would enforce without a registry row.
 * - Existing folder with missing `.counsel/vault.json`: compares against `UNREGISTERED_FALLBACK_POLICY`.
 * - Missing folder (deleted or unmounted drive): cannot verify `.counsel/vault.json`, so compares
 *   against `UNREGISTERED_FALLBACK_POLICY` so strict (`local_only` / `enterprise_only` / `isolated` / `L1`)
 *   floors are never silently dropped while a drive is unmounted.
 */
export function inspectVaultRemovalPrivacy(entry: VaultRegistryEntry): VaultRemovalPrivacyCheck {
  const existsOnDisk = vaultPathExistsOnDisk(entry.path);
  if (!existsOnDisk) {
    const downgrades = listPrivacyDowngrades(entry, UNREGISTERED_FALLBACK_POLICY);
    return {
      existsOnDisk: false,
      manifestExists: false,
      downgrades,
      ...(downgrades.length > 0 ? { reason: 'folder_missing' as const } : {}),
    };
  }

  const canonical = canonicalDirPath(entry.path);
  const file = vaultManifestPath(canonical);
  if (!existsSync(file)) {
    const downgrades = listPrivacyDowngrades(entry, UNREGISTERED_FALLBACK_POLICY);
    return {
      existsOnDisk: true,
      manifestExists: false,
      downgrades,
      ...(downgrades.length > 0 ? { reason: 'manifest_missing' as const } : {}),
    };
  }

  let onDiskPolicy: VaultPrivacyPolicy;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    const parsed = VaultManifest.safeParse(raw);
    if (parsed.success) {
      onDiskPolicy = {
        defaultLocality: parsed.data.defaultLocality,
        credentialScope: parsed.data.credentialScope,
        autonomyCeiling: parsed.data.autonomyCeiling,
      };
    } else {
      // Matches `readVaultManifest`'s fail-closed partial recovery when a manifest is corrupt.
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      onDiskPolicy = {
        defaultLocality: MatterLocality.safeParse(obj['defaultLocality']).success
          ? (obj['defaultLocality'] as MatterLocality)
          : 'local_only',
        autonomyCeiling: AutonomyCeiling.safeParse(obj['autonomyCeiling']).success
          ? (obj['autonomyCeiling'] as AutonomyCeiling)
          : 'L1',
        credentialScope: CredentialScope.safeParse(obj['credentialScope']).success
          ? (obj['credentialScope'] as CredentialScope)
          : 'isolated',
      };
    }
  } catch {
    // Unparseable JSON fails closed to maximum strictness in `readVaultManifest`.
    onDiskPolicy = {
      defaultLocality: 'local_only',
      credentialScope: 'isolated',
      autonomyCeiling: 'L1',
    };
  }

  const downgrades = listPrivacyDowngrades(entry, onDiskPolicy);
  return {
    existsOnDisk: true,
    manifestExists: true,
    downgrades,
    ...(downgrades.length > 0 ? { reason: 'manifest_weaker' as const } : {}),
  };
}

/**
 * Throws `VaultPrivacyDowngradeError` when removing `entry` from `vaults.json` would
 * drop (or leave unverified on an unmounted/missing folder) a stricter H4 privacy floor
 * without explicit user confirmation.
 */
export function assertVaultRemovalPrivacy(
  entry: VaultRegistryEntry,
  opts: { confirmPrivacyDowngrade?: boolean } = {},
): VaultRemovalPrivacyCheck {
  const check = inspectVaultRemovalPrivacy(entry);
  if (check.downgrades.length > 0 && !opts.confirmPrivacyDowngrade) {
    const detail = check.downgrades.join('; ');
    let message: string;
    if (check.reason === 'manifest_weaker') {
      message = `Forgetting "${entry.name}" drops the privacy policy recorded on this machine because .counsel/vault.json on disk is weaker (${detail}). Confirm the privacy downgrade to continue.`;
    } else if (check.reason === 'manifest_missing') {
      message = `Forgetting "${entry.name}" drops the privacy policy recorded on this machine because .counsel/vault.json is missing (${detail}). Confirm the privacy downgrade to continue.`;
    } else {
      message = `The folder for "${entry.name}" is missing (or on an unmounted drive), so Counsel OS cannot verify .counsel/vault.json. Removing it drops the recorded privacy floor (${detail}) if the folder returns later. Confirm to remove it anyway.`;
    }
    throw new VaultPrivacyDowngradeError(check.downgrades, message);
  }
  return check;
}

export type VaultRefResolution =
  | { status: 'found'; entry: VaultListEntry }
  | { status: 'not_found' }
  | { status: 'ambiguous'; matches: VaultListEntry[] };

/**
 * Resolves a `<id|name>` reference with ambiguity detection.
 * Matches exact id (case-insensitive) first; if no id matches, checks all
 * case-insensitive name matches and returns `ambiguous` when multiple vaults share a name.
 */
export function resolveVaultRefStrict(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): VaultRefResolution {
  const needle = ref.trim().toLowerCase();
  if (!needle) return { status: 'not_found' };
  const reg = loadVaultRegistryWithStatus(env);
  const byId = reg.vaults.find(v => v.id.toLowerCase() === needle);
  if (byId) return { status: 'found', entry: byId };
  const byName = reg.vaults.filter(v => v.name.toLowerCase() === needle);
  if (byName.length === 1) return { status: 'found', entry: byName[0]! };
  if (byName.length > 1) return { status: 'ambiguous', matches: byName };
  return { status: 'not_found' };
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

export interface RemoveVaultOptions {
  env?: NodeJS.ProcessEnv;
  /** Set only after the user confirmed dropping the recorded H4 privacy floor. */
  confirmPrivacyDowngrade?: boolean;
}

/**
 * Removes a vault entry from `<counselHome>/vaults.json` ONLY.
 * Never deletes or modifies any files in the vault folder on disk.
 *
 * H4 invariant: refuses with `VaultPrivacyDowngradeError` when removing the registry row
 * would drop a stricter recorded privacy floor (because `.counsel/vault.json` is weaker,
 * missing, or on an unmounted/missing folder) unless `confirmPrivacyDowngrade` is true.
 */
export function removeVaultFromRegistry(
  vaultId: string,
  opts: RemoveVaultOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  const needle = vaultId.trim().toLowerCase();
  if (!needle) return false;
  const reg = loadVaultRegistry(env);
  const target = reg.vaults.find(v => v.id.toLowerCase() === needle);
  if (!target) return false;

  assertVaultRemovalPrivacy(target, { confirmPrivacyDowngrade: opts.confirmPrivacyDowngrade });

  const nextVaults = reg.vaults.filter(v => v.id.toLowerCase() !== needle);
  saveVaultRegistry(
    {
      version: 1,
      ...(reg.activeVaultId && reg.activeVaultId.toLowerCase() !== needle ? { activeVaultId: reg.activeVaultId } : {}),
      vaults: nextVaults,
    },
    env,
  );
  return true;
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

/** Runs `fn` while this process holds the exclusive lock file of the vault manifest. */
function withVaultManifestLock<T>(workspaceRoot: string, fn: () => T): T {
  const lock = `${vaultManifestPath(workspaceRoot)}.lock`;
  const owner = `${process.pid}-${randomBytes(8).toString('hex')}`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeSync(fd, owner);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    try {
      // A holder keeps the lock for one short read and write. An old lock is from a process that stopped.
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lock);
        continue;
      }
    } catch {
      continue; // The holder released the lock between the two calls.
    }
    if (Date.now() > deadline) {
      throw new Error('The vault settings file is locked by a different process. Try again.');
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lock, 'utf8') === owner) unlinkSync(lock);
    } catch {
      /* The lock is already gone. */
    }
  }
}

/**
 * Changes `.counsel/vault.json` under a lock. Reads the file again first, so a change from Word, an
 * editor, a sync client, or a second Counsel OS process is kept and not replaced by a cached copy (M6).
 *
 * `cached` is the manifest in memory. `mutate` gets the fresh manifest and must change only the fields that
 * the operation owns. The result keeps the strictest policy of the cached copy, the file, and the registry,
 * unless the user confirmed a downgrade.
 */
export function updateVaultManifest(
  workspaceRoot: string,
  cached: VaultManifest,
  mutate: (fresh: VaultManifest) => VaultManifest,
  opts: { confirmPrivacyDowngrade?: boolean; env?: NodeJS.ProcessEnv } = {},
): VaultManifest {
  const canonical = canonicalDirPath(workspaceRoot);
  return withVaultManifestLock(canonical, () => {
    let base = cached;
    if (existsSync(vaultManifestPath(canonical))) {
      const disk = loadVaultManifest(canonical, { env: opts.env });
      // A damaged file has a backup copy. Repair it from memory.
      if (!disk.corrupt) {
        if (disk.manifest.id.toLowerCase() !== cached.id.toLowerCase()) {
          throw new Error('The vault settings file now belongs to a different vault. Open the vault again.');
        }
        base = { ...disk.manifest, ...stricterVaultPolicy(disk.manifest, cached) };
      }
    }
    const next = mutate(base);
    const downgrades = listPrivacyDowngrades(base, next);
    if (downgrades.length > 0 && !opts.confirmPrivacyDowngrade) throw new VaultPrivacyDowngradeError(downgrades);
    return saveVaultManifest(canonical, next);
  });
}
