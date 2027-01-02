import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { z } from 'zod';
import {
  AutonomyCeiling,
  CredentialScope,
  EvalCase,
  evalTargetKey,
  EvalRunTarget,
  type EvalSuite,
  InteractionMode,
  MatterLocality,
  PlaybookEditableCandidate,
  PlaybookImportConfig,
  PlaybookLocalityResolution,
  PrivacyViolationError,
  ReasoningEffort,
  RpcRequest,
  TABULAR_REVIEW_PRESETS,
  TabularColumnFormat,
  TabularExportFormat,
  TabularId,
  TabularReviewStatus,
  TabularRunMode,
  TaskId,
  VaultActorIdentity,
  VaultId,
  VaultKind,
  WordFallbackStance,
  WordScope,
  type RpcResponse,
  type VaultManifest,
  type WordSessionInfo,
} from '@counsel-os/contracts';
import {
  buildOAuthAuthorizeUrl,
  ConnectorRegistry,
  downloadDriveFile,
  downloadOneDriveFile,
  exchangeAuthorizationCode,
  ExternalMcpManager,
  googleDriveOAuthConfig,
  isTokenExpiringSoon,
  listDriveFiles,
  listOneDriveFiles,
  microsoft365OAuthConfig,
  OAuthRefreshError,
  OAuthStateStore,
  refreshOAuthToken,
  type OAuthTokens,
} from '@counsel-os/connectors';
import {
  analyzeDealSet,
  analyzeRedlineRestraint,
  applyRedlines,
  autoRegisterPdfResources,
  briefFileName,
  buildExecutionPackage,
  checkDocx,
  checkText,
  ClientDecisionBrief,
  compareDocuments,
  compareOutputName,
  createSampleMutualNdaDocx,
  detectFormat,
  diffRounds,
  extractDocument,
  extractImage,
  exportTabularReviewToCsv,
  exportTabularReviewToXlsx,
  isImageName,
  openDocx,
  redlineOutputName,
  renderClientBriefPdf,
  scanDocxBrackets,
  scanTextBrackets,
  tabularExportFileName,
} from '@counsel-os/documents';
import {
  addCustomEvalCase,
  deleteEvalCase,
  judgmentOriginId,
  loadEvalSettings,
  resolveLiveCaseLocality,
  saveEvalSettings,
  setEvalCaseEnabled,
  syncUsageEvals,
  type EvalTarget,
  addUploadedDocxToSession,
  addWorkspaceDocxToSession,
  analyzeMatterRounds,
  analyzeSentDocDelta,
  cleanupExpiredPlaybookImports,
  cleanupPlaybookImportForApproval,
  CounselEngine,
  createPlaybookImportSession,
  createPlaybookImportSlip,
  detectWordEdits,
  discardPlaybookImportSession,
  dismissWordEditBanner,
  generateEvalSuite,
  getPlaybookImportSession,
  loadEvalSuite,
  loadLastEvalRun,
  loadSampleRedlinesIntoSession,
  preflightTabularRun,
  recordGeneratedRedlineSnapshot,
  removeFileFromPlaybookSession,
  resolveMatterPolicyLive,
  runEvalSuite,
  runPlaybookExtraction,
  runTabularReviewExtraction,
  runWordAnonymizePlan,
  runWordCheckDocument,
  runWordDraftFallback,
  runWordExplain,
  runWordFillTemplatePlan,
  runWordReview,
  sentDocApprovalSourceContext,
  sessionReferencesMatter,
} from '@counsel-os/engine';
import {
  ActStatus,
  ActorKind,
  ClockConsequenceSeverity,
  ClockStatus,
  DisengagementAutonomyLevel,
  DisengagementCategory,
  EpistemicStatus,
  JudgmentOutcome,
  KernelStore,
  NormHierarchy,
  NormVerificationStatus,
  PositionRelation,
  PositionSeverity,
  PositionStatus,
  actorRefFromVaultManifest,
  adaptMatterLedgerToPrimitives,
  adaptMatterProvenanceToActs,
  adaptPortfolioLedgerToPrimitives,
  classifyApprovalTaskClass,
  computeTabularCellSha256,
  inferApprovalOutcome,
  summarizeTabularTable,
  sweepDocketAsClocks,
} from '@counsel-os/kernel';
import {
  attestLoopbackBaseUrl,
  counselHome,
  createVault,
  createVaultSecretStore,
  approveMcpServer,
  ensureUniqueVaultManifest,
  findMcpApproval,
  ExternalMcpServerEntry,
  isLoopbackBaseUrlAttested,
  keyIdFor,
  loadCounselConfig,
  loadLoopbackAttestations,
  isVaultRegistered,
  loadVaultManifest,
  loadVaultRegistry,
  openSecretStore,
  readKey,
  registerVault,
  revokeLoopbackBaseUrl,
  revokeMcpServer,
  stricterVaultPolicy,
  updateVaultManifest,
  VaultPrivacyDowngradeError,
  sanitizeVaultManifest,
  saveCounselConfig,
  stripIsolatedVaultEnv,
  VaultAlreadyExistsError,
  writeFileAtomic,
  type LoadedVaultManifest,
  type SecretStore,
} from '@counsel-os/platform';
import {
  createDefaultProcessRegistries,
  ProcessRunner,
  ProcessRunStatus,
  ProcessStage,
  type LawPack,
  type PartnerConnectorPlugin,
  type SemanticExtractor,
} from '@counsel-os/processes';
import {
  createDirectDriver,
  createLoopbackNoProxyFetch,
  DirectDriver,
  discoverVendorModels,
  findVendor,
  inspectOllamaModelLocality,
  isCustomLoopbackGateway,
  isLocalServerReachable,
  LOCAL_LOOPBACK_ATTESTATION_KEY,
  normalizeOllamaBaseURL,
  parseProviderId,
  probeProviders,
  refreshOllamaDriversLocality,
  verifyDriverLocality,
  VENDOR_CATALOG,
  type ProviderDriver,
} from '@counsel-os/providers';
import {
  ContractDocumentType,
  ContractStatus,
  ObligationCategory,
  ObligationOwner,
  ObligationStatus,
  StateDb,
  WorkspaceConflictError,
  WorkspaceStore,
  createMatterTable,
  deleteMatterTable,
  exportVaultZip,
  ledgerPathForMatter,
  listMatterTables,
  queryPortfolio,
  readMatterLedger,
  readMatterTable,
  recordExecutedContract,
  recordProvenanceReceipt,
  saveMatterTable,
  stricterLocality,
  updateContractStatus,
  updateMatterTable,
  updateObligationStatus,
  verifyMatterProvenance,
  withTabularTableLock,
} from '@counsel-os/storage';
import {
  normalizeStrictLoopbackOrigin,
  WORD_SESSION_ALLOWED_RPC_METHODS,
  WordSessionStore,
} from './word-sessions';

export const DAEMON_VERSION = '2.0.0';
export { exportVaultZip, StateDb, WorkspaceStore };
export {
  normalizeStrictLoopbackOrigin,
  WORD_SESSION_ALLOWED_RPC_METHODS,
  WordSessionStore,
};
const MAX_UPLOAD_BYTES = 25_000_000;

export interface DaemonOptions {
  workspaceRoot: string;
  port?: number;
  token?: string;
  drivers?: ProviderDriver[];
  defaultProviderId?: string;
  secrets?: SecretStore;
  connectors?: ConnectorRegistry;
  lawPacks?: readonly LawPack[];
  partnerConnectors?: readonly PartnerConnectorPlugin[];
  semanticExtractor?: SemanticExtractor;
  webDistDir?: string;
  wordAddinDistDir?: string;
  tls?: { cert: string; key: string };
  writeStateFile?: boolean;
  registerInRegistry?: boolean;
  allowNullOrigin?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RunningDaemon {
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  engine: CounselEngine;
  kernel: KernelStore;
  processRunner: ProcessRunner;
  connectors: ConnectorRegistry;
  mcpManager: ExternalMcpManager;
  vault: VaultManifest;
  vaultSecrets: SecretStore;
  stop(): Promise<void>;
}

interface WsData {
  authenticated: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
}

const CATALOG_KEY_ENVS: readonly string[] = VENDOR_CATALOG.map(v => v.keyEnv).filter((k): k is string => Boolean(k));
const PROVIDER_EXTRA_SECRET_FIELDS = [
  'apiKey',
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
  'credentialsJson',
  'credentials',
] as const;

interface ResolvedProviderSource {
  id: string;
  vendor: string;
  baseURL?: string;
  extra?: Record<string, string>;
  apiKey?: string;
  extraSecrets: Record<string, string>;
  sourceKeyId: string;
}

function effectivePersistedProviders(
  vaultState: LoadedVaultManifest,
  env: NodeJS.ProcessEnv,
): Array<{ id: string; baseURL?: string; extra?: Record<string, string> }> {
  const globalCfg = loadCounselConfig(env);
  if (!vaultState.existsOnDisk) return globalCfg.providers;
  if (vaultState.manifest.credentialScope === 'isolated') {
    return vaultState.manifest.providers ?? [];
  }
  const merged = new Map(globalCfg.providers.map(p => [p.id, p]));
  for (const vp of vaultState.manifest.providers ?? []) {
    merged.set(vp.id, vp);
  }
  return [...merged.values()];
}

function resolveConfiguredProviderSource(
  fromProviderId: string,
  expectedVendor: string,
  opts: {
    secrets: SecretStore;
    env: NodeJS.ProcessEnv;
    vaultState: LoadedVaultManifest;
    engine: CounselEngine;
  },
): ResolvedProviderSource {
  const { prefix } = parseProviderId(fromProviderId);
  if (prefix !== expectedVendor) {
    throw new Error(
      `Cannot derive configuration for vendor "${expectedVendor}" from "${fromProviderId}" (vendor mismatch).`,
    );
  }
  const persisted = effectivePersistedProviders(opts.vaultState, opts.env).find(p => p.id === fromProviderId);
  const liveDriver = opts.engine.router.get(fromProviderId);
  if (!persisted && !liveDriver) {
    throw new Error(`Unknown source provider: ${fromProviderId}`);
  }
  const liveBaseURL =
    liveDriver && 'baseURL' in liveDriver && typeof (liveDriver as { baseURL?: unknown }).baseURL === 'string'
      ? (liveDriver as { baseURL: string }).baseURL
      : undefined;
  const baseURL = persisted?.baseURL ?? liveBaseURL;
  const extra = persisted?.extra ? { ...persisted.extra } : undefined;
  const sourceKeyId = keyIdFor(fromProviderId, { baseURL });
  const apiKey = readKey(opts.secrets, fromProviderId, { baseURL }) ?? undefined;
  const extraSecrets: Record<string, string> = {};
  for (const field of PROVIDER_EXTRA_SECRET_FIELDS) {
    const val = opts.secrets.get(`${sourceKeyId}:${field}`);
    if (val) extraSecrets[field] = val;
  }
  return {
    id: fromProviderId,
    vendor: prefix,
    ...(baseURL ? { baseURL } : {}),
    ...(extra ? { extra } : {}),
    ...(apiKey ? { apiKey } : {}),
    extraSecrets,
    sourceKeyId,
  };
}

/**
 * Finds the driver for one benchmark target. `modelId` can name a model that is not connected yet: the
 * target then uses the endpoint and credentials of the connection `providerId`. Nothing is saved.
 */
export function resolveEvalTarget(
  target: EvalRunTarget,
  ctx: { secrets: SecretStore; env: NodeJS.ProcessEnv; vaultState: LoadedVaultManifest; engine: CounselEngine },
): EvalTarget {
  const source = ctx.engine.router.get(target.providerId);
  if (!source) throw new Error(`Unknown provider: ${target.providerId}`);
  const { modelId } = target;
  if (!modelId || target.providerId.endsWith(`/${modelId}`)) return { driver: source };

  const { prefix } = parseProviderId(target.providerId);
  const id = `${prefix}/${modelId}`;
  const derived = resolveConfiguredProviderSource(target.providerId, prefix, ctx);
  const connected = ctx.engine.router.get(id);
  if (connected && connected.baseURL === source.baseURL) return { driver: connected };
  const driver = createDirectDriver(id, {
    apiKey: derived.apiKey,
    baseURL: derived.baseURL,
    extra: stripLegacyAttestationKey(derived.extra),
    ...(Object.keys(derived.extraSecrets).length > 0 ? { secrets: derived.extraSecrets } : {}),
    env: envForVault(ctx.env, ctx.vaultState),
    isolated: ctx.vaultState.manifest.credentialScope === 'isolated',
    checkLoopbackAttestation: makeLoopbackAttestationChecker(prefix, ctx.env),
  });
  return { driver, providerId: target.providerId, modelId };
}

/** Shows each case with its live locality, so the UI lock is correct after a policy change. */
function presentEvalSuite(engine: CounselEngine, suite: EvalSuite, kernel?: KernelStore | null): EvalSuite {
  const wsLocality = engine.getWorkspaceLocality();
  return {
    ...suite,
    cases: suite.cases.map(c => ({
      ...c,
      locality: resolveLiveCaseLocality(c, engine.workspace, engine.db, wsLocality, kernel),
    })),
  };
}

/**
 * Strips shared shell API-key env vars when a vault runs with `credentialScope === 'isolated'`
 * so an isolated company/client vault never silently inherits personal shell credentials.
 */
export function envForVault(env: NodeJS.ProcessEnv, vault?: LoadedVaultManifest): NodeJS.ProcessEnv {
  if (!vault || vault.manifest.credentialScope !== 'isolated') return env;
  return stripIsolatedVaultEnv(env, CATALOG_KEY_ENVS);
}

/**
 * Loads persisted providers, connectors, and MCP servers for a workspace.
 * - When `.counsel/vault.json` exists on disk: connectors & MCP servers are loaded
 *   EXCLUSIVELY from the vault manifest (zero cross-vault leakage). Providers are
 *   strictly vault-only when `credentialScope === 'isolated'`, or merged with
 *   shared local/personal config when `credentialScope === 'shared_local_only'`.
 * - Legacy single-folder workspaces without `.counsel/vault.json` fall back to
 *   `<counselHome>/config.json` while keeping OAuth & MCP credentials vault-scoped.
 */
function canonicalAttestationUrlForVendor(vendorPrefix: string, baseURL?: string): string | undefined {
  if (vendorPrefix === 'ollama') {
    return normalizeOllamaBaseURL(baseURL);
  }
  const trimmed = baseURL?.trim();
  if (trimmed) return trimmed;
  return findVendor(vendorPrefix)?.defaultBaseURL;
}

function makeLoopbackAttestationChecker(
  vendorPrefix: string,
  env: NodeJS.ProcessEnv,
): (baseURL: string) => boolean {
  return (url: string) => isLoopbackBaseUrlAttested(canonicalAttestationUrlForVendor(vendorPrefix, url), env);
}

function stripLegacyAttestationKey(extra?: Record<string, string>): Record<string, string> | undefined {
  if (!extra) return undefined;
  const copy = { ...extra };
  delete copy[LOCAL_LOOPBACK_ATTESTATION_KEY];
  return Object.keys(copy).length > 0 ? copy : undefined;
}

export function loadPersistedRuntimeConfig(
  secrets: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
  vault?: LoadedVaultManifest,
  /** Vault folder that owns the MCP approvals. Without it no external MCP server can start. */
  workspaceRoot?: string,
): {
  drivers: ProviderDriver[];
  defaultProviderId?: string;
  reasoningEffort: ReasoningEffort;
  connectors: ConnectorRegistry;
  mcpManager: ExternalMcpManager;
} {
  const effectiveEnv = envForVault(env, vault);
  const globalCfg = loadCounselConfig(env);

  let providerEntries = globalCfg.providers;
  let defaultProviderCandidate = globalCfg.defaultProvider;
  let reasoningEffort: ReasoningEffort = globalCfg.reasoningEffort ?? 'default';
  let connectorToggles = globalCfg.connectors;
  let mcpServers = globalCfg.mcpServers;

  if (vault?.existsOnDisk) {
    connectorToggles = vault.manifest.connectors;
    mcpServers = vault.manifest.mcpServers;
    if (vault.manifest.credentialScope === 'isolated') {
      providerEntries = vault.manifest.providers ?? [];
      defaultProviderCandidate = vault.manifest.defaultProvider;
      reasoningEffort = vault.manifest.reasoningEffort ?? 'default';
    } else {
      const merged = new Map(globalCfg.providers.map(p => [p.id, p]));
      for (const vp of vault.manifest.providers ?? []) {
        merged.set(vp.id, vp);
      }
      providerEntries = [...merged.values()];
      defaultProviderCandidate = vault.manifest.defaultProvider ?? globalCfg.defaultProvider;
      reasoningEffort = vault.manifest.reasoningEffort ?? globalCfg.reasoningEffort ?? 'default';
    }
  }

  const drivers: ProviderDriver[] = [];
  const isolated = vault?.manifest.credentialScope === 'isolated';
  for (const entry of providerEntries) {
    try {
      const { prefix } = parseProviderId(entry.id);
      const apiKey = readKey(secrets, entry.id, { baseURL: entry.baseURL }) ?? undefined;
      const baseKeyId = keyIdFor(entry.id, { baseURL: entry.baseURL });
      const extraSecrets: Record<string, string> = {};
      for (const field of PROVIDER_EXTRA_SECRET_FIELDS) {
        const val = secrets.get(`${baseKeyId}:${field}`);
        if (val) extraSecrets[field] = val;
      }
      const sanitizedExtra = stripLegacyAttestationKey(entry.extra);
      drivers.push(
        createDirectDriver(entry.id, {
          apiKey,
          baseURL: entry.baseURL,
          extra: sanitizedExtra,
          ...(Object.keys(extraSecrets).length > 0 ? { secrets: extraSecrets } : {}),
          env: effectiveEnv,
          isolated,
          checkLoopbackAttestation: makeLoopbackAttestationChecker(prefix, env),
        }),
      );
    } catch {
      /* skip broken entry rather than bricking startup */
    }
  }
  const connectors = new ConnectorRegistry({
    env: effectiveEnv,
    initialEnabled: connectorToggles,
    courtListenerToken: secrets.get('courtlistener') ?? undefined,
    googleDriveConnected: Boolean(secrets.get('oauth:google_drive')),
    microsoft365Connected: Boolean(secrets.get('oauth:microsoft_365')),
    webSearch: {
      braveApiKey: secrets.get('brave') ?? undefined,
      tavilyApiKey: secrets.get('tavily') ?? undefined,
      exaApiKey: secrets.get('exa') ?? undefined,
    },
  });
  const mcpManager = new ExternalMcpManager(mcpServers, secrets, {
    baseEnv: effectiveEnv,
    isolated: vault?.manifest.credentialScope === 'isolated',
    ...(workspaceRoot
      ? { approvals: (serverId, configHash) => findMcpApproval(workspaceRoot, serverId, configHash, env) }
      : {}),
  });
  return {
    drivers,
    ...(defaultProviderCandidate && drivers.some(d => d.id === defaultProviderCandidate)
      ? { defaultProviderId: defaultProviderCandidate }
      : {}),
    reasoningEffort,
    connectors,
    mcpManager,
  };
}

/**
 * Loads `.counsel/vault.json`, detects & re-keys any live Vault ID collision
 * (e.g. a copied vault folder), wraps the Keychain store in a vault-scoped store,
 * and resolves persisted providers/connectors/MCP servers for CLI or daemon use.
 */
export function loadWorkspaceRuntime(
  workspaceRoot: string,
  baseSecrets?: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): {
  vaultState: LoadedVaultManifest;
  vaultSecrets: SecretStore;
  effectiveEnv: NodeJS.ProcessEnv;
  persisted: ReturnType<typeof loadPersistedRuntimeConfig>;
} {
  const vaultState = ensureUniqueVaultManifest(workspaceRoot, loadVaultManifest(workspaceRoot, { env }), env);
  const rawSecrets = baseSecrets ?? openSecretStore({ env });
  const vaultSecrets = createVaultSecretStore(rawSecrets, {
    vaultId: vaultState.manifest.id,
    credentialScope: () => vaultState.manifest.credentialScope,
  });
  const effectiveEnv = envForVault(env, vaultState);
  const persisted = loadPersistedRuntimeConfig(vaultSecrets, env, vaultState, workspaceRoot);
  return { vaultState, vaultSecrets, effectiveEnv, persisted };
}

/**
 * The vault manifest with the policy that is in force now. An edit of `vault.json` outside this process can
 * only make the policy stricter; a weaker value needs a confirmed `vault.update`.
 */
export function liveVaultManifest(
  workspaceRoot: string,
  vaultState: LoadedVaultManifest,
  env: NodeJS.ProcessEnv = process.env,
): VaultManifest {
  const disk = loadVaultManifest(workspaceRoot, { env });
  // A folder without its own vault.json has no policy on disk.
  if (!disk.existsOnDisk) return vaultState.manifest;
  return { ...vaultState.manifest, ...stricterVaultPolicy(vaultState.manifest, disk.manifest) };
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isLoopbackHostHeader(host: string | null): boolean {
  if (!host) return true;
  const h = host.toLowerCase();
  return (
    h === '127.0.0.1' ||
    h.startsWith('127.0.0.1:') ||
    h === 'localhost' ||
    h.startsWith('localhost:') ||
    h === '[::1]' ||
    h.startsWith('[::1]:')
  );
}

function isAllowedOrigin(origin: string | null, allowNullOrigin: boolean): boolean {
  if (!origin) return true;
  if (origin === 'null') return allowNullOrigin;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function corsHeaders(origin: string | null, allowNullOrigin: boolean): Record<string, string> {
  if (!origin || !isAllowedOrigin(origin, allowNullOrigin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    Vary: 'Origin',
  };
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': case '.mjs': return 'application/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.xml': return 'application/xml; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

/** Preserves Unicode letters/digits and file extension while preventing path separators, 8.3 tilde names, control chars, and overly long filenames (M5, M8). */
function sanitizeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? 'document.bin';
  const cleaned = base
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/~/g, '-')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!cleaned) return 'document.bin';
  if (cleaned.length <= 140) return cleaned;
  const ext = extname(cleaned).slice(0, 20);
  const stemBudget = Math.max(1, 140 - ext.length);
  const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, stemBudget).replace(/[. ]+$/g, '') || 'document';
  return `${stem}${ext}`;
}

function contentDispositionHeader(name: string): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function daemonStatePath(workspaceRoot: string, env: NodeJS.ProcessEnv): string {
  const slug = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 12);
  return join(counselHome(env), `daemon-${slug}.json`);
}

async function getValidCloudAccessToken(
  id: 'google_drive' | 'microsoft_365',
  secrets: SecretStore,
  connectors: ConnectorRegistry,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const raw = secrets.get(`oauth:${id}`);
  if (!raw) {
    connectors.setCloudConnected(id, false);
    throw new Error(`${id} is not connected. Sign in from Connectors first.`);
  }
  let tokens: OAuthTokens;
  try {
    tokens = JSON.parse(raw) as OAuthTokens;
  } catch {
    secrets.delete(`oauth:${id}`);
    connectors.setCloudConnected(id, false);
    throw new Error(`Stored token for ${id} is invalid; please sign in again.`);
  }
  if (!isTokenExpiringSoon(tokens)) {
    return tokens.accessToken;
  }
  if (!tokens.refreshToken) {
    secrets.delete(`oauth:${id}`);
    connectors.setCloudConnected(id, false);
    throw new Error(`${id} session expired and no refresh token is available; please sign in again.`);
  }
  const envKey = id === 'google_drive' ? 'GOOGLE_OAUTH_CLIENT_ID' : 'MICROSOFT_OAUTH_CLIENT_ID';
  const secretEnvKey =
    id === 'google_drive' ? 'GOOGLE_OAUTH_CLIENT_SECRET' : 'MICROSOFT_OAUTH_CLIENT_SECRET';
  const clientId = secrets.get(`oauth_client:${id}`) ?? env[envKey] ?? '';
  const clientSecret = secrets.get(`oauth_secret:${id}`) ?? env[secretEnvKey] ?? undefined;
  const cfg =
    id === 'google_drive'
      ? googleDriveOAuthConfig(clientId)
      : microsoft365OAuthConfig(clientId, tokens.tenant ?? 'common');
  try {
    const refreshed = await refreshOAuthToken(cfg, {
      refreshToken: tokens.refreshToken,
      clientSecret,
      tenant: tokens.tenant,
    });
    secrets.set(`oauth:${id}`, JSON.stringify(refreshed));
    return refreshed.accessToken;
  } catch (err) {
    // Only revoke stored credentials on explicit `invalid_grant`; keep refresh token on transient 5xx/offline failures (Blocker 4).
    if (err instanceof OAuthRefreshError && err.invalidGrant) {
      secrets.delete(`oauth:${id}`);
      connectors.setCloudConnected(id, false);
      throw new Error(`${id} session was revoked (invalid_grant); please sign in again.`);
    }
    throw new Error(
      `${id} token refresh failed (${err instanceof Error ? err.message : String(err)}). Verify OAuth settings or network connectivity and retry.`,
    );
  }
}

interface ActiveTabularRunEntry {
  runId: string;
  matterId: string;
  tableId: string;
  ac: AbortController;
  completed: number;
  total: number;
}

export async function dispatchRpc(
  req: z.infer<typeof RpcRequest>,
  ctx: {
    engine: CounselEngine;
    kernel?: KernelStore;
    processRunner?: ProcessRunner;
    semanticExtractor?: SemanticExtractor;
    connectors: ConnectorRegistry;
    mcpManager: ExternalMcpManager;
    oauthStates: OAuthStateStore;
    activeBatches: Map<string, AbortController>;
    activeEvalRuns: Map<string, AbortController>;
    activePlaybookImports?: Map<string, AbortController>;
    activeTabularRuns?: Map<string, ActiveTabularRunEntry>;
    broadcast: (notif: { event: string; payload: unknown }) => void;
    getBaseUrl: () => string;
    secrets: SecretStore;
    env: NodeJS.ProcessEnv;
    vaultState: LoadedVaultManifest;
    registerInRegistry?: boolean;
    wordSessions?: WordSessionStore;
    wordSession?: WordSessionInfo;
  },
): Promise<RpcResponse> {
  const {
    engine,
    connectors,
    mcpManager,
    oauthStates,
    activeBatches,
    activeEvalRuns,
    broadcast,
    getBaseUrl,
    secrets,
    env,
    vaultState,
    registerInRegistry,
    wordSessions,
    wordSession,
  } = ctx;
  const ephemeralKernel = ctx.kernel ? null : KernelStore.forWorkspace(engine.workspace.root);
  const kernel = ctx.kernel ?? ephemeralKernel!;
  const processRunner =
    ctx.processRunner ??
    (() => {
      const registries = createDefaultProcessRegistries();
      return new ProcessRunner({
        workspace: engine.workspace,
        kernel,
        lawPacks: registries.lawPacks,
        partnerConnectors: registries.partnerConnectors,
        vaultManifest: () => liveVaultManifest(engine.workspace.root, vaultState, env),
        vaultSecrets: secrets,
        db: engine.db,
        providerRouter: engine.router,
        ...(ctx.semanticExtractor ? { semanticExtractor: ctx.semanticExtractor } : {}),
        onEvent: (event, run) => {
          broadcast({ event: 'process.event', payload: { event, run } });
        },
      });
    })();
  const activePlaybookImports = ctx.activePlaybookImports ?? new Map<string, AbortController>();
  const activeTabularRuns = ctx.activeTabularRuns ?? new Map<string, ActiveTabularRunEntry>();
  const findActiveTabularRun = (matterId: string, tableId: string): ActiveTabularRunEntry | null => {
    for (const entry of activeTabularRuns.values()) {
      if (entry.matterId === matterId && entry.tableId === tableId) return entry;
    }
    return null;
  };
  const effectiveEnv = envForVault(env, vaultState);
  const ok = (result: unknown): RpcResponse => ({ id: req.id, ok: true, result });
  const fail = (code: string, message: string): RpcResponse => ({ id: req.id, ok: false, code, message });

  /** Applies a changed vault policy to everything that runs in this process. */
  const applyVaultPolicyChange = async (
    prevLocality: MatterLocality,
    prevScope: CredentialScope,
    saved: VaultManifest,
    opts: { forceRebuild?: boolean } = {},
  ): Promise<void> => {
    engine.setWorkspaceLocality(saved.defaultLocality);

    // Playbook imports, tabular reviews, and law packs call drivers directly, outside engine.activeRuns. Stop them here.
    if (stricterLocality(saved.defaultLocality, prevLocality) !== prevLocality) {
      const reason = `vault privacy tightened to ${saved.defaultLocality}`;
      for (const ac of activePlaybookImports.values()) ac.abort(new Error(reason));
      activePlaybookImports.clear();
      for (const entry of activeTabularRuns.values()) entry.ac.abort(new Error(reason));
      processRunner.abortRuns({ reason });
    }

    // On any credentialScope transition (e.g. shared_local_only -> isolated),
    // immediately abort in-flight runs/batches/evals/playbook imports and rebuild
    // live drivers, connectors, and external MCP connections under the new scope
    // so shared credentials cannot survive in memory until restart (B6).
    if (prevScope === saved.credentialScope && !opts.forceRebuild) return;
    const reason = `vault credential scope changed to ${saved.credentialScope}`;
    engine.abortAllRuns(reason);
    processRunner.abortRuns({ reason });
    for (const active of [activeBatches, activeEvalRuns, activePlaybookImports]) {
      for (const ac of active.values()) ac.abort(new Error(reason));
      active.clear();
    }
    for (const entry of activeTabularRuns.values()) entry.ac.abort(new Error(reason));

    const nextEffectiveEnv = envForVault(env, vaultState);
    const rebuilt = loadPersistedRuntimeConfig(secrets, env, vaultState, engine.workspace.root);
    engine.router.replaceAll(rebuilt.drivers, rebuilt.defaultProviderId ?? null);
    await refreshOllamaDriversLocality(engine.router);
    engine.setReasoningEffort(rebuilt.reasoningEffort);
    connectors.reconfigure({
      env: nextEffectiveEnv,
      initialEnabled: saved.connectors,
      courtListenerToken: secrets.get('courtlistener') ?? undefined,
      googleDriveConnected: Boolean(secrets.get('oauth:google_drive')),
      microsoft365Connected: Boolean(secrets.get('oauth:microsoft_365')),
      webSearch: {
        braveApiKey: secrets.get('brave') ?? undefined,
        tavilyApiKey: secrets.get('tavily') ?? undefined,
        exaApiKey: secrets.get('exa') ?? undefined,
      },
    });
    await mcpManager.reload(saved.mcpServers, {
      baseEnv: nextEffectiveEnv,
      isolated: saved.credentialScope === 'isolated',
    });
    broadcast({ event: 'connector.updated', payload: connectors.list() });
  };

  /**
   * Saves one settings change. `mutate` gets the manifest that is on disk now and changes only its own
   * entry, so an edit from a different process is kept (M6). A policy that became stricter on disk applies
   * at once.
   */
  const saveVaultChange = async (mutate: (fresh: VaultManifest) => VaultManifest): Promise<void> => {
    const prev = vaultState.manifest;
    const saved = updateVaultManifest(engine.workspace.root, prev, mutate, { env });
    vaultState.manifest = saved;
    vaultState.corrupt = false;
    await applyVaultPolicyChange(engine.getWorkspaceLocality(), prev.credentialScope, saved);
  };
  const broadcastSuite = (suite: EvalSuite): void => {
    const { practiceOutdated } = loadEvalSuite(engine.workspace);
    broadcast({ event: 'eval.suite.updated', payload: { suite: presentEvalSuite(engine, suite, kernel), practiceOutdated } });
  };
  const vaultActorRef = () => actorRefFromVaultManifest(vaultState.manifest);
  const vaultAutonomyLevel = (): z.infer<typeof DisengagementAutonomyLevel> =>
    vaultState.manifest.autonomyCeiling === 'L3' ? 'L3' : 'L2';

  try {
    switch (req.method) {
      case 'workspace.info':
        return ok({
          version: DAEMON_VERSION,
          workspaceRoot: engine.workspace.root,
          workspaceLocality: engine.getWorkspaceLocality(),
          secretStorage: secrets.where(),
          vault: sanitizeVaultManifest(vaultState.manifest),
          vaultExistsOnDisk: vaultState.existsOnDisk,
          mattersCount: engine.db.listMatters().length,
          pendingApprovals: engine.listApprovals('pending').length,
          defaultProviderId: engine.router.getDefaultId(),
          reasoningEffort: engine.getReasoningEffort(),
          attestedLoopbackUrls: loadLoopbackAttestations(env).map(a => a.baseURL),
          providers: engine.router.list().map(d => {
            let localityReason: string | undefined;
            if (d instanceof DirectDriver && d.capabilities.locality === 'cloud') {
              const v = findVendor(d.vendor);
              if (v && isCustomLoopbackGateway(v, d.baseURL) && !d.isLoopbackAttestedLive()) {
                localityReason =
                  'Custom loopback gateway defaults to non-local (cloud) until explicitly attested on this computer.';
              } else if (d.vendor === 'ollama' && v && !isCustomLoopbackGateway(v, d.baseURL)) {
                localityReason =
                  'Ollama model is not verified as local (cloud tag, remote alias, or Ollama not reachable).';
              }
            }
            return {
              id: d.id,
              vendor: d.vendor,
              locality: d.capabilities.locality,
              capabilities: d.capabilities,
              ...(d instanceof DirectDriver && d.baseURL ? { baseURL: d.baseURL } : {}),
              ...(localityReason ? { localityReason } : {}),
            };
          }),
        });

      case 'vault.info':
        return ok({
          manifest: sanitizeVaultManifest(vaultState.manifest),
          workspaceRoot: engine.workspace.root,
          existsOnDisk: vaultState.existsOnDisk,
          effectiveLocality: engine.getWorkspaceLocality(),
          secretStorage: secrets.where(),
          ...(vaultState.corrupt ? { corrupt: true } : {}),
          ...(vaultState.notices?.length ? { notices: vaultState.notices } : {}),
        });

      case 'vault.list':
        return ok(loadVaultRegistry(env));

      case 'vault.create': {
        const input = z
          .object({
            path: z.string().trim().min(1),
            name: z.string().trim().min(1).max(120),
            kind: VaultKind.default('personal'),
            id: VaultId.optional(),
            principal: z.string().trim().max(200).optional(),
            defaultLocality: MatterLocality.optional(),
            autonomyCeiling: AutonomyCeiling.optional(),
            defaultActor: VaultActorIdentity.optional(),
            credentialScope: CredentialScope.optional(),
            defaultProvider: z.string().trim().min(1).optional(),
            confirmPrivacyDowngrade: z.boolean().optional(),
          })
          .parse(req.params);
        try {
          const created = createVault(input, env);
          return ok({
            manifest: sanitizeVaultManifest(created.manifest),
            path: created.path,
            registry: created.registry,
          });
        } catch (err) {
          if (err instanceof VaultAlreadyExistsError) {
            return fail('vault_exists', err.message);
          }
          if (err instanceof VaultPrivacyDowngradeError) {
            return fail('privacy_downgrade_requires_confirmation', err.message);
          }
          throw err;
        }
      }

      case 'vault.update': {
        const patch = z
          .object({
            name: z.string().trim().min(1).max(120).optional(),
            kind: VaultKind.optional(),
            principal: z.string().trim().max(200).nullable().optional(),
            defaultLocality: MatterLocality.optional(),
            autonomyCeiling: AutonomyCeiling.optional(),
            defaultActor: VaultActorIdentity.nullable().optional(),
            credentialScope: CredentialScope.optional(),
            defaultProvider: z.string().trim().min(1).nullable().optional(),
            reasoningEffort: ReasoningEffort.optional(),
            /** Set only after the user confirmed a weaker locality, credential scope, or autonomy ceiling. */
            confirmPrivacyDowngrade: z.boolean().optional(),
          })
          .parse(req.params);

        const prev = vaultState.manifest;
        const wasOnDisk = vaultState.existsOnDisk;
        const prevScope = prev.credentialScope;
        const nextScope = patch.credentialScope ?? prevScope;
        const isolatingLegacy = !wasOnDisk && nextScope === 'isolated';

        const applyPatch = (fresh: VaultManifest): VaultManifest => ({
          ...fresh,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
          ...(patch.principal === null
            ? { principal: undefined }
            : patch.principal !== undefined
              ? { principal: patch.principal || undefined }
              : {}),
          ...(patch.defaultLocality !== undefined ? { defaultLocality: patch.defaultLocality } : {}),
          ...(patch.autonomyCeiling !== undefined ? { autonomyCeiling: patch.autonomyCeiling } : {}),
          ...(patch.defaultActor === null
            ? { defaultActor: undefined }
            : patch.defaultActor !== undefined
              ? { defaultActor: patch.defaultActor }
              : {}),
          ...(patch.credentialScope !== undefined ? { credentialScope: patch.credentialScope } : {}),
          ...(patch.defaultProvider === null
            ? { defaultProvider: undefined }
            : patch.defaultProvider !== undefined
              ? { defaultProvider: patch.defaultProvider }
              : {}),
          ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
          // When upgrading a legacy workspace directly to `isolated`, never copy global
          // providers or global MCP servers into the newly isolated vault manifest.
          ...(isolatingLegacy ? { providers: [], defaultProvider: undefined } : {}),
          ...(wasOnDisk
            ? {}
            : { connectors: connectors.snapshot(), mcpServers: isolatingLegacy ? [] : mcpManager.snapshot() }),
        });

        const prevLocality = engine.getWorkspaceLocality();
        let saved: VaultManifest;
        try {
          saved = updateVaultManifest(engine.workspace.root, prev, applyPatch, {
            env,
            ...(patch.confirmPrivacyDowngrade ? { confirmPrivacyDowngrade: true } : {}),
          });
        } catch (err) {
          if (err instanceof VaultPrivacyDowngradeError) {
            return fail('privacy_downgrade_requires_confirmation', err.message);
          }
          throw err;
        }
        vaultState.manifest = saved;
        vaultState.existsOnDisk = true;
        vaultState.corrupt = false;
        vaultState.notices = [];
        if (patch.reasoningEffort !== undefined) {
          engine.setReasoningEffort(saved.reasoningEffort ?? 'default');
        }
        await applyVaultPolicyChange(prevLocality, prevScope, saved, { forceRebuild: isolatingLegacy });

        if (registerInRegistry || env['COUNSEL_OS_HOME'] || isVaultRegistered(engine.workspace.root, env)) {
          registerVault(engine.workspace.root, saved, {
            env,
            ...(patch.confirmPrivacyDowngrade ? { confirmPrivacyDowngrade: true } : {}),
          });
        }

        // Sync vault actor metadata into kernel AFTER all privacy/credential aborts and rebuilds,
        // and never let a corrupt kernel/actors.json block or fail vault.update.
        let kernelWarning: string | undefined;
        try {
          kernel.ensureVaultActor(saved);
        } catch (err) {
          kernelWarning = err instanceof Error ? err.message : String(err);
          console.warn('[daemon] vault.update kernel actor sync warning:', kernelWarning);
        }

        const sanitized = sanitizeVaultManifest(saved);
        broadcast({ event: 'vault.updated', payload: { manifest: sanitized, effectiveLocality: engine.getWorkspaceLocality() } });
        return ok({
          manifest: sanitized,
          effectiveLocality: engine.getWorkspaceLocality(),
          ...(kernelWarning ? { kernelWarning } : {}),
        });
      }

      case 'vault.export': {
        const input = z
          .object({
            outputPath: z.string().trim().min(1).optional(),
            overwrite: z.boolean().optional(),
            includeBase64: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        const exported = exportVaultZip(engine.workspace, vaultState.manifest);
        if (input.outputPath) {
          const resolvedOut = resolve(input.outputPath);
          const forbiddenPrefix = `${join(engine.workspace.root, '.counsel')}${sep}`;
          if (resolvedOut === join(engine.workspace.root, '.counsel') || resolvedOut.startsWith(forbiddenPrefix)) {
            return fail('invalid_path', 'Refusing to write vault export inside .counsel/.');
          }
          if (input.overwrite) {
            writeFileAtomic(resolvedOut, Buffer.from(exported.zipBytes), { mode: 0o600, dirMode: 0o700 });
          } else {
            mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
            writeFileSync(resolvedOut, exported.zipBytes, { flag: 'wx', mode: 0o600 });
          }
          return ok({
            outputPath: resolvedOut,
            fileName: exported.fileName,
            bytes: exported.zipBytes.byteLength,
            manifest: exported.manifest,
          });
        }
        return ok({
          fileName: exported.fileName,
          bytes: exported.zipBytes.byteLength,
          manifest: exported.manifest,
          ...(input.includeBase64 ? { base64: Buffer.from(exported.zipBytes).toString('base64') } : {}),
        });
      }

      case 'matters.list':
        return ok(engine.db.listMatters());

      case 'matters.get': {
        const { id } = z.object({ id: z.string() }).parse(req.params);
        const matter = engine.db.getMatter(id);
        if (!matter) return fail('not_found', `unknown matter: ${id}`);
        const mdPath = `matters/${id}/matter.md`;
        const notes = engine.workspace.exists(mdPath) ? engine.workspace.readText(mdPath) : '';
        const files = engine.workspace.walkFiles(`matters/${id}`);
        const threads = engine.db.listThreads(id);
        return ok({ matter, notes, files, threads });
      }

      case 'matters.create': {
        const input = z
          .object({
            title: z.string().trim().min(1).max(200),
            counterparty: z.string().trim().max(200).optional(),
            locality: MatterLocality.optional(),
            interactionMode: InteractionMode.optional(),
          })
          .parse(req.params);
        return ok(engine.createMatter(input));
      }

      case 'matters.createSample': {
        const input = z
          .object({
            locality: MatterLocality.optional(),
            withDemoReview: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        const matter = engine.createMatter({
          title: 'Sample Mutual NDA',
          counterparty: 'Acme Innovations Inc.',
          locality: input.locality ?? engine.getWorkspaceLocality(),
          interactionMode: 'working',
        });
        const docxBytes = createSampleMutualNdaDocx();
        const docxPath = `matters/${matter.id}/originals/Sample-Mutual-NDA.docx`;
        engine.workspace.writeBytesExclusive(docxPath, docxBytes);
        await engine.db.indexFile(engine.workspace, docxPath).catch(() => {});
        const thread = engine.createThread({ matterId: matter.id, title: 'Sample NDA Review' });

        let redlinePath: string | undefined;
        if (input.withDemoReview) {
          // Pre-build a genuine tracked-changes redline so a lawyer can explore Counsel OS before entering any API key (H9).
          const pkg = openDocx(docxBytes);
          applyRedlines(
            pkg,
            [
              {
                current: 'five (5) years following expiration or termination of this Agreement.',
                proposed: 'three (3) years following expiration or termination of this Agreement (except for trade secrets, which remain protected for so long as they qualify as trade secrets under applicable law).',
                comment: 'Standard commercial SaaS NDA survival is 3 years, with trade secrets carved out.',
              },
              {
                current: 'Notwithstanding anything to the contrary in Section 2, a Receiving Party may freely use and commercialize any ideas, concepts, know-how, or techniques retained in the unaided memory of its personnel who have had access to Confidential Information.',
                proposed: 'Nothing in this Agreement grants either party any license or right to use Confidential Information except for the Purpose.',
                comment: 'Deleted broad residual-knowledge clause, which undermines trade-secret and product protection.',
              },
              {
                current: 'IN NO EVENT SHALL ACME BE LIABLE FOR ANY DAMAGES EXCEEDING FIVE THOUSAND DOLLARS ($5,000), EVEN IN THE EVENT OF A BREACH OF SECTION 2.',
                proposed: 'NEITHER PARTY SHALL BE LIABLE FOR INDIRECT OR CONSEQUENTIAL DAMAGES, EXCEPT THAT NO CAP SHALL LIMIT LIABILITY FOR BREACH OF SECTION 2 (CONFIDENTIALITY).',
                comment: 'Removed one-sided $5,000 cap on confidentiality breaches.',
              },
            ],
            { track: true, defaultAuthor: 'Northstar Counsel' },
          );
          redlinePath = `matters/${matter.id}/Sample-Mutual-NDA-redline-demo.docx`;
          const redlineBytes = pkg.save();
          engine.workspace.writeBytesExclusive(redlinePath, redlineBytes);
          recordGeneratedRedlineSnapshot(engine.workspace, redlinePath, redlineBytes, {
            matterId: matter.id,
            basePath: docxPath,
          });
          await engine.db.indexFile(engine.workspace, redlinePath).catch(() => {});
          engine.db.appendEvent(
            thread.id,
            'user',
            {
              content: 'Review Sample-Mutual-NDA.docx for Northstar Technologies and prepare a tracked-changes redline.',
            },
            undefined,
            'standard',
          );
          engine.db.appendEvent(
            thread.id,
            'assistant',
            {
              content: [
                '### Sample Review (Demonstration — no AI model required)',
                '',
                'Representing **Northstar Technologies Inc.** against **Acme Innovations Inc.**:',
                '',
                '| Section | Risk | Issue & Proposed Fix |',
                '|---|---|---|',
                '| **Sec. 3 — Residual Knowledge** | **Red** | Lets Acme freely commercialize anything remembered by personnel. Deleted and replaced with Purpose-only limitation. |',
                '| **Sec. 5 — Liability Cap** | **Red** | One-sided **$5,000 cap** protecting only Acme even for confidentiality breaches. Replaced with mutual exclusion of consequential damages and uncapped confidentiality breach liability. |',
                '| **Sec. 4 — Non-Solicitation** | **Yellow** | One-way 24-month restriction binding only Northstar. Recommend striking or making mutual and narrowing to personnel involved in the Purpose. |',
                '| **Sec. 2 — Survival** | **Yellow** | 5-year survival shortened to **3 years**, with trade secrets protected as long as legally protected. |',
                '',
                'Click **Preview in Studio** below to inspect the tracked insertions and deletions, or **Open in Word** to view native Word redlines and margin comments.',
              ].join('\n'),
            },
            undefined,
            'standard',
          );
          engine.db.appendEvent(
            thread.id,
            'artifact',
            { path: redlinePath, kind: 'docx-redline' },
            undefined,
            'standard',
          );
        }

        return ok({ matter, thread, samplePath: redlinePath ?? docxPath, originalPath: docxPath, redlinePath });
      }

      case 'matters.updatePolicy': {
        const input = z
          .object({
            id: z.string(),
            locality: MatterLocality.optional(),
            interactionMode: InteractionMode.optional(),
            stage: z.enum(['intake', 'working', 'closed']).optional(),
          })
          .parse(req.params);
        const updated = engine.updateMatterPolicy(input.id, input);
        // A law pack calls its driver directly, so engine.updateMatterPolicy does not stop it (M3).
        processRunner.abortRunsWithStalePolicy();
        if (input.locality) {
          for (const [sid, ac] of activePlaybookImports.entries()) {
            if (sessionReferencesMatter(engine.workspace, sid, input.id)) {
              ac.abort(new Error(`matter policy updated to ${updated.locality}`));
            }
          }
          for (const entry of activeTabularRuns.values()) {
            if (entry.matterId === input.id) {
              entry.ac.abort(new Error(`matter policy updated to ${updated.locality}`));
            }
          }
        }
        return ok(updated);
      }

      case 'matters.rounds': {
        const { matterId } = z.object({ matterId: z.string().min(1) }).parse(req.params);
        return ok(analyzeMatterRounds(engine.workspace, matterId));
      }

      case 'matters.learnFromEdit': {
        const input = z
          .object({
            matterId: z.string().min(1),
            lawyerFinalPath: z.string().min(1),
            aiDraftPath: z.string().optional(),
            basePath: z.string().nullable().optional(),
            threadId: z.string().optional(),
            proposePracticeUpdate: z.boolean().default(true),
            saveToBenchmarks: z.boolean().default(true),
            dismissOnly: z.boolean().optional(),
          })
          .parse(req.params);

        if (input.dismissOnly) {
          // M2: Dismiss banner for this hash WITHOUT destroying the original pre-edit snapshot baseline!
          dismissWordEditBanner(engine.workspace, input.lawyerFinalPath);
          return ok({ dismissed: true });
        }

        const report = analyzeSentDocDelta({
          workspace: engine.workspace,
          db: engine.db,
          matterId: input.matterId,
          lawyerFinalPath: input.lawyerFinalPath,
          aiDraftPath: input.aiDraftPath,
          basePath: input.basePath ?? null,
          workspaceLocality: engine.getWorkspaceLocality(),
        });

        let approval = null;
        // C2: Never propose stricter-locality edits (e.g. local_only) into standard practice/practice.md!
        if (input.proposePracticeUpdate && report.overrideCount > 0 && report.canProposePracticeUpdate) {
          const existingPractice = engine.workspace.exists('practice/practice.md')
            ? engine.workspace.readText('practice/practice.md')
            : '# Your Practice\n';
          const expectedVersion = engine.workspace.version('practice/practice.md');
          const proposedContent = `${existingPractice.trimEnd()}\n\n${report.practiceBulletSuggestion}\n`;
          const targetMatter = report.matterId || input.matterId;
          const targetThreadId =
            input.threadId ??
            report.snapshotThreadId ??
            engine.db.listThreads(targetMatter)[0]?.id ??
            engine.createThread({ matterId: targetMatter, title: 'Learned Word Edits' }).id;
          approval = engine.db.createApproval({
            threadId: targetThreadId,
            kind: 'practice_update',
            targetPath: 'practice/practice.md',
            rationale: `Learn ${report.overrideCount} manual Word edit${report.overrideCount === 1 ? '' : 's'} into Your Practice.`,
            proposedContent,
            expectedVersion,
            sourceContext: sentDocApprovalSourceContext(report),
          });
          broadcast({ event: 'approval.created', payload: approval });
        }

        if (!input.aiDraftPath) {
          // M2: Suppress repeated banner for this hash while keeping original snapshot intact if slip is rejected
          dismissWordEditBanner(engine.workspace, input.lawyerFinalPath);
        }

        // Best-effort judgment recording after commit: never fail the RPC after approval/benchmarks committed.
        let judgment = null;
        let judgmentError: string | undefined;
        try {
          let actorId = vaultActorRef().id;
          try {
            actorId = kernel.ensureVaultActor(vaultState.manifest).id;
          } catch (actorErr) {
            console.warn(
              '[daemon] kernel actor sync skipped during learnFromEdit:',
              actorErr instanceof Error ? actorErr.message : String(actorErr),
            );
          }
          let contentSha: string;
          try {
            contentSha = createHash('sha256')
              .update(engine.workspace.readBytes(report.lawyerFinalPath))
              .digest('hex')
              .slice(0, 16);
          } catch {
            contentSha = createHash('sha256').update(report.lawyerFinalPath, 'utf8').digest('hex').slice(0, 16);
          }
          const pathHash = createHash('sha256')
            .update(`${report.matterId ?? ''}|${report.lawyerFinalPath}`, 'utf8')
            .digest('hex')
            .slice(0, 12);
          const revertedOrDeleted = report.overrides.filter(
            o => o.classification === 'REVERTED' || o.classification === 'DELETED',
          ).length;
          const addedNew = report.overrides.filter(o => o.classification === 'NEW').length;
          const inferredCategory: z.infer<typeof DisengagementCategory> | undefined =
            report.overrideCount === 0
              ? undefined
              : revertedOrDeleted >= Math.ceil(report.overrideCount / 2)
                ? 'over_redlining'
                : addedNew >= Math.ceil(report.overrideCount / 2)
                  ? 'missing_context'
                  : 'commercial_posture';
          const sections = [...new Set(report.overrides.map(o => o.section).filter(Boolean))].slice(0, 6);
          judgment = kernel.recordJudgment({
            id: `jdg:redline:${pathHash}:${contentSha}`,
            proposalId: `redline:${pathHash}:${contentSha}`,
            ...(report.matterId ? { matterId: report.matterId } : {}),
            taskClass: 'redline',
            verifierResults: [
              {
                verifier: 'restraint_check',
                passed: report.restraint.posture !== 'heavy',
                severity: report.restraint.posture === 'heavy' ? 'warning' : 'info',
                message: report.restraint.summary,
              },
            ],
            decidedByActorId: actorId,
            autonomyLevel: vaultAutonomyLevel(),
            outcome: report.overrideCount > 0 ? 'edited' : 'accepted_as_is',
            ...(inferredCategory ? { disengagementCategory: inferredCategory } : {}),
            diffSummary:
              report.overrideCount > 0
                ? `${report.overrideCount} manual Word edit(s) across ${sections.join(', ') || 'document'}.`
                : 'AI redline accepted with zero manual Word overrides.',
            artifactPath: report.lawyerFinalPath.slice(0, 2048),
          });
          broadcast({ event: 'kernel.judgment.recorded', payload: judgment });
        } catch (err) {
          judgmentError = err instanceof Error ? err.message : String(err);
          console.warn('[daemon] matters.learnFromEdit judgment recording warning:', judgmentError);
        }

        let benchmarkSaved = false;
        if (input.saveToBenchmarks) {
          // The recorded judgment gives the full case: required and forbidden terms, one case for each edit.
          if (judgment && report.overrideCount > 0) {
            const { id } = judgment;
            try {
              const synced = await syncUsageEvals({
                workspace: engine.workspace,
                db: engine.db,
                kernel,
                workspaceLocality: engine.getWorkspaceLocality(),
                only: { judgmentIds: [id] },
              });
              benchmarkSaved = synced.suite.cases.some(c => c.originId === judgmentOriginId(id));
              if (synced.changed) broadcastSuite(synced.suite);
            } catch (err) {
              console.warn('[daemon] learnFromEdit benchmark warning:', err instanceof Error ? err.message : String(err));
            }
          }
          if (!benchmarkSaved && report.goldenEvalCase) {
            broadcastSuite(
              await addCustomEvalCase({
                workspace: engine.workspace,
                db: engine.db,
                workspaceLocality: engine.getWorkspaceLocality(),
                evalCase: report.goldenEvalCase,
              }),
            );
            benchmarkSaved = true;
          }
        }

        return ok({
          report,
          approval,
          benchmarkSaved,
          ...(judgment ? { judgment } : {}),
          ...(judgmentError ? { judgmentError } : {}),
        });
      }

      case 'threads.list': {
        const { matterId } = z.object({ matterId: z.string().optional() }).parse(req.params ?? {});
        return ok(engine.db.listThreads(matterId));
      }

      case 'threads.get': {
        const { id, afterSeq } = z
          .object({ id: z.string(), afterSeq: z.number().int().nonnegative().optional() })
          .parse(req.params);
        const thread = engine.db.getThread(id);
        if (!thread) return fail('not_found', `unknown thread: ${id}`);
        return ok({ thread, events: engine.db.listEvents(id, afterSeq ?? 0) });
      }

      case 'threads.create': {
        const input = z
          .object({
            title: z.string().optional(),
            matterId: z.string().optional(),
            task: TaskId.optional(),
            reasoningEffort: ReasoningEffort.optional(),
          })
          .parse(req.params ?? {});
        return ok(engine.createThread(input));
      }

      case 'runs.start': {
        const input = z
          .object({
            threadId: z.string(),
            message: z.string().min(1),
            providerId: z.string().optional(),
            reasoningEffort: ReasoningEffort.optional(),
            task: TaskId.optional(),
            expectedMatterId: z.string().nullable().optional(),
          })
          .parse(req.params);

        // Validate thread + expectedMatterId + live policy synchronously so we return runId IMMEDIATELY without waiting for the first model token (C3, H7, M1).
        const thread = engine.db.getThread(input.threadId);
        if (!thread) return fail('not_found', `unknown thread: ${input.threadId}`);
        if (input.expectedMatterId !== undefined && thread.matterId !== input.expectedMatterId) {
          return fail(
            'matter_mismatch',
            `Active matter changed before message was sent (expected ${input.expectedMatterId ?? 'none'}, thread belongs to ${thread.matterId ?? 'none'}).`,
          );
        }
        // Verify provider routing up front (including persisted thread-history locality) so policy errors fail synchronously (G1).
        engine.routeForThread(thread.id, { requestedId: input.providerId, task: input.task });

        let resolvedRunId: string | null = null;
        const onStarted = (notif: { event: string; payload: unknown }) => {
          if (notif.event === 'run.started' && !resolvedRunId) {
            const p = notif.payload as { id?: string; threadId?: string };
            if (p.threadId === input.threadId && p.id) resolvedRunId = p.id;
          }
        };
        const unsub = engine.subscribe(onStarted);
        const runIdPromise = new Promise<string>(resolveId => {
          const check = engine.subscribe(notif => {
            if (notif.event === 'run.started') {
              const p = notif.payload as { id?: string; threadId?: string };
              if (p.threadId === input.threadId && p.id) {
                check();
                resolveId(p.id);
              }
            }
          });
          setTimeout(() => {
            check();
            resolveId(resolvedRunId ?? '');
          }, 500);
        });

        // Drain full run in background without blocking RPC response.
        void (async () => {
          try {
            for await (const _ev of engine.runTurn(input)) {
              /* events broadcast via engine.subscribe */
            }
          } catch (err) {
            console.error('[daemon] background run error:', err instanceof Error ? err.message : String(err));
          } finally {
            unsub();
          }
        })();

        const runId = await runIdPromise;
        return ok({ runId });
      }

      case 'runs.cancel': {
        const { runId } = z.object({ runId: z.string() }).parse(req.params);
        return ok({ cancelled: engine.cancelRun(runId) });
      }

      case 'runs.batch': {
        const input = z
          .object({
            parentThreadId: z.string(),
            expectedMatterId: z.string().nullable().optional(),
            items: z
              .array(
                z.object({
                  label: z.string().trim().min(1).max(200),
                  prompt: z.string().trim().min(1),
                  task: TaskId.optional(),
                }),
              )
              .min(1)
              .max(50),
            providerId: z.string().optional(),
            reasoningEffort: ReasoningEffort.optional(),
            concurrency: z.number().int().min(1).max(8).optional(),
          })
          .parse(req.params);
        const thread = engine.db.getThread(input.parentThreadId);
        if (!thread) return fail('not_found', `unknown thread: ${input.parentThreadId}`);
        if (input.expectedMatterId !== undefined && thread.matterId !== input.expectedMatterId) {
          return fail('matter_mismatch', 'Active matter changed before batch triage started.');
        }
        // Pre-validate policy (including thread-history locality) & provider synchronously so refused batches fail fast with 0 empty threads (H6, M5, G1).
        engine.routeForThread(thread.id, {
          requestedId: input.providerId,
          task: input.items[0]?.task,
        });

        const batchId = randomUUID();
        const ac = new AbortController();
        activeBatches.set(batchId, ac);
        broadcast({
          event: 'batch.started',
          payload: { batchId, parentThreadId: input.parentThreadId, matterId: thread.matterId, total: input.items.length },
        });

        // Execute batch asynchronously so long batches never hit the 30s RPC timeout (H6).
        void (async () => {
          try {
            const results = await engine.runBatchSubtasks({
              parentThreadId: input.parentThreadId,
              items: input.items,
              providerId: input.providerId,
              reasoningEffort: input.reasoningEffort,
              concurrency: input.concurrency,
              signal: ac.signal,
              onItemComplete(item, completed, total) {
                broadcast({
                  event: 'batch.progress',
                  payload: {
                    batchId,
                    parentThreadId: input.parentThreadId,
                    matterId: thread.matterId,
                    completed,
                    total,
                    item,
                  },
                });
              },
            });
            // Tighten parent thread locality across ALL child runs (including failed/cancelled)
            // BEFORE appending the batch summary event to the parent thread (H1), and record every
            // child thread ID so usage evals propagate all child source matters & files (P1-L).
            let batchLocality: MatterLocality = engine.db.strictestThreadLocality(input.parentThreadId);
            const childThreadIds: string[] = [];
            const seenChildThreads = new Set<string>();
            let missingChildThread = false;
            for (const r of results) {
              const childThreadId = r.threadId ?? (r.runId ? engine.db.getRun(r.runId)?.threadId : undefined);
              if (childThreadId) {
                batchLocality = stricterLocality(batchLocality, engine.db.strictestThreadLocality(childThreadId));
                if (!seenChildThreads.has(childThreadId)) {
                  seenChildThreads.add(childThreadId);
                  childThreadIds.push(childThreadId);
                }
              } else if (r.output !== null && r.output !== undefined) {
                missingChildThread = true;
              }
              if (r.runId) {
                const childRun = engine.db.getRun(r.runId);
                batchLocality = stricterLocality(batchLocality, childRun ? childRun.policyLocality : 'local_only');
              }
            }
            if (missingChildThread) {
              batchLocality = 'local_only';
            }
            engine.db.tightenThreadLocality(input.parentThreadId, batchLocality);
            const summaryText =
              `Batch Triage (${results.length} items):\n` +
              results
                .map(r => `• ${r.label} [${r.status}]: ${String(r.output ?? r.error ?? '').slice(0, 400)}`)
                .join('\n');
            engine.db.appendEvent(
              input.parentThreadId,
              'assistant',
              { content: summaryText, batchId, childThreadIds },
              undefined,
              batchLocality,
            );
            broadcast({
              event: 'batch.finished',
              payload: {
                batchId,
                parentThreadId: input.parentThreadId,
                matterId: thread.matterId,
                status: ac.signal.aborted ? 'cancelled' : 'completed',
                results,
              },
            });
          } catch (err) {
            broadcast({
              event: 'batch.finished',
              payload: {
                batchId,
                parentThreadId: input.parentThreadId,
                matterId: thread.matterId,
                status: 'failed',
                error: err instanceof Error ? err.message : String(err),
                results: [],
              },
            });
          } finally {
            activeBatches.delete(batchId);
          }
        })();

        return ok({ batchId, total: input.items.length });
      }

      case 'runs.cancelBatch': {
        const { batchId } = z.object({ batchId: z.string() }).parse(req.params);
        const ac = activeBatches.get(batchId);
        if (!ac) return ok({ cancelled: false });
        ac.abort(new Error('batch cancelled by user'));
        return ok({ cancelled: true });
      }

      case 'evals.scoreboard': {
        const { task } = z.object({ task: TaskId.optional() }).parse(req.params ?? {});
        if (task) {
          return ok({ task, rows: engine.db.scoresForTask(task) });
        }
        const allRows = TaskId.options.flatMap(t => engine.db.scoresForTask(t));
        return ok({ task: null, rows: allRows });
      }

      case 'evals.record': {
        const input = z
          .object({
            fixtureId: z.string().trim().min(1).max(200),
            task: TaskId,
            providerId: z.string().trim().min(1),
            score: z.number().min(0).max(1),
            costUsd: z.number().nonnegative().nullable().optional(),
            durationMs: z.number().nonnegative().nullable().optional(),
          })
          .parse(req.params);
        engine.db.recordEvalResult(input);
        return ok({ recorded: true });
      }

      case 'evals.suite': {
        const loaded = loadEvalSuite(engine.workspace);
        if (loaded.suite) {
          return ok({
            suite: presentEvalSuite(engine, loaded.suite, kernel),
            practiceOutdated: loaded.practiceOutdated,
            settings: loadEvalSettings(engine.workspace),
          });
        }
        const generated = await generateEvalSuite({
          workspace: engine.workspace,
          db: engine.db,
          workspaceLocality: engine.getWorkspaceLocality(),
          kernel,
        });
        const { modelCasesAdded: _m, restoredCount: _r, ...suite } = generated;
        return ok({
          suite: presentEvalSuite(engine, suite, kernel),
          practiceOutdated: false,
          settings: loadEvalSettings(engine.workspace),
        });
      }

      case 'evals.generate': {
        const input = z
          .object({
            includeCounterparties: z.boolean().optional(),
            useModel: z.boolean().optional(),
            generatorProviderId: z.string().optional(),
            restoreDeleted: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        let generatorDriver;
        if (input.useModel) {
          if (input.generatorProviderId) {
            generatorDriver = engine.router.get(input.generatorProviderId);
            if (!generatorDriver) {
              return fail('unknown_provider', `Unknown generator provider: ${input.generatorProviderId}`);
            }
          } else {
            generatorDriver =
              engine.router.get(engine.router.getDefaultId() ?? '') ?? engine.router.list()[0];
            if (!generatorDriver) {
              return fail('no_providers', 'Connect at least one AI model to generate AI edge cases.');
            }
          }
        }
        const generated = await generateEvalSuite({
          workspace: engine.workspace,
          db: engine.db,
          workspaceLocality: engine.getWorkspaceLocality(),
          includeCounterparties: input.includeCounterparties,
          restoreDeleted: input.restoreDeleted,
          kernel,
          ...(generatorDriver ? { generatorDriver } : {}),
        });
        const { modelCasesAdded, restoredCount, ...suite } = generated;
        broadcastSuite(suite);
        return ok({ suite: presentEvalSuite(engine, suite, kernel), practiceOutdated: false, modelCasesAdded, restoredCount });
      }

      case 'evals.lastRun': {
        const activeRunIds = [...activeEvalRuns.keys()];
        return ok({
          report: loadLastEvalRun(engine.workspace),
          activeRunId: activeRunIds[0] ?? null,
        });
      }

      case 'evals.run': {
        // Prevent overlapping benchmark runs from clobbering evals/last-run.json (M4)
        if (activeEvalRuns.size > 0) {
          return fail(
            'eval_in_progress',
            'A benchmark run is already in progress. Wait for it to finish or stop it first.',
          );
        }

        const input = z
          .object({
            providerIds: z.array(z.string().min(1)).optional(),
            /** Specific models. Two targets can use the same provider connection. */
            targets: z.array(EvalRunTarget).max(12).optional(),
            caseIds: z.array(z.string().min(1)).optional(),
            perCaseTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
          })
          .parse(req.params ?? {});

        let suite = loadEvalSuite(engine.workspace).suite;
        if (!suite) {
          suite = await generateEvalSuite({
            workspace: engine.workspace,
            db: engine.db,
            workspaceLocality: engine.getWorkspaceLocality(),
            kernel,
          });
        }

        const requested: EvalRunTarget[] = [
          ...(input.providerIds ?? []).map(providerId => ({ providerId })),
          ...(input.targets ?? []),
        ];
        const targets = new Map<string, EvalTarget>();
        for (const t of requested.length > 0 ? requested : engine.router.list().map(d => ({ providerId: d.id }))) {
          const resolved = resolveEvalTarget(t, { secrets, env, vaultState, engine });
          const providerId = resolved.providerId ?? resolved.driver.id;
          targets.set(evalTargetKey({ providerId, modelId: resolved.modelId }), resolved);
        }

        if (targets.size === 0) {
          return fail('no_providers', 'Connect at least one AI model before running benchmarks.');
        }

        const selectedSet = input.caseIds && input.caseIds.length > 0 ? new Set(input.caseIds) : null;
        const enabledCases = suite.cases.filter(c => c.enabled && (!selectedSet || selectedSet.has(c.id)));
        if (enabledCases.length === 0) {
          return fail('empty_suite', 'No enabled benchmark cases to run.');
        }

        const runId = randomUUID();
        const totalSteps = enabledCases.length * targets.size;
        const ac = new AbortController();
        activeEvalRuns.set(runId, ac);

        void (async () => {
          try {
            const report = await runEvalSuite({
              runId,
              suite,
              targets: [...targets.values()],
              workspace: engine.workspace,
              db: engine.db,
              kernel,
              workspaceLocality: () => engine.getWorkspaceLocality(),
              caseIds: input.caseIds,
              perCaseTimeoutMs: input.perCaseTimeoutMs,
              recordToScoreboard: false,
              signal: ac.signal,
              onProgress: progress => {
                broadcast({ event: 'eval.progress', payload: progress });
              },
            });
            broadcast({ event: 'eval.finished', payload: { report } });
          } catch (err) {
            broadcast({
              event: 'eval.finished',
              payload: {
                runId,
                error: err instanceof Error ? err.message : String(err),
              },
            });
          } finally {
            activeEvalRuns.delete(runId);
          }
        })();

        return ok({
          runId,
          totalSteps,
          providerIds: [...new Set([...targets.values()].map(t => t.providerId ?? t.driver.id))],
          targetKeys: [...targets.keys()],
        });
      }

      case 'evals.cancel': {
        const { runId } = z.object({ runId: z.string() }).parse(req.params);
        const ac = activeEvalRuns.get(runId);
        if (!ac) return ok({ cancelled: false });
        ac.abort(new Error('benchmark cancelled by user'));
        return ok({ cancelled: true });
      }

      case 'evals.addCustomCase': {
        const { evalCase } = z.object({ evalCase: EvalCase }).parse(req.params);
        const suite = await addCustomEvalCase({
          workspace: engine.workspace,
          db: engine.db,
          workspaceLocality: engine.getWorkspaceLocality(),
          evalCase,
        });
        broadcastSuite(suite);
        return ok({ suite: presentEvalSuite(engine, suite, kernel) });
      }

      case 'evals.syncFromUsage': {
        const synced = await syncUsageEvals({
          workspace: engine.workspace,
          db: engine.db,
          kernel,
          workspaceLocality: engine.getWorkspaceLocality(),
        });
        if (synced.changed) broadcastSuite(synced.suite);
        return ok({
          suite: presentEvalSuite(engine, synced.suite, kernel),
          practiceOutdated: loadEvalSuite(engine.workspace).practiceOutdated,
          added: synced.added,
          skippedNoEvidence: synced.skippedNoEvidence,
        });
      }

      case 'evals.settings': {
        const { autoCapture } = z.object({ autoCapture: z.boolean().optional() }).parse(req.params ?? {});
        return ok({
          settings:
            autoCapture === undefined
              ? loadEvalSettings(engine.workspace)
              : saveEvalSettings(engine.workspace, { autoCapture }),
        });
      }

      case 'evals.updateCase':
      case 'evals.deleteCase': {
        const { caseId } = z.object({ caseId: z.string().min(1) }).parse(req.params);
        const suite =
          req.method === 'evals.deleteCase'
            ? deleteEvalCase(engine.workspace, caseId)
            : setEvalCaseEnabled(
                engine.workspace,
                caseId,
                z.object({ enabled: z.boolean() }).parse(req.params).enabled,
              );
        if (!suite) return fail('not_found', `unknown benchmark case: ${caseId}`);
        broadcastSuite(suite);
        return ok({ suite: presentEvalSuite(engine, suite, kernel) });
      }

      case 'approvals.list': {
        const { status } = z
          .object({ status: z.enum(['pending', 'approved', 'rejected', 'conflict']).optional() })
          .parse(req.params ?? {});
        return ok(engine.listApprovals(status));
      }

      case 'approvals.decide': {
        const input = z
          .object({
            id: z.string(),
            decision: z.enum(['approve', 'reject']),
            editedContent: z.string().optional(),
            actorId: z.string().trim().min(1).max(120).optional(),
            disengagementCategory: DisengagementCategory.optional(),
            diffSummary: z.string().max(4000).optional(),
            autonomyLevel: DisengagementAutonomyLevel.optional(),
          })
          .parse(req.params);
        const beforeApproval = engine.db.getApproval(input.id);
        const res = await engine.decideApproval(
          input.id,
          input.decision,
          input.editedContent !== undefined ? { editedContent: input.editedContent } : undefined,
        );
        if (res.approval.status === 'approved') {
          cleanupPlaybookImportForApproval(engine.workspace, res.approval.id);
        }

        let judgment = null;
        let judgmentError: string | undefined;
        if (res.approval.status === 'approved' || res.approval.status === 'rejected') {
          try {
            let fallbackActorId = vaultActorRef().id;
            try {
              fallbackActorId = kernel.ensureVaultActor(vaultState.manifest).id;
            } catch (actorErr) {
              console.warn(
                '[daemon] kernel actor sync skipped during approvals.decide:',
                actorErr instanceof Error ? actorErr.message : String(actorErr),
              );
            }
            const inferred = inferApprovalOutcome({
              decision: input.decision,
              proposedContent: beforeApproval?.proposedContent,
              editedContent: input.editedContent,
            });
            const pathInfo = res.approval.targetPath
              ? engine.workspace.classifyPath(res.approval.targetPath)
              : null;
            const threadMatterId = engine.db.getThread(res.approval.threadId)?.matterId ?? undefined;
            const matterId =
              pathInfo?.kind === 'matter' && pathInfo.matterId ? pathInfo.matterId : threadMatterId;
            const disengagementCategory =
              inferred.outcome === 'accepted_as_is'
                ? undefined
                : input.disengagementCategory ?? inferred.defaultCategory;
            const approvalJudgmentId =
              res.approval.id.length <= 140
                ? `jdg:approval:${res.approval.id}`
                : `jdg:approval:${createHash('sha256').update(res.approval.id, 'utf8').digest('hex').slice(0, 16)}`;
            judgment = kernel.recordJudgment({
              id: approvalJudgmentId,
              proposalId: res.approval.id.slice(0, 160),
              ...(matterId ? { matterId } : {}),
              taskClass: classifyApprovalTaskClass(res.approval),
              verifierResults: [],
              decidedByActorId: input.actorId ?? fallbackActorId,
              autonomyLevel: input.autonomyLevel ?? vaultAutonomyLevel(),
              outcome: inferred.outcome,
              ...(disengagementCategory ? { disengagementCategory } : {}),
              ...(input.diffSummary || inferred.defaultDiffSummary
                ? { diffSummary: input.diffSummary ?? inferred.defaultDiffSummary }
                : {}),
              ...(res.approval.targetPath ? { artifactPath: res.approval.targetPath.slice(0, 2048) } : {}),
            });
            broadcast({ event: 'kernel.judgment.recorded', payload: judgment });
          } catch (err) {
            judgmentError = err instanceof Error ? err.message : String(err);
            console.warn('[daemon] approvals.decide judgment recording warning:', judgmentError);
          }
        }

        return ok({
          ...res,
          ...(judgment ? { judgment } : {}),
          ...(judgmentError ? { judgmentError } : {}),
        });
      }

      case 'providers.test': {
        const input = z
          .object({
            id: z.string(),
            apiKey: z.string().optional(),
            baseURL: z.string().optional(),
            extra: z.record(z.string(), z.string()).optional(),
            secrets: z.record(z.string(), z.string()).optional(),
            attestLocalOnly: z.boolean().optional(),
          })
          .parse(req.params);
        const baseKeyId = keyIdFor(input.id, { baseURL: input.baseURL });
        const existingKey = readKey(secrets, input.id, { baseURL: input.baseURL }) ?? undefined;
        const effectiveKey = input.apiKey ?? existingKey;
        const mergedTestSecrets: Record<string, string> = {};
        for (const field of PROVIDER_EXTRA_SECRET_FIELDS) {
          const val = input.secrets?.[field] ?? secrets.get(`${baseKeyId}:${field}`) ?? undefined;
          if (val) mergedTestSecrets[field] = val;
        }
        const { prefix, model } = parseProviderId(input.id);
        const testExtra = stripLegacyAttestationKey(input.extra);
        const testVendorDef = findVendor(prefix);
        const testAttestUrl = canonicalAttestationUrlForVendor(prefix, input.baseURL);
        const testAttested =
          input.attestLocalOnly !== undefined
            ? input.attestLocalOnly
            : isLoopbackBaseUrlAttested(testAttestUrl, env);
        const signal = AbortSignal.timeout(6_000);
        const loopbackFetch = createLoopbackNoProxyFetch();

        let ollamaInspection: Awaited<ReturnType<typeof inspectOllamaModelLocality>> | undefined;
        if (prefix === 'ollama') {
          ollamaInspection = await inspectOllamaModelLocality({
            model,
            baseURL: input.baseURL,
            fetch: loopbackFetch,
            timeoutMs: 2_500,
          });
        }
        // Validate credentials & URL rules first.
        const driver = createDirectDriver(input.id, {
          apiKey: effectiveKey,
          baseURL: input.baseURL,
          extra: testExtra,
          ...(Object.keys(mergedTestSecrets).length > 0 ? { secrets: mergedTestSecrets } : {}),
          env: effectiveEnv,
          isolated: vaultState.manifest.credentialScope === 'isolated',
          attestLocalOnly: testAttested,
          ...(ollamaInspection ? { ollamaVerifiedLocal: ollamaInspection.verifiedLocal } : {}),
        });
        let testLocalityReason: string | undefined;
        if (driver.capabilities.locality === 'cloud' && testVendorDef) {
          if (isCustomLoopbackGateway(testVendorDef, input.baseURL) && !testAttested) {
            testLocalityReason =
              'Custom loopback gateway defaults to non-local (cloud) until you explicitly attest local-only execution on this computer.';
          } else if (ollamaInspection && !ollamaInspection.verifiedLocal) {
            testLocalityReason = ollamaInspection.reason;
          }
        }

        if (prefix === 'ollama') {
          const base = normalizeOllamaBaseURL(input.baseURL);
          const res = await loopbackFetch(`${base}/api/tags`, { signal, redirect: 'error', credentials: 'omit' });
          if (!res.ok) return fail('provider_unreachable', `Ollama returned HTTP ${res.status}. Is Ollama running?`);
          const tags = (await res.json().catch(() => ({}))) as { models?: Array<{ name?: string }> };
          const installed = (tags.models ?? []).map(m => m.name ?? '').filter(Boolean);
          if (installed.length > 0 && !installed.some(n => n === model || n === `${model}:latest`)) {
            return fail('model_not_found', `Model "${model}" is not installed in Ollama (found: ${installed.slice(0, 5).join(', ')}).`);
          }
          return ok({
            verified: true,
            mode: 'live',
            locality: driver.capabilities.locality,
            ...(testLocalityReason ? { localityReason: testLocalityReason } : {}),
          });
        }
        if (prefix === 'lmstudio') {
          const base = (input.baseURL ?? 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
          const res = await loopbackFetch(`${base}/models`, { signal, redirect: 'error', credentials: 'omit' });
          if (!res.ok) return fail('provider_unreachable', `LM Studio returned HTTP ${res.status}.`);
          return ok({
            verified: true,
            mode: 'live',
            locality: driver.capabilities.locality,
            ...(testLocalityReason ? { localityReason: testLocalityReason } : {}),
          });
        }
        if (prefix === 'openai' && effectiveKey) {
          const base = (input.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
          const res = await fetch(`${base}/models`, {
            headers: { Authorization: `Bearer ${effectiveKey}` },
            signal,
            redirect: 'error',
            credentials: 'omit',
          });
          if (res.status === 401 || res.status === 403) {
            return fail('invalid_key', 'OpenAI rejected this API key. Check that you copied the full key.');
          }
          if (!res.ok) return fail('provider_error', `OpenAI returned HTTP ${res.status}.`);
          return ok({ verified: true, mode: 'live', locality: driver.capabilities.locality });
        }
        if (prefix === 'anthropic' && effectiveKey) {
          const rawBase = (input.baseURL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
          const modelsUrl = rawBase.endsWith('/v1') ? `${rawBase}/models` : `${rawBase}/v1/models`;
          const res = await fetch(modelsUrl, {
            headers: { 'x-api-key': effectiveKey, 'anthropic-version': '2023-06-01' },
            signal,
            redirect: 'error',
            credentials: 'omit',
          });
          if (res.status === 401 || res.status === 403) {
            return fail('invalid_key', 'Anthropic rejected this API key. Check that you copied the full key.');
          }
          if (!res.ok) return fail('provider_error', `Anthropic returned HTTP ${res.status}.`);
          return ok({ verified: true, mode: 'live', locality: driver.capabilities.locality });
        }
        if (prefix === 'google' && effectiveKey) {
          const base = (input.baseURL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
          const res = await fetch(`${base}/models`, {
            headers: { 'x-goog-api-key': effectiveKey },
            signal,
            redirect: 'error',
            credentials: 'omit',
          });
          if (res.status === 400 || res.status === 401 || res.status === 403) {
            return fail('invalid_key', 'Google Gemini rejected this API key. Check that you copied the full key.');
          }
          if (!res.ok) return fail('provider_error', `Google Gemini returned HTTP ${res.status}.`);
          return ok({ verified: true, mode: 'live', locality: driver.capabilities.locality });
        }
        // Vendors without a live check return verified: false so the UI never claims live verification (H6).
        return ok({
          verified: false,
          mode: 'config',
          locality: driver.capabilities.locality,
          ...(testLocalityReason ? { localityReason: testLocalityReason } : {}),
        });
      }

      case 'providers.setDefault': {
        const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
        if (!engine.router.get(id)) {
          return fail('unknown_provider', `Unknown provider: ${id}`);
        }
        // Persist to disk BEFORE mutating in-memory router so failed saves leave state atomic (M7)
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({ ...fresh, defaultProvider: id }));
        } else {
          const cfg = loadCounselConfig(env);
          saveCounselConfig({ ...cfg, defaultProvider: id }, env);
        }
        engine.router.setDefault(id);
        broadcast({ event: 'providers.updated', payload: { defaultProviderId: id } });
        return ok({ defaultProviderId: id });
      }

      case 'providers.setReasoningEffort': {
        const input = z
          .object({
            reasoningEffort: ReasoningEffort,
            threadId: z.string().optional(),
            persistVaultDefault: z.boolean().optional(),
          })
          .parse(req.params);
        if (input.threadId) {
          const thread = engine.db.getThread(input.threadId);
          if (!thread) return fail('not_found', `unknown thread: ${input.threadId}`);
          engine.db.setThreadReasoningEffort(input.threadId, input.reasoningEffort);
        }
        const shouldPersistVault = input.persistVaultDefault ?? !input.threadId;
        if (shouldPersistVault) {
          if (vaultState.existsOnDisk) {
            await saveVaultChange(fresh => ({ ...fresh, reasoningEffort: input.reasoningEffort }));
          } else {
            const cfg = loadCounselConfig(env);
            saveCounselConfig({ ...cfg, reasoningEffort: input.reasoningEffort }, env);
          }
          engine.setReasoningEffort(input.reasoningEffort);
        }
        broadcast({
          event: 'providers.updated',
          payload: {
            reasoningEffort: engine.getReasoningEffort(),
            ...(input.threadId ? { threadId: input.threadId, threadReasoningEffort: input.reasoningEffort } : {}),
          },
        });
        return ok({
          reasoningEffort: input.reasoningEffort,
          vaultReasoningEffort: engine.getReasoningEffort(),
          ...(input.threadId ? { threadId: input.threadId } : {}),
        });
      }

      case 'providers.listModels': {
        const input = z
          .object({
            vendor: z.string().trim().min(1),
            apiKey: z.string().optional(),
            baseURL: z.string().optional(),
            fromProviderId: z.string().trim().min(1).optional(),
          })
          .parse(req.params);
        const derivedSource = input.fromProviderId
          ? resolveConfiguredProviderSource(input.fromProviderId, input.vendor, {
              secrets,
              env,
              vaultState,
              engine,
            })
          : null;
        const effectiveBaseURL = input.baseURL ?? derivedSource?.baseURL;
        const canInheritCreds =
          derivedSource !== null &&
          (input.baseURL === undefined ||
            input.baseURL.trim().replace(/\/+$/, '') === (derivedSource.baseURL ?? '').trim().replace(/\/+$/, ''));
        const effectiveApiKey = input.apiKey ?? (canInheritCreds ? derivedSource.apiKey : undefined);
        return ok(
          await discoverVendorModels({
            vendor: input.vendor,
            apiKey: effectiveApiKey,
            baseURL: effectiveBaseURL,
            secrets,
            env: effectiveEnv,
            isolated: vaultState.manifest.credentialScope === 'isolated',
          }),
        );
      }

      case 'providers.probe': {
        const ollamaHostRaw = effectiveEnv['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';
        const ollamaHostUrl = normalizeOllamaBaseURL(
          ollamaHostRaw.startsWith('http') ? ollamaHostRaw : `http://${ollamaHostRaw}`,
        );
        const ollamaAttested = isLoopbackBaseUrlAttested(ollamaHostUrl, env);
        // M2: Refresh persisted Ollama / custom loopback driver localities whenever the user probes
        // (e.g. if Ollama was started after daemon boot).
        const changed = await refreshOllamaDriversLocality(engine.router).catch(() => false);
        if (changed) {
          broadcast({ event: 'providers.updated', payload: { defaultProviderId: engine.router.getDefaultId() } });
        }
        return ok(await probeProviders({ secrets, env: effectiveEnv, attestLocalOnly: ollamaAttested }));
      }

      case 'providers.configure': {
        const input = z
          .object({
            id: z.string(),
            apiKey: z.string().optional(),
            baseURL: z.string().optional(),
            extra: z.record(z.string(), z.string()).optional(),
            secrets: z.record(z.string(), z.string()).optional(),
            fromProviderId: z.string().trim().min(1).optional(),
            makeDefault: z.boolean().optional(),
            attestLocalOnly: z.boolean().optional(),
          })
          .parse(req.params);

        const { prefix: targetVendor, model: targetModel } = parseProviderId(input.id);
        const derivedSource = input.fromProviderId
          ? resolveConfiguredProviderSource(input.fromProviderId, targetVendor, {
              secrets,
              env,
              vaultState,
              engine,
            })
          : null;

        const effectiveBaseURL = input.baseURL ?? derivedSource?.baseURL;
        const effectiveExtra = stripLegacyAttestationKey(
          input.extra !== undefined
            ? { ...input.extra }
            : derivedSource?.extra
              ? { ...derivedSource.extra }
              : undefined,
        );
        const canInheritCreds =
          derivedSource !== null &&
          (input.baseURL === undefined ||
            input.baseURL.trim().replace(/\/+$/, '') === (derivedSource.baseURL ?? '').trim().replace(/\/+$/, ''));
        const targetVendorDef = findVendor(targetVendor);
        const attestUrl = canonicalAttestationUrlForVendor(targetVendor, effectiveBaseURL);
        const effectiveAttested =
          input.attestLocalOnly !== undefined
            ? input.attestLocalOnly
            : isLoopbackBaseUrlAttested(attestUrl, env);

        // Use exact keyIdFor scoping & validate/build driver BEFORE persisting key or config (H4, H5, H9).
        const baseKeyId = keyIdFor(input.id, { baseURL: effectiveBaseURL });
        const existingKey = readKey(secrets, input.id, { baseURL: effectiveBaseURL }) ?? undefined;
        const derivedApiKey = canInheritCreds ? derivedSource.apiKey : undefined;
        const effectiveKey = input.apiKey ?? existingKey ?? derivedApiKey;
        const mergedSecrets: Record<string, string> = {};
        for (const field of PROVIDER_EXTRA_SECRET_FIELDS) {
          const val =
            input.secrets?.[field] ??
            secrets.get(`${baseKeyId}:${field}`) ??
            (canInheritCreds ? derivedSource.extraSecrets[field] : undefined) ??
            undefined;
          if (val) mergedSecrets[field] = val;
        }
        // M2: Inspect live Ollama /api/show metadata before classifying an Ollama model as local.
        let ollamaInspection: Awaited<ReturnType<typeof inspectOllamaModelLocality>> | undefined;
        if (targetVendor === 'ollama') {
          ollamaInspection = await inspectOllamaModelLocality({
            model: targetModel,
            baseURL: effectiveBaseURL,
            timeoutMs: 2_000,
          });
        }
        const driver = createDirectDriver(input.id, {
          apiKey: effectiveKey,
          baseURL: effectiveBaseURL,
          extra: effectiveExtra,
          ...(Object.keys(mergedSecrets).length > 0 ? { secrets: mergedSecrets } : {}),
          env: effectiveEnv,
          isolated: vaultState.manifest.credentialScope === 'isolated',
          attestLocalOnly: effectiveAttested,
          checkLoopbackAttestation: makeLoopbackAttestationChecker(targetVendor, env),
          ...(ollamaInspection ? { ollamaVerifiedLocal: ollamaInspection.verifiedLocal } : {}),
        });
        let localityReason: string | undefined;
        if (driver.capabilities.locality === 'cloud' && targetVendorDef) {
          if (isCustomLoopbackGateway(targetVendorDef, effectiveBaseURL) && !effectiveAttested) {
            localityReason =
              'Custom loopback gateway defaults to non-local (cloud) until you explicitly attest local-only execution on this computer.';
          } else if (ollamaInspection && !ollamaInspection.verifiedLocal) {
            localityReason = ollamaInspection.reason;
          }
        }

        // Persist per-machine loopback attestation OUTSIDE every vault (M2).
        if (targetVendorDef && isCustomLoopbackGateway(targetVendorDef, effectiveBaseURL) && attestUrl) {
          if (input.attestLocalOnly === true) {
            attestLoopbackBaseUrl(attestUrl, env);
          } else if (input.attestLocalOnly === false) {
            revokeLoopbackBaseUrl(attestUrl, env);
          }
        }

        if (input.apiKey) {
          secrets.set(baseKeyId, input.apiKey);
        } else if (derivedApiKey && !existingKey && baseKeyId !== derivedSource?.sourceKeyId) {
          secrets.set(baseKeyId, derivedApiKey);
        }
        if (input.secrets) {
          for (const [k, v] of Object.entries(input.secrets)) {
            if (v.trim()) secrets.set(`${baseKeyId}:${k}`, v.trim());
          }
        } else if (canInheritCreds && baseKeyId !== derivedSource?.sourceKeyId) {
          for (const [k, v] of Object.entries(derivedSource.extraSecrets)) {
            if (v.trim() && !secrets.get(`${baseKeyId}:${k}`)) {
              secrets.set(`${baseKeyId}:${k}`, v.trim());
            }
          }
        }
        engine.router.register(driver);
        if (input.makeDefault) engine.router.setDefault(driver.id);
        if (input.attestLocalOnly !== undefined) {
          await refreshOllamaDriversLocality(engine.router).catch(() => false);
        }

        const nextEntry = {
          id: input.id,
          ...(effectiveBaseURL ? { baseURL: effectiveBaseURL } : {}),
          ...(effectiveExtra && Object.keys(effectiveExtra).length > 0 ? { extra: effectiveExtra } : {}),
        };
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({
            ...fresh,
            providers: [...(fresh.providers ?? []).filter(p => p.id !== input.id), nextEntry],
            ...(input.makeDefault || !fresh.defaultProvider ? { defaultProvider: driver.id } : {}),
          }));
        } else {
          // Legacy single-folder workspace: persist to <counselHome>/config.json so it survives restarts (H5).
          const cfg = loadCounselConfig(env);
          const nextProviders = cfg.providers.filter(p => p.id !== input.id);
          nextProviders.push(nextEntry);
          saveCounselConfig(
            {
              ...cfg,
              providers: nextProviders,
              ...(input.makeDefault || !cfg.defaultProvider ? { defaultProvider: driver.id } : {}),
            },
            env,
          );
        }
        return ok({
          id: driver.id,
          locality: driver.capabilities.locality,
          ...(localityReason ? { localityReason } : {}),
        });
      }

      case 'connectors.list':
        return ok(connectors.list());

      case 'connectors.toggle': {
        const { id, enabled } = z.object({ id: z.string(), enabled: z.boolean() }).parse(req.params);
        const updated = connectors.setEnabled(id, enabled);
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({ ...fresh, connectors: { ...fresh.connectors, [id]: enabled } }));
        } else {
          const cfg = loadCounselConfig(env);
          saveCounselConfig({ ...cfg, connectors: connectors.snapshot() }, env);
        }
        return ok(updated);
      }

      case 'connectors.setSecret': {
        const { id, secret } = z
          .object({ id: z.enum(['courtlistener', 'brave', 'tavily', 'exa']), secret: z.string() })
          .parse(req.params);
        const trimmed = secret.trim();
        if (trimmed) secrets.set(id, trimmed);
        else secrets.delete(id);
        if (id === 'courtlistener') {
          connectors.setCourtListenerToken(trimmed || undefined);
        } else if (id === 'brave') {
          connectors.setWebSearchConfig({ braveApiKey: trimmed || undefined });
        } else if (id === 'tavily') {
          connectors.setWebSearchConfig({ tavilyApiKey: trimmed || undefined });
        } else if (id === 'exa') {
          connectors.setWebSearchConfig({ exaApiKey: trimmed || undefined });
        }
        return ok(connectors.list());
      }

      case 'connectors.oauthStart': {
        const input = z
          .object({
            id: z.enum(['google_drive', 'microsoft_365']),
            clientId: z.string().trim().min(1).optional(),
            clientSecret: z.string().trim().min(1).optional(),
            tenant: z.string().trim().min(1).optional(),
          })
          .parse(req.params);
        const envKey = input.id === 'google_drive' ? 'GOOGLE_OAUTH_CLIENT_ID' : 'MICROSOFT_OAUTH_CLIENT_ID';
        const secretEnvKey =
          input.id === 'google_drive' ? 'GOOGLE_OAUTH_CLIENT_SECRET' : 'MICROSOFT_OAUTH_CLIENT_SECRET';
        const clientId = input.clientId ?? secrets.get(`oauth_client:${input.id}`) ?? effectiveEnv[envKey];
        if (!clientId) {
          return fail(
            'missing_client_id',
            `OAuth client ID required for ${input.id} (supply clientId or set ${envKey}).`,
          );
        }
        if (input.clientId) secrets.set(`oauth_client:${input.id}`, input.clientId);
        const clientSecret =
          input.clientSecret ?? secrets.get(`oauth_secret:${input.id}`) ?? effectiveEnv[secretEnvKey];
        if (input.clientSecret) secrets.set(`oauth_secret:${input.id}`, input.clientSecret);
        const tenant = input.tenant ?? 'common';
        const redirectUri = `${getBaseUrl()}/oauth/callback`;
        const { state, codeChallenge } = oauthStates.create(input.id, redirectUri, {
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          ...(input.id === 'microsoft_365' ? { tenant } : {}),
        });
        const cfg =
          input.id === 'google_drive'
            ? googleDriveOAuthConfig(clientId)
            : microsoft365OAuthConfig(clientId, tenant);
        const authorizeUrl = buildOAuthAuthorizeUrl(cfg, { redirectUri, state, codeChallenge });
        return ok({ authorizeUrl, redirectUri, state });
      }

      case 'connectors.disconnect': {
        const { id } = z.object({ id: z.enum(['google_drive', 'microsoft_365']) }).parse(req.params);
        secrets.delete(`oauth:${id}`);
        connectors.setCloudConnected(id, false);
        const list = connectors.list();
        broadcast({ event: 'connector.updated', payload: list });
        return ok(list);
      }

      case 'connectors.cloudList': {
        const input = z
          .object({
            id: z.enum(['google_drive', 'microsoft_365']),
            query: z.string().max(200).optional(),
            limit: z.number().int().min(1).max(50).optional(),
          })
          .parse(req.params);
        if (!connectors.isEnabled(input.id)) {
          return fail('connector_disabled', `Connector "${input.id}" is disabled.`);
        }
        const token = await getValidCloudAccessToken(input.id, secrets, connectors, effectiveEnv);
        const files =
          input.id === 'google_drive'
            ? await listDriveFiles(token, { query: input.query, limit: input.limit })
            : await listOneDriveFiles(token, { query: input.query, limit: input.limit });
        return ok({ files });
      }

      case 'connectors.cloudImport': {
        const input = z
          .object({
            id: z.enum(['google_drive', 'microsoft_365']),
            fileId: z.string().min(1),
            name: z.string().min(1),
            mimeType: z.string().optional(),
            matterId: z.string().min(1),
          })
          .parse(req.params);
        if (!connectors.isEnabled(input.id)) {
          return fail('connector_disabled', `Connector "${input.id}" is disabled.`);
        }
        if (!engine.db.getMatter(input.matterId)) {
          return fail('not_found', `unknown matter: ${input.matterId}`);
        }
        const policy = resolveMatterPolicyLive(
          engine.db,
          engine.workspace,
          input.matterId,
          engine.getWorkspaceLocality(),
        );
        if (policy.locality === 'local_only') {
          return fail('privacy_violation', 'Cloud connectors are paused for Local Only matters.');
        }
        const token = await getValidCloudAccessToken(input.id, secrets, connectors, effectiveEnv);
        let bytes: Uint8Array;
        let finalName = input.name;
        if (input.id === 'google_drive') {
          const dl = await downloadDriveFile(token, input.fileId, input.mimeType ?? 'application/octet-stream');
          bytes = dl.bytes;
          if (dl.exportExtension && !finalName.toLowerCase().endsWith(dl.exportExtension)) {
            finalName += dl.exportExtension;
          }
        } else {
          bytes = await downloadOneDriveFile(token, input.fileId);
        }
        const safeName = sanitizeFilename(finalName);
        let relPath = `matters/${input.matterId}/originals/${safeName}`;
        if (engine.workspace.exists(relPath)) {
          relPath = `matters/${input.matterId}/originals/${Date.now()}-${safeName}`;
        }
        engine.workspace.writeBytesExclusive(relPath, bytes);
        await engine.db.indexFile(engine.workspace, relPath).catch(() => {});
        return ok({ path: relPath, bytes: bytes.byteLength });
      }

      case 'mcp.list':
        return ok(mcpManager.listStatus());

      case 'mcp.add': {
        const rawObj = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;
        const parsed = ExternalMcpServerEntry.parse(rawObj);
        const connectNow = rawObj['connectNow'] !== false;
        const headers = z.record(z.string(), z.string()).optional().parse(rawObj['headers']);
        const envVars = z.record(z.string(), z.string()).optional().parse(rawObj['env']);
        if (headers || envVars) {
          mcpManager.setCredentials(parsed.id, { ...(headers ? { headers } : {}), ...(envVars ? { env: envVars } : {}) });
        }
        let status = await mcpManager.addOrUpdate(parsed);
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({
            ...fresh,
            mcpServers: [...fresh.mcpServers.filter(m => m.id !== parsed.id), parsed],
          }));
        } else {
          const cfg = loadCounselConfig(env);
          saveCounselConfig({ ...cfg, mcpServers: mcpManager.snapshot() }, env);
        }
        // The operator typed this configuration in an authenticated client, which approves exactly this one.
        approveMcpServer(
          engine.workspace.root,
          parsed.id,
          mcpManager.configHash(parsed),
          { locality: parsed.locality, enterpriseApproved: parsed.enterpriseApproved, mutating: parsed.mutating },
          env,
        );
        status = mcpManager.listStatus().find(s => s.id === parsed.id) ?? status;
        if (connectNow && parsed.enabled) {
          try {
            status = await mcpManager.connect(parsed.id);
          } catch {
            status = mcpManager.listStatus().find(s => s.id === parsed.id) ?? status;
          }
        }
        return ok(status);
      }

      case 'mcp.remove': {
        const { id } = z.object({ id: z.string() }).parse(req.params);
        const removed = await mcpManager.remove(id);
        revokeMcpServer(engine.workspace.root, id, env);
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({ ...fresh, mcpServers: fresh.mcpServers.filter(m => m.id !== id) }));
        } else {
          const cfg = loadCounselConfig(env);
          saveCounselConfig({ ...cfg, mcpServers: mcpManager.snapshot() }, env);
        }
        return ok({ removed });
      }

      case 'mcp.toggle': {
        const { id, enabled, connectNow } = z
          .object({ id: z.string(), enabled: z.boolean(), connectNow: z.boolean().optional() })
          .parse(req.params);
        let status = await mcpManager.setEnabled(id, enabled);
        if (vaultState.existsOnDisk) {
          await saveVaultChange(fresh => ({
            ...fresh,
            mcpServers: fresh.mcpServers.map(m => (m.id === id ? { ...m, enabled } : m)),
          }));
        } else {
          const cfg = loadCounselConfig(env);
          saveCounselConfig({ ...cfg, mcpServers: mcpManager.snapshot() }, env);
        }
        if (enabled && connectNow !== false) {
          try {
            status = await mcpManager.connect(id);
          } catch {
            status = mcpManager.listStatus().find(s => s.id === id) ?? status;
          }
        }
        return ok(status);
      }

      case 'mcp.approve': {
        const input = z
          .object({
            id: z.string().min(1),
            /** Hash of the configuration that the operator examined. */
            configHash: z.string().regex(/^[0-9a-f]{64}$/),
            locality: z.enum(['local', 'cloud']).default('cloud'),
            enterpriseApproved: z.boolean().default(false),
            mutating: z.boolean().default(true),
          })
          .parse(req.params);
        const current = mcpManager.listStatus().find(s => s.id === input.id);
        if (!current) return fail('not_found', `unknown external MCP server: ${input.id}`);
        if (current.configHash !== input.configHash) {
          return fail(
            'mcp_config_changed',
            `The configuration of MCP server "${input.id}" changed after you examined it. Examine it again before you approve it.`,
          );
        }
        const { locality, enterpriseApproved, mutating } = input;
        approveMcpServer(
          engine.workspace.root,
          input.id,
          input.configHash,
          { locality, enterpriseApproved, mutating },
          env,
        );
        if (current.enabled) await mcpManager.connect(input.id).catch(() => {});
        return ok(mcpManager.listStatus().find(s => s.id === input.id));
      }

      case 'mcp.revoke': {
        const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
        const revoked = revokeMcpServer(engine.workspace.root, id, env);
        await mcpManager.disconnect(id);
        return ok({ revoked, status: mcpManager.listStatus().find(s => s.id === id) ?? null });
      }

      case 'mcp.reconnect': {
        const { id } = z.object({ id: z.string() }).parse(req.params);
        let status: ReturnType<ExternalMcpManager['listStatus']>[number];
        try {
          status = await mcpManager.connect(id);
        } catch {
          status = mcpManager.listStatus().find(s => s.id === id)!;
        }
        return ok(status);
      }

      case 'docket.sweep': {
        const { windowDays } = z.object({ windowDays: z.number().int().min(1).max(365).optional() }).parse(req.params ?? {});
        return ok(engine.docket(windowDays ?? 60));
      }

      case 'documents.extract': {
        const { path } = z.object({ path: z.string() }).parse(req.params);
        const bytes = engine.workspace.readBytes(path);
        const ext = extname(path).slice(1).toLowerCase();
        if (isImageName(path)) return ok(extractImage(Buffer.from(bytes), path));
        if (WorkspaceStore.isTextFile(path)) {
          const text = new TextDecoder('utf-8').decode(bytes);
          return ok({
            body: text,
            textStatus: text.trim() ? 'ready' : 'unavailable',
            mediaType: ext === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
            extraction: { parser: 'plain-text', notes: [], sections: [] },
          });
        }
        return ok(await extractDocument(bytes, ext));
      }

      case 'documents.check': {
        const { path } = z.object({ path: z.string() }).parse(req.params);
        const bytes = engine.workspace.readBytes(path);
        const ext = extname(path).slice(1).toLowerCase();
        if (ext === 'pdf') {
          // Extract PDF text first so we never run text QA over raw PDF binary (H3).
          const extracted = await extractDocument(bytes, 'pdf');
          if (!extracted.body) {
            return fail('pdf_unreadable', 'This PDF contains no extractable text for mechanical QA.');
          }
          return ok(checkText(extracted.body, 'text', path));
        }
        const fmt = detectFormat(path);
        const report =
          fmt === 'docx'
            ? checkDocx(openDocx(bytes), path)
            : checkText(new TextDecoder('utf-8').decode(bytes), fmt, path);
        return ok(report);
      }

      case 'documents.brackets': {
        const { path } = z.object({ path: z.string() }).parse(req.params);
        const { normalized } = engine.workspace.resolveSafe(path);
        const lower = normalized.toLowerCase();
        if (lower.endsWith('.docx')) {
          return ok(scanDocxBrackets(openDocx(engine.workspace.readBytes(normalized)), normalized));
        }
        if (WorkspaceStore.isTextFile(normalized)) {
          return ok(scanTextBrackets(engine.workspace.readText(normalized), normalized, lower.endsWith('.md')));
        }
        return ok({ path: normalized, count: 0, items: [] });
      }

      case 'documents.restraint': {
        const { path } = z.object({ path: z.string() }).parse(req.params);
        const { normalized } = engine.workspace.resolveSafe(path);
        return ok(analyzeRedlineRestraint(openDocx(engine.workspace.readBytes(normalized)), normalized));
      }

      case 'documents.executionPackage': {
        const input = z
          .object({
            original: z.string().min(1),
            items: z.array(
              z.object({
                current: z.string(),
                proposed: z.string(),
                comment: z.string().nullable().optional(),
                match: z.record(z.string(), z.unknown()).nullable().optional(),
              }),
            ),
            externalBaseName: z.string().optional(),
            author: z.string().default('Counsel OS'),
            disengagementRef: z.string().trim().min(1).max(160).optional(),
          })
          .parse(req.params);
        const normalizedOrig = engine.workspace.resolveSafe(input.original).normalized;
        const info = engine.workspace.classifyPath(normalizedOrig);
        if (info.kind !== 'matter' || !info.matterId || !normalizedOrig.toLowerCase().endsWith('.docx')) {
          return fail('invalid_path', 'Execution package requires a .docx document inside matters/<id>/.');
        }
        const origBytes = engine.workspace.readBytes(normalizedOrig);
        const pkgRes = buildExecutionPackage(origBytes, input.items, {
          originalPath: normalizedOrig,
          author: input.author,
          externalBaseName: input.externalBaseName,
        });
        const addPairSuffix = (name: string, n: number): string => {
          if (n <= 1) return name;
          const dot = name.lastIndexOf('.');
          return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
        };
        let suffixNum = 1;
        let redlinePath = '';
        let cleanPath = '';
        while (suffixNum < 200) {
          const candR = `matters/${info.matterId}/${addPairSuffix(pkgRes.redlineFileName, suffixNum)}`;
          const candC = `matters/${info.matterId}/${addPairSuffix(pkgRes.cleanFileName, suffixNum)}`;
          if (!engine.workspace.exists(candR) && !engine.workspace.exists(candC)) {
            redlinePath = candR;
            cleanPath = candC;
            break;
          }
          suffixNum += 1;
        }
        if (!redlinePath || !cleanPath) {
          return fail('conflict', 'Could not allocate unique paired filenames for execution package.');
        }
        engine.workspace.writeBytesExclusive(redlinePath, pkgRes.redlineBytes);
        try {
          engine.workspace.writeBytesExclusive(cleanPath, pkgRes.cleanBytes);
        } catch (err) {
          try {
            unlinkSync(engine.workspace.resolveSafe(redlinePath).abs);
          } catch {
            /* ignore */
          }
          throw err;
        }
        try {
          recordGeneratedRedlineSnapshot(engine.workspace, redlinePath, pkgRes.redlineBytes, {
            matterId: info.matterId,
            basePath: normalizedOrig,
          });
        } catch {
          /* non-fatal */
        }
        let provenanceWarning: string | undefined;
        try {
          const effectiveLocality = resolveMatterPolicyLive(
            engine.db,
            engine.workspace,
            info.matterId,
            engine.getWorkspaceLocality(),
          ).locality;
          const qaErrs = pkgRes.qa.findings.filter(f => f.severity === 'error').length;
          const actor = vaultActorRef();
          recordProvenanceReceipt(engine.workspace, {
            matterId: info.matterId,
            artifactPath: redlinePath,
            artifactKind: 'docx-redline',
            artifactBytes: pkgRes.redlineBytes,
            sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
            tool: 'documents.executionPackage',
            author: input.author,
            actor,
            ...(input.disengagementRef ? { disengagementRef: input.disengagementRef } : {}),
            matterLocality: effectiveLocality,
            gates: {
              appliedEdits: pkgRes.applied,
              skippedEdits: pkgRes.skipped.length,
              openBrackets: pkgRes.brackets.count,
              qaErrors: qaErrs,
              readyToSign: pkgRes.readyToSign,
            },
          });
          recordProvenanceReceipt(engine.workspace, {
            matterId: info.matterId,
            artifactPath: cleanPath,
            artifactKind: 'docx-clean',
            artifactBytes: pkgRes.cleanBytes,
            sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
            tool: 'documents.executionPackage',
            author: input.author,
            actor,
            ...(input.disengagementRef ? { disengagementRef: input.disengagementRef } : {}),
            matterLocality: effectiveLocality,
            gates: {
              appliedEdits: pkgRes.applied,
              skippedEdits: pkgRes.skipped.length,
              openBrackets: pkgRes.brackets.count,
              qaErrors: qaErrs,
              cleanCommentsStripped: pkgRes.cleanCommentsCount === 0,
              readyToSign: pkgRes.readyToSign,
            },
          });
        } catch (err) {
          provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
        }
        await engine.db.indexFile(engine.workspace, redlinePath).catch(() => {});
        await engine.db.indexFile(engine.workspace, cleanPath).catch(() => {});
        return ok({
          redlinePath,
          cleanPath,
          applied: pkgRes.applied,
          skipped: pkgRes.skipped,
          redlineCommentsCount: pkgRes.redlineCommentsCount,
          cleanCommentsCount: pkgRes.cleanCommentsCount,
          readyToSign: pkgRes.readyToSign,
          brackets: pkgRes.brackets,
          qa: pkgRes.qa,
          ...(provenanceWarning ? { provenanceWarning } : {}),
        });
      }

      case 'documents.exportBrief': {
        const input = z
          .object({
            matterId: z.string().min(1),
            brief: ClientDecisionBrief,
          })
          .parse(req.params);
        if (input.matterId === '.' || input.matterId === '..' || /[/\\]/.test(input.matterId)) {
          return fail('invalid_matter', 'Invalid matter ID.');
        }
        const matter = engine.db.getMatter(input.matterId);
        if (!matter) {
          return fail('not_found', `Matter not found: ${input.matterId}`);
        }
        const pdfBytes = renderClientBriefPdf(input.brief);
        const baseName = briefFileName(input.brief.title);
        const addSuffix = (name: string, n: number): string => {
          if (n <= 1) return name;
          const dot = name.lastIndexOf('.');
          return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
        };
        let targetPath = '';
        for (let n = 1; n < 200; n++) {
          const cand = `matters/${matter.id}/${addSuffix(baseName, n)}`;
          if (!engine.workspace.exists(cand)) {
            targetPath = cand;
            break;
          }
        }
        if (!targetPath) {
          return fail('conflict', 'Could not allocate unique PDF filename.');
        }
        engine.workspace.writeBytesExclusive(targetPath, pdfBytes);
        let provenanceWarning: string | undefined;
        try {
          const effectiveLocality = resolveMatterPolicyLive(
            engine.db,
            engine.workspace,
            matter.id,
            engine.getWorkspaceLocality(),
          ).locality;
          recordProvenanceReceipt(engine.workspace, {
            matterId: matter.id,
            artifactPath: targetPath,
            artifactKind: 'brief',
            artifactBytes: pdfBytes,
            tool: 'documents.exportBrief',
            actor: vaultActorRef(),
            matterLocality: effectiveLocality,
          });
        } catch (err) {
          provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
        }
        await engine.db.indexFile(engine.workspace, targetPath).catch(() => {});
        return ok({
          path: targetPath,
          fileName: targetPath.split('/').pop() ?? baseName,
          bytes: pdfBytes.byteLength,
          ...(provenanceWarning ? { provenanceWarning } : {}),
        });
      }

      case 'documents.dealsetCheck': {
        const { paths } = z.object({ paths: z.array(z.string().min(1)).min(2).max(12) }).parse(req.params);
        const inputs: Array<{ path: string; bytes: Uint8Array }> = [];
        let matterId: string | null = null;
        const seen = new Set<string>();
        for (const raw of paths) {
          const { abs, normalized } = engine.workspace.resolveSafe(raw);
          const info = engine.workspace.classifyPath(normalized);
          if (info.kind !== 'matter' || !info.matterId) {
            return fail('invalid_path', `Deal Set Cross-Check requires documents inside matters/<id>/ ("${raw}").`);
          }
          if (matterId && info.matterId.normalize('NFKC').toLowerCase() !== matterId.normalize('NFKC').toLowerCase()) {
            return fail('cross_matter', 'All documents in a Deal Set Cross-Check must belong to the same matter.');
          }
          matterId = info.matterId;
          if (!engine.workspace.exists(normalized) || !statSync(abs).isFile()) {
            return fail('not_found', `Document not found or is a directory: "${raw}".`);
          }
          if (!seen.has(normalized.toLowerCase())) {
            seen.add(normalized.toLowerCase());
            inputs.push({ path: normalized, bytes: engine.workspace.readBytes(normalized) });
          }
        }
        if (inputs.length < 2) {
          return fail('invalid_input', 'Provide at least 2 distinct documents to cross-check.');
        }
        return ok(await analyzeDealSet(inputs));
      }

      case 'documents.provenance': {
        const input = z
          .object({ matterId: z.string().min(1), artifactPath: z.string().optional() })
          .parse(req.params);
        if (input.matterId === '.' || input.matterId === '..' || /[/\\]/.test(input.matterId)) {
          return fail('invalid_matter', 'Invalid matter ID.');
        }
        return ok(verifyMatterProvenance(engine.workspace, input.matterId, input.artifactPath));
      }

      case 'ledger.list': {
        const input = z.object({ matterId: z.string().min(1).optional() }).parse(req.params ?? {});
        if (input.matterId) {
          const { ledger, parseError } = readMatterLedger(engine.workspace, input.matterId);
          return ok({
            contracts: ledger.contracts,
            totalPermittedContracts: ledger.contracts.length,
            excludedMattersCount: 0,
            ...(parseError ? { malformedLedgers: [{ matterId: input.matterId, path: `matters/${input.matterId}/obligations.json`, error: parseError }] } : { malformedLedgers: [] }),
          });
        }
        const res = queryPortfolio(engine.workspace);
        return ok(res);
      }

      case 'ledger.query': {
        const input = z
          .object({
            counterparty: z.string().optional(),
            documentType: ContractDocumentType.optional(),
            autoRenew: z.boolean().optional(),
            governingLaw: z.string().optional(),
            keyword: z.string().optional(),
            obligationStatus: ObligationStatus.optional(),
            dueWithinDays: z.number().int().min(0).max(3650).optional(),
          })
          .parse(req.params ?? {});
        return ok(queryPortfolio(engine.workspace, input));
      }

      case 'ledger.record': {
        const input = z
          .object({
            matterId: z.string().min(1),
            id: z.string().optional(),
            title: z.string().min(1).max(200),
            counterparty: z.string().min(1).max(200),
            documentType: ContractDocumentType.optional(),
            status: ContractStatus.optional(),
            executedPath: z.string().optional(),
            effectiveDate: z.string().optional(),
            expirationDate: z.string().optional(),
            autoRenew: z.boolean().optional(),
            renewalNoticeDays: z.number().int().min(0).max(730).optional(),
            renewalNoticeDeadline: z.string().optional(),
            liabilityCap: z.string().max(400).optional(),
            governingLaw: z.string().max(160).optional(),
            indemnitySummary: z.string().max(500).optional(),
            paymentTerms: z.string().max(300).optional(),
            specialCommitments: z.array(z.string().max(300)).max(30).optional(),
            obligations: z
              .array(
                z.object({
                  id: z.string().optional(),
                  description: z.string().min(1).max(600),
                  dueDate: z.string().optional(),
                  recurring: z.enum(['one_time', 'monthly', 'quarterly', 'annually']).optional(),
                  owner: ObligationOwner.optional(),
                  category: ObligationCategory.optional(),
                  status: ObligationStatus.optional(),
                  clauseRef: z.string().max(120).optional(),
                }),
              )
              .max(100)
              .optional(),
          })
          .parse(req.params);
        if (!engine.db.getMatter(input.matterId)) {
          return fail('not_found', `Matter not found: ${input.matterId}`);
        }
        const { matterId, ...contractInput } = input;
        const { record, path, warnings, updatedExisting } = recordExecutedContract(engine.workspace, matterId, contractInput);
        await engine.db.indexFile(engine.workspace, path).catch(() => {});
        broadcast({ event: 'ledger.updated', payload: { matterId } });
        return ok({ record, path, warnings, updatedExisting });
      }

      case 'ledger.updateObligation': {
        const input = z
          .object({
            matterId: z.string().min(1),
            contractId: z.string().min(1),
            obligationId: z.string().min(1),
            status: ObligationStatus,
          })
          .parse(req.params);
        const { contract, rolledForwardTo } = updateObligationStatus(
          engine.workspace,
          input.matterId,
          input.contractId,
          input.obligationId,
          input.status,
        );
        // L3: Reindex ledger file so workspace_search reflects updated obligation status immediately!
        await engine.db.indexFile(engine.workspace, ledgerPathForMatter(input.matterId)).catch(() => {});
        broadcast({ event: 'ledger.updated', payload: { matterId: input.matterId } });
        return ok({ contract, ...(rolledForwardTo ? { rolledForwardTo } : {}) });
      }

      case 'ledger.updateContractStatus': {
        const input = z
          .object({
            matterId: z.string().min(1),
            contractId: z.string().min(1),
            status: ContractStatus,
          })
          .parse(req.params);
        const contract = updateContractStatus(engine.workspace, input.matterId, input.contractId, input.status);
        await engine.db.indexFile(engine.workspace, ledgerPathForMatter(input.matterId)).catch(() => {});
        broadcast({ event: 'ledger.updated', payload: { matterId: input.matterId } });
        return ok({ contract });
      }

      case 'documents.redline': {
        const input = z
          .object({
            original: z.string(),
            items: z.array(
              z.object({
                current: z.string(),
                proposed: z.string(),
                comment: z.string().nullable().optional(),
                author: z.string().optional(),
              }),
            ),
            track: z.boolean().default(true),
            author: z.string().default('Counsel OS'),
            disengagementRef: z.string().trim().min(1).max(160).optional(),
          })
          .parse(req.params);
        const origBytes = engine.workspace.readBytes(input.original);
        const normalizedOrig = engine.workspace.resolveSafe(input.original).normalized;
        const pkg = openDocx(origBytes);
        const res = applyRedlines(pkg, input.items, { track: input.track, defaultAuthor: input.author });
        if (res.applied.length === 0) return fail('no_edits', `No edits applied (${res.skipped.length} skipped).`);
        const baseOut = redlineOutputName(input.original, new Date());
        let finalPath = baseOut;
        if (engine.workspace.exists(finalPath)) {
          finalPath = `${dirname(finalPath)}/${randomUUID().slice(0, 6)}-${finalPath.split('/').pop()}`;
        }
        const outBytes = pkg.save();
        engine.workspace.writeBytesExclusive(finalPath, outBytes);
        const info = engine.workspace.classifyPath(finalPath);
        if (input.track && info.matterId) {
          recordGeneratedRedlineSnapshot(engine.workspace, finalPath, outBytes, {
            matterId: info.matterId,
            basePath: normalizedOrig,
          });
        }
        let provenanceWarning: string | undefined;
        if (info.matterId) {
          try {
            const effectiveLocality = resolveMatterPolicyLive(
              engine.db,
              engine.workspace,
              info.matterId,
              engine.getWorkspaceLocality(),
            ).locality;
            recordProvenanceReceipt(engine.workspace, {
              matterId: info.matterId,
              artifactPath: finalPath,
              artifactKind: input.track ? 'docx-redline' : 'docx-clean',
              artifactBytes: outBytes,
              sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
              tool: 'documents.redline',
              author: input.author,
              actor: vaultActorRef(),
              ...(input.disengagementRef ? { disengagementRef: input.disengagementRef } : {}),
              matterLocality: effectiveLocality,
              gates: { appliedEdits: res.applied.length, skippedEdits: res.skipped.length },
            });
          } catch (err) {
            provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        await engine.db.indexFile(engine.workspace, finalPath);
        return ok({
          output: finalPath,
          applied: res.applied.length,
          skipped: res.skipped.length,
          ...(provenanceWarning ? { provenanceWarning } : {}),
        });
      }

      case 'documents.compare': {
        const input = z
          .object({ original: z.string(), revised: z.string(), author: z.string().default('Counsel OS') })
          .parse(req.params);
        const origBytes = engine.workspace.readBytes(input.original);
        const revBytes = engine.workspace.readBytes(input.revised);
        const pkg = openDocx(origBytes);
        const res = compareDocuments(pkg, openDocx(revBytes), { author: input.author });
        const baseOut = compareOutputName(input.original, new Date());
        let finalPath = baseOut;
        if (engine.workspace.exists(finalPath)) {
          finalPath = `${dirname(finalPath)}/${randomUUID().slice(0, 6)}-${finalPath.split('/').pop()}`;
        }
        const outBytes = pkg.save();
        engine.workspace.writeBytesExclusive(finalPath, outBytes);
        let provenanceWarning: string | undefined;
        const info = engine.workspace.classifyPath(finalPath);
        if (info.matterId) {
          try {
            const effectiveLocality = resolveMatterPolicyLive(
              engine.db,
              engine.workspace,
              info.matterId,
              engine.getWorkspaceLocality(),
            ).locality;
            recordProvenanceReceipt(engine.workspace, {
              matterId: info.matterId,
              artifactPath: finalPath,
              artifactKind: 'docx-compare',
              artifactBytes: outBytes,
              sourceInputs: [
                { path: engine.workspace.resolveSafe(input.original).normalized, bytes: origBytes },
                { path: engine.workspace.resolveSafe(input.revised).normalized, bytes: revBytes },
              ],
              tool: 'documents.compare',
              author: input.author,
              actor: vaultActorRef(),
              matterLocality: effectiveLocality,
            });
          } catch (err) {
            provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        await engine.db.indexFile(engine.workspace, finalPath);
        return ok({
          output: finalPath,
          paragraphs: res.paragraphs,
          ...(provenanceWarning ? { provenanceWarning } : {}),
        });
      }

      case 'documents.diffRounds': {
        const input = z.object({ ours: z.string(), theirs: z.string(), base: z.string().optional() }).parse(req.params);
        return ok(
          diffRounds({
            ours: openDocx(engine.workspace.readBytes(input.ours)),
            theirs: openDocx(engine.workspace.readBytes(input.theirs)),
            base: input.base ? openDocx(engine.workspace.readBytes(input.base)) : null,
            names: { ours: input.ours, theirs: input.theirs, base: input.base ?? null },
          }),
        );
      }

      case 'playbook.importCreate': {
        const input = z
          .object({ defaultKeepLocalOnly: z.boolean().optional() })
          .parse(req.params ?? {});
        let hasLocalProvider = engine.router.list().some(d => d.capabilities.locality === 'local');
        if (
          !hasLocalProvider &&
          engine.router
            .list()
            .some(
              d =>
                d instanceof DirectDriver &&
                (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
            )
        ) {
          const changed = await refreshOllamaDriversLocality(engine.router).catch(() => false);
          if (changed) {
            broadcast({ event: 'providers.updated', payload: { defaultProviderId: engine.router.getDefaultId() } });
            hasLocalProvider = engine.router.list().some(d => d.capabilities.locality === 'local');
          }
        }
        const defaultKeepLocalOnly =
          input.defaultKeepLocalOnly ??
          (hasLocalProvider || engine.getWorkspaceLocality() === 'local_only');
        return ok(
          createPlaybookImportSession({
            workspace: engine.workspace,
            db: engine.db,
            workspaceLocality: engine.getWorkspaceLocality(),
            defaultKeepLocalOnly,
          }),
        );
      }

      case 'playbook.importGet': {
        const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(req.params);
        return ok(
          getPlaybookImportSession({
            workspace: engine.workspace,
            db: engine.db,
            sessionId,
            workspaceLocality: engine.getWorkspaceLocality(),
          }),
        );
      }

      case 'playbook.importAddWorkspaceFile': {
        const input = z
          .object({ sessionId: z.string().min(1), workspacePath: z.string().min(1) })
          .parse(req.params);
        return ok(
          addWorkspaceDocxToSession({
            workspace: engine.workspace,
            db: engine.db,
            sessionId: input.sessionId,
            workspacePath: input.workspacePath,
            workspaceLocality: engine.getWorkspaceLocality(),
          }),
        );
      }

      case 'playbook.importLoadSample': {
        const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(req.params);
        return ok(
          loadSampleRedlinesIntoSession({
            workspace: engine.workspace,
            db: engine.db,
            sessionId,
            workspaceLocality: engine.getWorkspaceLocality(),
          }),
        );
      }

      case 'playbook.importRemoveFile': {
        const input = z
          .object({ sessionId: z.string().min(1), fileId: z.string().min(1) })
          .parse(req.params);
        return ok(
          removeFileFromPlaybookSession({
            workspace: engine.workspace,
            db: engine.db,
            sessionId: input.sessionId,
            fileId: input.fileId,
            workspaceLocality: engine.getWorkspaceLocality(),
          }),
        );
      }

      case 'playbook.importStart': {
        const input = z
          .object({
            sessionId: z.string().min(1),
            config: PlaybookImportConfig.partial().default({}),
          })
          .parse(req.params);
        if (activePlaybookImports.has(input.sessionId)) {
          return fail('already_running', 'Playbook extraction is already running for this session.');
        }

        // Synchronous pre-flight validation & fail-closed locality check so privacy errors return immediately
        const current = getPlaybookImportSession({
          workspace: engine.workspace,
          db: engine.db,
          sessionId: input.sessionId,
          workspaceLocality: engine.getWorkspaceLocality(),
        });
        if (current.files.length === 0) {
          return fail('bad_request', 'Upload or select at least one redlined .docx file first.');
        }
        const hasRedlines = current.files.some(f => f.changedParagraphs > 0 || f.commentCount > 0);
        if (!hasRedlines) {
          return fail('bad_request', 'None of the supplied .docx files contain tracked changes or margin comments.');
        }
        const ourAuthors = input.config.ourAuthors ?? current.config.ourAuthors;
        const includeAllAuthors = input.config.includeAllAuthors ?? current.config.includeAllAuthors;
        if (!includeAllAuthors && ourAuthors.length === 0) {
          return fail(
            'bad_request',
            'Select at least one Word author representing your team, or explicitly toggle "Include all authors".',
          );
        }
        const keepLocal = input.config.keepLocalOnly ?? current.config.keepLocalOnly;
        const preflightLocality: MatterLocality = keepLocal ? 'local_only' : current.effectiveLocality;
        const providerId = input.config.providerId ?? current.config.providerId;
        let preflightRoute;
        try {
          preflightRoute = engine.router.route({
            requestedId: providerId,
            locality: preflightLocality,
            task: 'extract',
          });
        } catch (routeErr) {
          // M2/late-start Ollama: re-inspect live Ollama / custom loopback drivers before refusing.
          const hasRefreshable = engine.router
            .list()
            .some(
              d =>
                d instanceof DirectDriver &&
                (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
            );
          if (routeErr instanceof PrivacyViolationError && hasRefreshable) {
            const changed = await refreshOllamaDriversLocality(engine.router).catch(() => false);
            if (changed) {
              broadcast({ event: 'providers.updated', payload: { defaultProviderId: engine.router.getDefaultId() } });
              preflightRoute = engine.router.route({
                requestedId: providerId,
                locality: preflightLocality,
                task: 'extract',
              });
            } else {
              throw routeErr;
            }
          } else {
            throw routeErr;
          }
        }

        try {
          await verifyDriverLocality(preflightRoute.driver, preflightLocality);
        } catch (verifyErr) {
          if (verifyErr instanceof PrivacyViolationError && preflightRoute.driver instanceof DirectDriver) {
            engine.router.register(preflightRoute.driver.withVerifiedLocality('cloud'));
            broadcast({ event: 'providers.updated', payload: { defaultProviderId: engine.router.getDefaultId() } });
          }
          throw verifyErr;
        }

        const ac = new AbortController();
        activePlaybookImports.set(input.sessionId, ac);

        void (async () => {
          try {
            const session = await runPlaybookExtraction({
              workspace: engine.workspace,
              db: engine.db,
              router: engine.router,
              sessionId: input.sessionId,
              config: input.config,
              workspaceLocality: () => engine.getWorkspaceLocality(),
              signal: ac.signal,
              onProgress: progress => {
                broadcast({ event: 'playbook.import.progress', payload: progress });
              },
            });
            broadcast({ event: 'playbook.import.finished', payload: { sessionId: input.sessionId, session } });
          } catch (err) {
            let latestSession = null;
            try {
              latestSession = getPlaybookImportSession({
                workspace: engine.workspace,
                db: engine.db,
                sessionId: input.sessionId,
                workspaceLocality: engine.getWorkspaceLocality(),
              });
            } catch {
              /* session may have been discarded */
            }
            broadcast({
              event: 'playbook.import.finished',
              payload: {
                sessionId: input.sessionId,
                session: latestSession,
                error: err instanceof Error ? err.message : String(err),
              },
            });
          } finally {
            if (activePlaybookImports.get(input.sessionId) === ac) {
              activePlaybookImports.delete(input.sessionId);
            }
          }
        })();

        return ok({
          started: true,
          sessionId: input.sessionId,
          providerId: preflightRoute.driver.id,
          effectiveLocality: preflightLocality,
        });
      }

      case 'playbook.importCancel': {
        const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(req.params);
        const ac = activePlaybookImports.get(sessionId);
        if (!ac) return ok({ cancelled: false });
        ac.abort(new Error('playbook extraction cancelled by user'));
        return ok({ cancelled: true });
      }

      case 'playbook.importCreateSlip': {
        const input = z
          .object({
            sessionId: z.string().min(1),
            candidates: z.array(PlaybookEditableCandidate).min(1).max(25),
            localityResolution: PlaybookLocalityResolution.default('standard'),
            acknowledgeLeakWarnings: z.boolean().optional(),
            targetMode: z.enum(['practice', 'library']).default('practice'),
            librarySlug: z.string().max(80).optional(),
            saveToBenchmarks: z.boolean().default(false),
            includeDraftingVoiceNote: z.boolean().default(false),
            draftingVoiceNote: z.string().max(600).optional(),
          })
          .parse(req.params);
        const res = await createPlaybookImportSlip({
          workspace: engine.workspace,
          db: engine.db,
          sessionId: input.sessionId,
          candidates: input.candidates,
          localityResolution: input.localityResolution,
          acknowledgeLeakWarnings: input.acknowledgeLeakWarnings,
          targetMode: input.targetMode,
          librarySlug: input.librarySlug,
          saveToBenchmarks: input.saveToBenchmarks,
          includeDraftingVoiceNote: input.includeDraftingVoiceNote,
          draftingVoiceNote: input.draftingVoiceNote,
          workspaceLocality: engine.getWorkspaceLocality(),
        });
        broadcast({ event: 'approval.created', payload: res.approval });
        if (res.benchmarksAdded > 0) {
          const suite = loadEvalSuite(engine.workspace).suite;
          if (suite) broadcastSuite(suite);
        }
        return ok(res);
      }

      case 'playbook.importDiscard': {
        const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(req.params);
        const discarded = discardPlaybookImportSession(engine.workspace, sessionId);
        const ac = activePlaybookImports.get(sessionId);
        if (ac) {
          ac.abort(new Error('playbook import session discarded'));
          activePlaybookImports.delete(sessionId);
        }
        return ok({ discarded });
      }

      case 'kernel.actors': {
        const input = z
          .object({
            kind: ActorKind.optional(),
            jurisdiction: z.string().optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        let defaultActor = kernel.getActor(vaultActorRef().id);
        let warning: string | undefined;
        try {
          defaultActor = kernel.ensureVaultActor(vaultState.manifest);
        } catch (err) {
          warning = err instanceof Error ? err.message : String(err);
        }
        return ok({
          defaultActor,
          actors: kernel.listActors({ kind: input.kind, jurisdiction: input.jurisdiction }),
          malformedFiles: kernel.getMalformedFiles(),
          ...(warning ? { warning } : {}),
        });
      }

      case 'kernel.facts': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            epistemicStatus: EpistemicStatus.optional(),
            privilegeTag: z.string().optional(),
            legalHold: z.boolean().optional(),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        return ok({
          facts: kernel.listFacts({
            matterId: input.matterId,
            epistemicStatus: input.epistemicStatus,
            privilegeTag: input.privilegeTag,
            legalHold: input.legalHold,
            limit: input.limit,
          }),
          malformedFiles: kernel.getMalformedFiles(),
        });
      }

      case 'kernel.norms': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            jurisdiction: z.string().optional(),
            hierarchy: NormHierarchy.optional(),
            verificationStatus: NormVerificationStatus.optional(),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        return ok({
          norms: kernel.listNorms({
            matterId: input.matterId,
            jurisdiction: input.jurisdiction,
            hierarchy: input.hierarchy,
            verificationStatus: input.verificationStatus,
            limit: input.limit,
          }),
          malformedFiles: kernel.getMalformedFiles(),
        });
      }

      case 'kernel.positions': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            relation: PositionRelation.optional(),
            subjectActorId: z.string().optional(),
            status: PositionStatus.optional(),
            severity: PositionSeverity.optional(),
            includeLedgerAdapters: z.boolean().default(true),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        const stored = kernel.listPositions({
          matterId: input.matterId,
          relation: input.relation,
          subjectActorId: input.subjectActorId,
          status: input.status,
          severity: input.severity,
        });
        const merged = new Map(stored.map(p => [p.id, p]));
        const malformedFiles = [...kernel.getMalformedFiles()];
        if (input.includeLedgerAdapters) {
          const actor = vaultActorRef();
          if (input.matterId) {
            const adapted = adaptMatterLedgerToPrimitives(engine.workspace, input.matterId, {
              principalActorId: actor.id,
              principalName: actor.name,
            });
            if (adapted.parseError) {
              malformedFiles.push({
                path: ledgerPathForMatter(input.matterId),
                error: adapted.parseError,
              });
            }
            for (const p of adapted.positions) {
              if (input.relation && p.relation !== input.relation) continue;
              if (input.subjectActorId && p.subjectActorId !== input.subjectActorId) continue;
              if (input.status && p.status !== input.status) continue;
              if (input.severity && p.severity !== input.severity) continue;
              if (!merged.has(p.id)) merged.set(p.id, p);
            }
          } else {
            const adapted = adaptPortfolioLedgerToPrimitives(engine.workspace, {
              principalActorId: actor.id,
              principalName: actor.name,
            });
            for (const ml of adapted.malformedLedgers) {
              malformedFiles.push({ path: ml.path, error: ml.error });
            }
            for (const p of adapted.positions) {
              if (input.relation && p.relation !== input.relation) continue;
              if (input.subjectActorId && p.subjectActorId !== input.subjectActorId) continue;
              if (input.status && p.status !== input.status) continue;
              if (input.severity && p.severity !== input.severity) continue;
              if (!merged.has(p.id)) merged.set(p.id, p);
            }
          }
        }
        const positions = [...merged.values()];
        return ok({
          positions: input.limit ? positions.slice(0, input.limit) : positions,
          malformedFiles,
        });
      }

      case 'kernel.clocks': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            consequenceSeverity: ClockConsequenceSeverity.optional(),
            status: ClockStatus.optional(),
            includeDocketAdapters: z.boolean().default(true),
            windowDays: z.number().int().min(1).max(3650).default(60),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        const stored = kernel.listClocks({
          matterId: input.matterId,
          consequenceSeverity: input.consequenceSeverity,
          status: input.status,
        });
        const merged = new Map(stored.map(c => [c.id, c]));
        let malformedCount = 0;
        if (input.includeDocketAdapters) {
          const swept = sweepDocketAsClocks(engine.workspace, { windowDays: input.windowDays });
          malformedCount = swept.malformedCount;
          for (const c of swept.clocks) {
            if (input.matterId && c.matterId?.toLowerCase() !== input.matterId.toLowerCase()) continue;
            if (input.consequenceSeverity && c.consequenceSeverity !== input.consequenceSeverity) continue;
            if (input.status && c.status !== input.status) continue;
            if (!merged.has(c.id)) merged.set(c.id, c);
          }
        }
        const clocks = [...merged.values()].sort((a, b) =>
          a.computedDeadline.localeCompare(b.computedDeadline) || a.id.localeCompare(b.id),
        );
        return ok({
          clocks: input.limit ? clocks.slice(0, input.limit) : clocks,
          malformedCount,
          malformedFiles: kernel.getMalformedFiles(),
        });
      }

      case 'kernel.acts': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            kind: z.string().optional(),
            status: ActStatus.optional(),
            executedByActorId: z.string().optional(),
            includeProvenanceAdapters: z.boolean().default(true),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        const stored = kernel.listActs({
          matterId: input.matterId,
          kind: input.kind,
          status: input.status,
          executedByActorId: input.executedByActorId,
        });
        const merged = new Map(stored.map(a => [a.id, a]));
        const malformedFiles = [...kernel.getMalformedFiles()];
        if (input.includeProvenanceAdapters) {
          const matterIds = input.matterId
            ? [input.matterId]
            : kernel
                .listMatterPolicies({ db: engine.db, workspaceLocality: engine.getWorkspaceLocality() })
                .map(p => p.matterId);
          for (const mid of matterIds) {
            const adapted = adaptMatterProvenanceToActs(engine.workspace, mid);
            if (adapted.parseError) {
              malformedFiles.push({ path: adapted.provenancePath, error: adapted.parseError });
            }
            for (const a of adapted.acts) {
              if (input.kind && a.kind !== input.kind) continue;
              if (input.status && a.status !== input.status) continue;
              if (input.executedByActorId && a.executedByActorId !== input.executedByActorId) continue;
              if (!merged.has(a.id)) merged.set(a.id, a);
            }
          }
        }
        const acts = [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return ok({
          acts: input.limit ? acts.slice(0, input.limit) : acts,
          malformedFiles,
        });
      }

      case 'kernel.matterPolicy': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
          })
          .parse(req.params ?? {});
        if (input.matterId) {
          return ok(
            kernel.matterPolicy(input.matterId, {
              db: engine.db,
              workspaceLocality: engine.getWorkspaceLocality(),
            }),
          );
        }
        return ok({
          policies: kernel.listMatterPolicies({
            db: engine.db,
            workspaceLocality: engine.getWorkspaceLocality(),
          }),
        });
      }

      case 'kernel.judgments': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            taskClass: z.string().optional(),
            outcome: JudgmentOutcome.optional(),
            autonomyLevel: DisengagementAutonomyLevel.optional(),
            decidedByActorId: z.string().optional(),
            disengagementCategory: DisengagementCategory.optional(),
            days: z.number().min(0).max(3650).optional(),
            from: z.string().optional(),
            to: z.string().optional(),
            asOf: z.string().optional(),
            limit: z.number().int().min(1).max(500).optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        return ok({
          judgments: kernel.listJudgments({
            matterId: input.matterId,
            taskClass: input.taskClass,
            outcome: input.outcome,
            autonomyLevel: input.autonomyLevel,
            decidedByActorId: input.decidedByActorId,
            disengagementCategory: input.disengagementCategory,
            days: input.days,
            from: input.from,
            to: input.to,
            asOf: input.asOf,
            limit: input.limit,
          }),
          malformedFiles: kernel.getMalformedFiles(),
        });
      }

      case 'kernel.disengagementRate': {
        const input = z
          .object({
            taskClass: z.string().optional(),
            matterId: z.string().min(1).optional(),
            days: z.number().min(0).max(3650).optional(),
            from: z.string().optional(),
            to: z.string().optional(),
            asOf: z.string().optional(),
            sync: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        if (input.sync) kernel.syncFromWorkspace();
        return ok({
          ...kernel.disengagementRate(input.taskClass, {
            matterId: input.matterId,
            days: input.days,
            from: input.from,
            to: input.to,
            asOf: input.asOf,
          }),
          malformedFiles: kernel.getMalformedFiles(),
        });
      }

      case 'process.list': {
        const input = z
          .object({
            matterId: z.string().min(1).optional(),
            processId: z.string().min(1).optional(),
            status: ProcessRunStatus.optional(),
          })
          .parse(req.params ?? {});
        return ok({
          lawPacks: processRunner.lawPacks.listLawPacks(),
          processes: processRunner.lawPacks.listProcesses(),
          partnerConnectors: processRunner.partnerConnectors.listManifests(),
          runs: processRunner.listRuns({
            matterId: input.matterId,
            processId: input.processId,
            status: input.status,
          }),
        });
      }

      case 'process.preflight': {
        const input = z
          .object({
            matterId: z.string().min(1),
            providerId: z.string().min(1).optional(),
          })
          .parse(req.params ?? {});
        let preflight = processRunner.preflight(input);
        const hasRefreshable = engine.router
          .list()
          .some(
            d =>
              d instanceof DirectDriver &&
              (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
          );
        if (
          hasRefreshable &&
          (preflight.code === 'no_allowed_provider' ||
            preflight.code === 'requested_provider_blocked' ||
            preflight.effectiveLocality !== 'standard')
        ) {
          const changed = await refreshOllamaDriversLocality(engine.router).catch(() => false);
          if (changed) {
            broadcast({ event: 'providers.updated', payload: { defaultProviderId: engine.router.getDefaultId() } });
            preflight = processRunner.preflight(input);
          }
        }
        const driver = preflight.selected ? engine.router.get(preflight.selected.id) : undefined;
        const localServerReachable = driver ? await isLocalServerReachable(driver) : null;
        return ok({ ...preflight, localServerReachable });
      }

      case 'process.run': {
        const input = z
          .object({
            processId: z.string().min(1),
            matterId: z.string().min(1),
            runId: z.string().min(1).optional(),
            providerId: z.string().min(1).optional(),
            forceGate: z.boolean().optional(),
            stopAfterStage: ProcessStage.optional(),
            inputs: z.record(z.string(), z.unknown()).optional(),
          })
          .parse(req.params ?? {});
        const view = await processRunner.run({
          processId: input.processId,
          matterId: input.matterId,
          runId: input.runId,
          providerId: input.providerId,
          forceGate: input.forceGate,
          stopAfterStage: input.stopAfterStage,
          inputs: input.inputs,
        });
        broadcast({ event: 'process.updated', payload: { run: view.run } });
        return ok(view);
      }

      case 'process.status': {
        const input = z
          .object({
            runId: z.string().min(1).optional(),
            matterId: z.string().min(1).optional(),
            processId: z.string().min(1).optional(),
            status: ProcessRunStatus.optional(),
          })
          .parse(req.params ?? {});
        if (input.runId) {
          const view = processRunner.getRunStatus(input.runId, input.matterId);
          if (!view) return fail('not_found', `Process run not found: ${input.runId}`);
          return ok(view);
        }
        return ok({
          runs: processRunner.listRuns({
            matterId: input.matterId,
            processId: input.processId,
            status: input.status,
          }),
        });
      }

      case 'process.approve': {
        const input = z
          .object({
            runId: z.string().min(1),
            matterId: z.string().min(1).optional(),
            decision: z.enum(['approve', 'edit', 'reject']),
            actId: z.string().min(1).optional(),
            editedContent: z.string().optional(),
            disengagementCategory: DisengagementCategory.optional(),
            rationale: z.string().max(4000).optional(),
            diffSummary: z.string().max(4000).optional(),
            acknowledgeDrift: z.boolean().optional(),
            actor: z
              .object({
                id: z.string().min(1).optional(),
                name: z.string().trim().min(1).max(200),
                kind: ActorKind.optional(),
                capacity: z.string().trim().max(160).optional(),
                jurisdiction: z.string().trim().max(120).optional(),
              })
              .optional(),
          })
          .parse(req.params ?? {});
        const result = processRunner.approveGate({
          runId: input.runId,
          matterId: input.matterId,
          decision: input.decision,
          actId: input.actId,
          editedContent: input.editedContent,
          disengagementCategory: input.disengagementCategory,
          rationale: input.rationale,
          diffSummary: input.diffSummary,
          acknowledgeDrift: input.acknowledgeDrift,
          actor: input.actor,
        });
        broadcast({ event: 'process.updated', payload: { run: result.run } });
        for (const j of result.judgments) {
          broadcast({ event: 'kernel.judgment.recorded', payload: j });
        }
        return ok(result);
      }

      case 'process.decide': {
        const input = z
          .object({
            runId: z.string().min(1),
            matterId: z.string().min(1).optional(),
            targetKind: z.enum(['finding', 'clock']),
            targetId: z.string().min(1),
            decision: z.enum(['approve', 'edit', 'reject']),
            editedSummary: z.string().max(2000).optional(),
            correctedDeadline: z.string().max(40).optional(),
            disengagementCategory: DisengagementCategory.optional(),
            rationale: z.string().max(4000).optional(),
            acknowledgeDrift: z.boolean().optional(),
          })
          .parse(req.params ?? {});
        const result = processRunner.decideItem(input);
        broadcast({ event: 'process.updated', payload: { run: result.run } });
        broadcast({ event: 'kernel.judgment.recorded', payload: result.judgment });
        return ok(result);
      }

      case 'tables.list': {
        const { matterId } = z.object({ matterId: TabularId }).parse(req.params);
        if (!engine.db.getMatter(matterId)) return fail('not_found', `Unknown matter: ${matterId}`);
        return ok({
          tables: listMatterTables(engine.workspace, matterId),
          presets: TABULAR_REVIEW_PRESETS,
        });
      }

      case 'tables.get': {
        const { matterId, tableId } = z
          .object({ matterId: TabularId, tableId: TabularId })
          .parse(req.params);
        if (!engine.db.getMatter(matterId)) return fail('not_found', `Unknown matter: ${matterId}`);
        const table = readMatterTable(engine.workspace, matterId, tableId);
        if (!table) return fail('not_found', `Tabular review table not found: ${tableId}`);
        const active = findActiveTabularRun(matterId, tableId);
        return ok({
          table,
          summary: summarizeTabularTable(table),
          activeRun: active
            ? { runId: active.runId, completed: active.completed, total: active.total }
            : null,
        });
      }

      case 'tables.create': {
        const input = z
          .object({
            matterId: TabularId,
            title: z.string().trim().min(1).max(200),
            presetId: z.string().trim().max(80).optional(),
            columns: z
              .array(
                z.object({
                  id: TabularId.optional(),
                  label: z.string().trim().min(1).max(120),
                  prompt: z.string().trim().min(1).max(1200),
                  outputFormat: TabularColumnFormat.optional(),
                  presetKey: z.string().trim().max(80).optional(),
                }),
              )
              .max(40)
              .optional(),
            docPaths: z.array(z.string().trim().min(1).max(600)).max(200).default([]),
          })
          .parse(req.params);
        if (!engine.db.getMatter(input.matterId)) return fail('not_found', `Unknown matter: ${input.matterId}`);
        const created = createMatterTable(engine.workspace, input);
        broadcast({
          event: 'table.updated',
          payload: { matterId: input.matterId, tableId: created.table.id, summary: summarizeTabularTable(created.table) },
        });
        return ok({ table: created.table, path: created.path, summary: summarizeTabularTable(created.table) });
      }

      case 'tables.update': {
        const input = z
          .object({
            matterId: TabularId,
            tableId: TabularId,
            title: z.string().trim().min(1).max(200).optional(),
            columns: z
              .array(
                z.object({
                  id: TabularId.optional(),
                  label: z.string().trim().min(1).max(120),
                  prompt: z.string().trim().min(1).max(1200),
                  outputFormat: TabularColumnFormat.optional(),
                  presetKey: z.string().trim().max(80).optional(),
                }),
              )
              .min(1)
              .max(40)
              .optional(),
            docPaths: z.array(z.string().trim().min(1).max(600)).max(200).optional(),
          })
          .parse(req.params);
        if (!engine.db.getMatter(input.matterId)) return fail('not_found', `Unknown matter: ${input.matterId}`);
        const updated = await withTabularTableLock(engine.workspace, input.matterId, input.tableId, () =>
          updateMatterTable(engine.workspace, input.matterId, input.tableId, {
            title: input.title,
            columns: input.columns,
            docPaths: input.docPaths,
          }),
        );
        broadcast({
          event: 'table.updated',
          payload: { matterId: input.matterId, tableId: updated.table.id, summary: summarizeTabularTable(updated.table) },
        });
        return ok({ table: updated.table, path: updated.path, summary: summarizeTabularTable(updated.table) });
      }

      case 'tables.delete': {
        const { matterId, tableId } = z
          .object({ matterId: TabularId, tableId: TabularId })
          .parse(req.params);
        for (const [rid, entry] of activeTabularRuns.entries()) {
          if (entry.matterId === matterId && entry.tableId === tableId) {
            entry.ac.abort(new Error('Tabular review table deleted'));
            activeTabularRuns.delete(rid);
          }
        }
        const deleted = await withTabularTableLock(engine.workspace, matterId, tableId, () =>
          deleteMatterTable(engine.workspace, matterId, tableId),
        );
        if (deleted) {
          broadcast({ event: 'table.deleted', payload: { matterId, tableId } });
        }
        return ok({ deleted });
      }

      case 'tables.run': {
        const input = z
          .object({
            matterId: TabularId,
            tableId: TabularId,
            mode: TabularRunMode.default('all'),
            cells: z
              .array(z.object({ docPath: z.string().min(1), columnId: TabularId }))
              .max(500)
              .optional(),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
            concurrency: z.number().int().min(1).max(8).optional(),
          })
          .parse(req.params);

        // Reject starting a second concurrent run on the same table.
        if (findActiveTabularRun(input.matterId, input.tableId)) {
          return fail(
            'conflict',
            'A tabular review run is already active for this table. Cancel or wait for it to finish before starting another run.',
          );
        }

        const runId = randomUUID();
        const ac = new AbortController();
        const runEntry: ActiveTabularRunEntry = {
          runId,
          matterId: input.matterId,
          tableId: input.tableId,
          ac,
          completed: 0,
          total: 0,
        };
        activeTabularRuns.set(runId, runEntry);

        // Pre-validate matter policy (fail-closed Local Only / Enterprise Cloud Only),
        // provider locality (M2), and document paths synchronously BEFORE launching workers.
        let preflight: Awaited<ReturnType<typeof preflightTabularRun>>;
        try {
          preflight = await preflightTabularRun(engine, input);
        } catch (err) {
          activeTabularRuns.delete(runId);
          throw err;
        }

        if (preflight.targets.length === 0) {
          activeTabularRuns.delete(runId);
          return ok({
            runId,
            total: 0,
            providerId: preflight.driver.id,
            policyLocality: preflight.policyLocality,
          });
        }

        runEntry.total = preflight.targets.length;

        broadcast({
          event: 'table.started',
          payload: {
            runId,
            matterId: input.matterId,
            tableId: input.tableId,
            total: preflight.targets.length,
            providerId: preflight.driver.id,
            policyLocality: preflight.policyLocality,
          },
        });

        void (async () => {
          try {
            const res = await runTabularReviewExtraction(engine, {
              ...input,
              signal: ac.signal,
              onCellComplete(ev) {
                runEntry.completed = ev.completed;
                runEntry.total = ev.total;
                broadcast({
                  event: 'table.progress',
                  payload: {
                    runId,
                    matterId: input.matterId,
                    tableId: input.tableId,
                    docPath: ev.docPath,
                    columnId: ev.columnId,
                    cell: ev.cell,
                    completed: ev.completed,
                    total: ev.total,
                    summary: summarizeTabularTable(ev.table),
                  },
                });
              },
            });
            broadcast({
              event: 'table.finished',
              payload: {
                runId,
                matterId: input.matterId,
                tableId: input.tableId,
                status: res.cancelled || res.deleted ? 'cancelled' : 'completed',
                deleted: res.deleted,
                completed: res.completed,
                total: res.total,
                ...(res.table ? { table: res.table, summary: summarizeTabularTable(res.table) } : {}),
              },
            });
          } catch (err) {
            broadcast({
              event: 'table.finished',
              payload: {
                runId,
                matterId: input.matterId,
                tableId: input.tableId,
                status: 'failed',
                error: err instanceof Error ? err.message : String(err),
              },
            });
          } finally {
            activeTabularRuns.delete(runId);
          }
        })();

        return ok({
          runId,
          total: preflight.targets.length,
          providerId: preflight.driver.id,
          policyLocality: preflight.policyLocality,
        });
      }

      case 'tables.cancel': {
        const { runId } = z.object({ runId: z.string().min(1) }).parse(req.params);
        const entry = activeTabularRuns.get(runId);
        if (!entry || entry.ac.signal.aborted) return ok({ cancelled: false });
        entry.ac.abort(new Error('Tabular review run cancelled by user.'));
        return ok({ cancelled: true });
      }

      case 'tables.reviewCell': {
        const input = z
          .object({
            matterId: TabularId,
            tableId: TabularId,
            docPath: z.string().trim().min(1),
            columnId: TabularId,
            reviewStatus: TabularReviewStatus,
            reviewNote: z.string().max(1000).optional(),
            disengagementCategory: DisengagementCategory.optional(),
          })
          .parse(req.params);

        return withTabularTableLock(engine.workspace, input.matterId, input.tableId, () => {
          const table = readMatterTable(engine.workspace, input.matterId, input.tableId);
          if (!table) return fail('not_found', `Tabular review table not found: ${input.tableId}`);
          const row = table.rows.find(r => r.docPath === input.docPath);
          if (!row) return fail('not_found', `Document row not found: ${input.docPath}`);
          const cell = row.cells[input.columnId];
          if (!cell) return fail('not_found', `Cell not found for column: ${input.columnId}`);

          const runActive = Boolean(findActiveTabularRun(input.matterId, input.tableId));
          if (cell.verificationStatus === 'running') {
            if (runActive) {
              return fail('conflict', 'Cannot review a cell while extraction is currently running.');
            }
            if (input.reviewStatus === 'reviewed') {
              return fail(
                'invalid_state',
                'Cannot mark an interrupted cell as reviewed. Re-run extraction first.',
              );
            }
          }
          if (
            input.reviewStatus === 'reviewed' &&
            (cell.verificationStatus === 'pending' || cell.verificationStatus === 'error')
          ) {
            return fail(
              'invalid_state',
              `Cannot mark a ${cell.verificationStatus} cell as reviewed. Run extraction first.`,
            );
          }

          const actor = vaultActorRef();
          const now = new Date().toISOString();
          cell.reviewStatus = input.reviewStatus;
          if (input.reviewNote !== undefined) {
            cell.reviewNote = input.reviewNote.trim() || undefined;
          }
          cell.reviewedAt = input.reviewStatus === 'unreviewed' ? undefined : now;
          cell.reviewedBy = input.reviewStatus === 'unreviewed' ? undefined : actor.name;
          cell.priorReview = undefined;
          if (input.reviewStatus === 'unreviewed') {
            cell.judgmentId = undefined;
          }
          if (input.reviewStatus !== 'reviewed' && row.rowReviewStatus === 'reviewed') {
            row.rowReviewStatus = 'unreviewed';
            row.rowReviewedAt = undefined;
          }

          let judgmentId: string | undefined;
          if (input.reviewStatus === 'reviewed' || input.reviewStatus === 'flagged') {
            const effectiveStatus =
              cell.verificationStatus === 'running' && cell.preRunVerificationStatus
                ? cell.preRunVerificationStatus
                : cell.verificationStatus;
            const receiptHash = computeTabularCellSha256(row.docPath, {
              ...cell,
              verificationStatus: effectiveStatus,
            });
            const judgment = kernel.recordJudgment({
              proposalId: `table:${table.id}:${row.docLabel}:${cell.columnId}`,
              matterId: input.matterId,
              taskClass: 'tabular.review',
              verifierResults: [
                {
                  verifier: 'kernel.tabular.grounding',
                  passed: cell.verificationStatus === 'green',
                  severity: cell.verificationStatus === 'green' ? 'info' : 'warning',
                  message:
                    cell.grounding?.reason ??
                    `Cell verification status: ${cell.verificationStatus} (${cell.grounding?.groundedCount ?? 0}/${cell.grounding?.checkedCount ?? 0} quotes grounded)`,
                },
              ],
              decidedByActorId: actor.id,
              autonomyLevel: vaultAutonomyLevel(),
              outcome: input.reviewStatus === 'reviewed' ? 'accepted_as_is' : 'rejected',
              ...(input.reviewStatus === 'flagged'
                ? { disengagementCategory: input.disengagementCategory ?? 'factual_error' }
                : {}),
              ...(cell.reviewNote ? { diffSummary: cell.reviewNote } : {}),
              artifactPath: row.docPath,
              receiptHash,
            });
            judgmentId = judgment.id;
            cell.judgmentId = judgment.id;
            broadcast({ event: 'kernel.judgment.recorded', payload: judgment });
          }

          const saved = saveMatterTable(engine.workspace, table);
          const summary = summarizeTabularTable(saved.table);
          broadcast({
            event: 'table.updated',
            payload: { matterId: input.matterId, tableId: saved.table.id, summary },
          });
          return ok({ table: saved.table, cell, judgmentId, summary });
        });
      }

      case 'tables.reviewRow': {
        const input = z
          .object({
            matterId: TabularId,
            tableId: TabularId,
            docPath: z.string().trim().min(1),
            reviewStatus: TabularReviewStatus,
            applyToCells: z.boolean().default(true),
            reviewNote: z.string().max(1000).optional(),
            disengagementCategory: DisengagementCategory.optional(),
          })
          .parse(req.params);

        return withTabularTableLock(engine.workspace, input.matterId, input.tableId, () => {
          const table = readMatterTable(engine.workspace, input.matterId, input.tableId);
          if (!table) return fail('not_found', `Tabular review table not found: ${input.tableId}`);
          const row = table.rows.find(r => r.docPath === input.docPath);
          if (!row) return fail('not_found', `Document row not found: ${input.docPath}`);

          const isReviewable = (status: string) =>
            status === 'green' || status === 'needs_review' || status === 'not_found';

          const anyRunning = table.columns.some(
            col => row.cells[col.id]?.verificationStatus === 'running',
          );
          const runActive = Boolean(findActiveTabularRun(input.matterId, input.tableId));
          if (anyRunning && runActive) {
            return fail('conflict', 'Cannot review row while cells are currently running.');
          }

          const actor = vaultActorRef();
          const now = new Date().toISOString();
          const judgmentIds: string[] = [];
          const skippedColumnIds: string[] = [];

          if (input.reviewStatus === 'unreviewed') {
            row.rowReviewStatus = 'unreviewed';
            row.rowReviewedAt = undefined;
            if (input.applyToCells) {
              for (const col of table.columns) {
                const cell = row.cells[col.id];
                if (!cell) continue;
                cell.reviewStatus = 'unreviewed';
                cell.reviewedAt = undefined;
                cell.reviewedBy = undefined;
                cell.judgmentId = undefined;
                cell.priorReview = undefined;
              }
            }
          } else if (input.reviewStatus === 'reviewed') {
            const toReviewColIds: string[] = [];
            const alreadyReviewedColIds: string[] = [];
            for (const col of table.columns) {
              const cell = row.cells[col.id];
              if (!cell || !isReviewable(cell.verificationStatus)) {
                skippedColumnIds.push(col.id);
                continue;
              }
              if (cell.reviewStatus === 'flagged') {
                skippedColumnIds.push(col.id);
                continue;
              }
              if (cell.reviewStatus === 'reviewed') {
                alreadyReviewedColIds.push(col.id);
                continue;
              }
              toReviewColIds.push(col.id);
            }

            if (toReviewColIds.length === 0 && (alreadyReviewedColIds.length === 0 || skippedColumnIds.length > 0)) {
              return fail(
                'invalid_state',
                'Cannot mark row as reviewed: no extracted cells are eligible (pending, running, error, and flagged cells cannot be marked reviewed).',
              );
            }

            for (const colId of toReviewColIds) {
              const cell = row.cells[colId]!;
              if (input.applyToCells) {
                cell.reviewStatus = 'reviewed';
                if (input.reviewNote !== undefined) {
                  cell.reviewNote = input.reviewNote.trim() || undefined;
                }
                cell.reviewedAt = now;
                cell.reviewedBy = actor.name;
                cell.priorReview = undefined;
              }
              const receiptHash = computeTabularCellSha256(row.docPath, cell);
              const judgment = kernel.recordJudgment({
                proposalId: `table:${table.id}:${row.docLabel}:${cell.columnId}`,
                matterId: input.matterId,
                taskClass: 'tabular.review',
                verifierResults: [
                  {
                    verifier: 'kernel.tabular.grounding',
                    passed: cell.verificationStatus === 'green',
                    severity: cell.verificationStatus === 'green' ? 'info' : 'warning',
                    message:
                      cell.grounding?.reason ??
                      `Cell verification status: ${cell.verificationStatus} (${cell.grounding?.groundedCount ?? 0}/${cell.grounding?.checkedCount ?? 0} quotes grounded)`,
                  },
                ],
                decidedByActorId: actor.id,
                autonomyLevel: vaultAutonomyLevel(),
                outcome: 'accepted_as_is',
                ...(cell.reviewNote ? { diffSummary: cell.reviewNote } : {}),
                artifactPath: row.docPath,
                receiptHash,
              });
              judgmentIds.push(judgment.id);
              cell.judgmentId = judgment.id;
              broadcast({ event: 'kernel.judgment.recorded', payload: judgment });
            }

            // Only mark row-level status as `reviewed` when every column in the row is reviewed.
            if (skippedColumnIds.length === 0) {
              row.rowReviewStatus = 'reviewed';
              if (!row.rowReviewedAt || toReviewColIds.length > 0) {
                row.rowReviewedAt = now;
              }
            } else {
              row.rowReviewStatus = 'unreviewed';
              row.rowReviewedAt = undefined;
            }
          } else {
            // flagged
            const toFlagColIds: string[] = [];
            const alreadyFlaggedColIds: string[] = [];
            for (const col of table.columns) {
              const cell = row.cells[col.id];
              if (!cell || cell.verificationStatus === 'pending' || (cell.verificationStatus === 'running' && runActive)) {
                skippedColumnIds.push(col.id);
                continue;
              }
              if (cell.reviewStatus === 'flagged' && input.reviewNote === undefined) {
                alreadyFlaggedColIds.push(col.id);
                continue;
              }
              toFlagColIds.push(col.id);
            }

            if (toFlagColIds.length === 0 && alreadyFlaggedColIds.length === 0) {
              return fail(
                'invalid_state',
                'Cannot flag row: no extracted cells are available to flag.',
              );
            }

            for (const colId of toFlagColIds) {
              const cell = row.cells[colId]!;
              if (input.applyToCells) {
                cell.reviewStatus = 'flagged';
                if (input.reviewNote !== undefined) {
                  cell.reviewNote = input.reviewNote.trim() || undefined;
                }
                cell.reviewedAt = now;
                cell.reviewedBy = actor.name;
                cell.priorReview = undefined;
              }
              const effectiveStatus =
                cell.verificationStatus === 'running' && cell.preRunVerificationStatus
                  ? cell.preRunVerificationStatus
                  : cell.verificationStatus;
              const receiptHash = computeTabularCellSha256(row.docPath, {
                ...cell,
                verificationStatus: effectiveStatus,
              });
              const judgment = kernel.recordJudgment({
                proposalId: `table:${table.id}:${row.docLabel}:${cell.columnId}`,
                matterId: input.matterId,
                taskClass: 'tabular.review',
                verifierResults: [
                  {
                    verifier: 'kernel.tabular.grounding',
                    passed: effectiveStatus === 'green',
                    severity: effectiveStatus === 'green' ? 'info' : 'warning',
                    message:
                      cell.grounding?.reason ??
                      `Cell verification status: ${effectiveStatus} (${cell.grounding?.groundedCount ?? 0}/${cell.grounding?.checkedCount ?? 0} quotes grounded)`,
                  },
                ],
                decidedByActorId: actor.id,
                autonomyLevel: vaultAutonomyLevel(),
                outcome: 'rejected',
                disengagementCategory: input.disengagementCategory ?? 'factual_error',
                ...(cell.reviewNote ? { diffSummary: cell.reviewNote } : {}),
                artifactPath: row.docPath,
                receiptHash,
              });
              judgmentIds.push(judgment.id);
              cell.judgmentId = judgment.id;
              broadcast({ event: 'kernel.judgment.recorded', payload: judgment });
            }

            row.rowReviewStatus = 'flagged';
            if (!row.rowReviewedAt || toFlagColIds.length > 0) {
              row.rowReviewedAt = now;
            }
          }

          const saved = saveMatterTable(engine.workspace, table);
          const summary = summarizeTabularTable(saved.table);
          broadcast({
            event: 'table.updated',
            payload: { matterId: input.matterId, tableId: saved.table.id, summary },
          });
          return ok({ table: saved.table, row, judgmentIds, skippedColumnIds, summary });
        });
      }

      case 'tables.export': {
        const input = z
          .object({
            matterId: TabularId,
            tableId: TabularId,
            format: TabularExportFormat,
          })
          .parse(req.params);
        const table = readMatterTable(engine.workspace, input.matterId, input.tableId);
        if (!table) return fail('not_found', `Tabular review table not found: ${input.tableId}`);
        const fileName = tabularExportFileName(table, input.format);
        if (input.format === 'csv') {
          const csv = exportTabularReviewToCsv(table);
          const bytes = new TextEncoder().encode(csv);
          return ok({
            fileName,
            mediaType: 'text/csv; charset=utf-8',
            contentBase64: Buffer.from(bytes).toString('base64'),
            byteLength: bytes.byteLength,
            rowCount: table.rows.length,
            columnCount: table.columns.length,
          });
        }
        const bytes = exportTabularReviewToXlsx(table);
        return ok({
          fileName,
          mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          contentBase64: Buffer.from(bytes).toString('base64'),
          byteLength: bytes.byteLength,
          rowCount: table.rows.length,
          columnCount: table.columns.length,
        });
      }

      case 'word.sessionCreate': {
        if (wordSession) {
          return fail('forbidden_scope', 'Word Add-in sessions cannot mint new sessions.');
        }
        if (!wordSessions) {
          return fail('unavailable', 'Word session store is not enabled on this daemon instance.');
        }
        const input = z
          .object({
            label: z.string().trim().min(1).max(120).optional(),
            allowedOrigin: z.string().trim().min(1).optional(),
            ttlMinutes: z.number().int().min(5).max(24 * 60).optional(),
          })
          .parse(req.params ?? {});
        const origin = input.allowedOrigin ?? getBaseUrl();
        return ok(
          wordSessions.create({
            label: input.label,
            allowedOrigin: origin,
            ttlMinutes: input.ttlMinutes,
          }),
        );
      }

      case 'word.sessionList': {
        if (wordSession) {
          return fail('forbidden_scope', 'Word Add-in sessions cannot list other sessions.');
        }
        return ok({ sessions: wordSessions?.list() ?? [] });
      }

      case 'word.sessionRevoke': {
        if (!wordSessions) {
          return fail('unavailable', 'Word session store is not enabled on this daemon instance.');
        }
        const input = z
          .object({ sessionId: z.string().trim().min(1).optional() })
          .parse(req.params ?? {});
        if (wordSession) {
          const targetId = input.sessionId ?? wordSession.sessionId;
          if (targetId !== wordSession.sessionId) {
            return fail('forbidden_scope', 'Word Add-in session can only revoke itself.');
          }
          return ok({ revoked: wordSessions.revoke(wordSession.sessionId), sessionId: wordSession.sessionId });
        }
        if (!input.sessionId) {
          return fail('bad_request', 'sessionId is required.');
        }
        return ok({ revoked: wordSessions.revoke(input.sessionId), sessionId: input.sessionId });
      }

      case 'word.checkDocument': {
        const input = z
          .object({
            text: z.string().default(''),
            paragraphs: z.array(z.string()).max(10_000).optional(),
            documentName: z.string().trim().max(240).optional(),
          })
          .parse(req.params);
        return ok(runWordCheckDocument(input));
      }

      case 'word.review': {
        const input = z
          .object({
            matterId: z.string().trim().min(1),
            text: z.string().min(1),
            scope: WordScope.default('selection'),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
            lawPackId: z.string().trim().min(1).optional(),
            instructions: z.string().max(2000).optional(),
          })
          .parse(req.params);
        let lawPackSummary: string | undefined;
        if (input.lawPackId) {
          const pack = processRunner.lawPacks
            .listProcesses()
            .find(p => p.processId === input.lawPackId || p.lawPackId === input.lawPackId);
          if (!pack) {
            return fail('not_found', `Unknown LawPack or process: ${input.lawPackId}`);
          }
          lawPackSummary = `${pack.name} (${pack.processId}, ${pack.lawPackId}@${pack.lawPackVersion}): ${pack.description}`;
        }
        const res = await runWordReview(engine, {
          matterId: input.matterId,
          text: input.text,
          scope: input.scope,
          providerId: input.providerId,
          reasoningEffort: input.reasoningEffort,
          lawPackId: input.lawPackId,
          lawPackSummary,
          instructions: input.instructions,
        });
        return ok(res);
      }

      case 'word.explain': {
        const input = z
          .object({
            matterId: z.string().trim().min(1),
            text: z.string().min(1),
            scope: WordScope.default('selection'),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
          })
          .parse(req.params);
        return ok(await runWordExplain(engine, input));
      }

      case 'word.draftFallback': {
        const input = z
          .object({
            matterId: z.string().trim().min(1),
            text: z.string().min(1),
            partySide: z.string().trim().min(1).max(80).default('customer'),
            stance: WordFallbackStance.default('balanced'),
            instructions: z.string().max(2000).optional(),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
          })
          .parse(req.params);
        return ok(await runWordDraftFallback(engine, input));
      }

      case 'word.anonymizePlan': {
        const input = z
          .object({
            matterId: z.string().trim().min(1),
            text: z.string().min(1),
            useModel: z.boolean().default(false),
            includeAmounts: z.boolean().default(false),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
          })
          .parse(req.params);
        return ok(await runWordAnonymizePlan(engine, input));
      }

      case 'word.fillTemplatePlan': {
        const input = z
          .object({
            matterId: z.string().trim().min(1),
            text: z.string().min(1),
            termSheetText: z.string().max(50_000).optional(),
            sourceDocPaths: z.array(z.string().trim().min(1)).max(4).optional(),
            overrides: z.record(z.string(), z.string()).optional(),
            useModel: z.boolean().default(true),
            providerId: z.string().trim().min(1).optional(),
            reasoningEffort: ReasoningEffort.optional(),
          })
          .parse(req.params);
        return ok(await runWordFillTemplatePlan(engine, input));
      }

      default:
        return fail('not_implemented', `RPC method not implemented: ${req.method}`);
    }
  } catch (err) {
    if (err instanceof PrivacyViolationError) {
      return fail('privacy_violation', err.message);
    }
    return fail('error', err instanceof Error ? err.message : String(err));
  } finally {
    ephemeralKernel?.close();
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const env = opts.env ?? process.env;
  autoRegisterPdfResources({ env });
  const token = opts.token ?? randomBytes(32).toString('hex');
  const { vaultState, vaultSecrets: secrets, persisted } = loadWorkspaceRuntime(
    opts.workspaceRoot,
    opts.secrets,
    env,
  );
  const connectors = opts.connectors ?? persisted.connectors;
  const mcpManager = persisted.mcpManager;
  const oauthStates = new OAuthStateStore();
  const activeBatches = new Map<string, AbortController>();
  const activeEvalRuns = new Map<string, AbortController>();
  const activePlaybookImports = new Map<string, AbortController>();
  const activeTabularRuns = new Map<string, ActiveTabularRunEntry>();
  const wordSessions = new WordSessionStore();
  const allowNullOrigin = opts.allowNullOrigin === true;
  const httpScheme = opts.tls ? 'https' : 'http';
  const wsScheme = opts.tls ? 'wss' : 'ws';

  // Bind engine WITHOUT reconciling runs yet until the port bind succeeds (H6).
  // Enforce persisted `.counsel/vault.json` defaultLocality as the workspace floor.
  const resolvedDrivers = opts.drivers ?? persisted.drivers;
  const resolvedDefaultProviderId =
    opts.defaultProviderId ??
    (persisted.defaultProviderId && resolvedDrivers.some(d => d.id === persisted.defaultProviderId)
      ? persisted.defaultProviderId
      : undefined);
  const engine = new CounselEngine({
    workspaceRoot: opts.workspaceRoot,
    drivers: resolvedDrivers,
    defaultProviderId: resolvedDefaultProviderId,
    defaultReasoningEffort: persisted.reasoningEffort,
    connectors,
    workspaceLocality: vaultState.manifest.defaultLocality,
    skipReconcileOnStart: true,
    extraTools: () => mcpManager.getActiveTools(),
  });
  let kernel: KernelStore;
  try {
    kernel = new KernelStore(engine.workspace);
  } catch (err) {
    engine.close();
    throw err;
  }

  try {
    const syncReport = kernel.syncFromWorkspace();
    if (syncReport.malformedFiles.length > 0) {
      console.warn(
        `[daemon] kernel sync found ${syncReport.malformedFiles.length} malformed file(s): ${syncReport.malformedFiles.map(f => f.path).join(', ')}`,
      );
    }
  } catch (err) {
    console.warn('[daemon] kernel sync warning:', err instanceof Error ? err.message : String(err));
  }
  try {
    kernel.ensureVaultActor(vaultState.manifest);
  } catch (err) {
    console.warn(
      '[daemon] kernel actor init skipped (corrupted file preserved):',
      err instanceof Error ? err.message : String(err),
    );
  }

  if (opts.writeStateFile || opts.registerInRegistry) {
    try {
      registerVault(engine.workspace.root, vaultState.manifest, {
        setActive: true,
        env,
        ...(vaultState.corrupt ? { corrupt: true } : {}),
      });
    } catch (err) {
      kernel.close();
      engine.close();
      throw err;
    }
  }

  const sockets = new Set<ServerWebSocket<WsData>>();
  const send = (notification: { event: string; payload: unknown }) => {
    const frame = JSON.stringify(notification);
    for (const ws of sockets) {
      if (ws.data.authenticated) {
        try {
          ws.send(frame);
        } catch {
          /* socket closing */
        }
      }
    }
  };

  /**
   * Keeps the private benchmark suite current. Every judgment and finished run passes through `broadcast`,
   * so this one place covers all gates. A capture problem must never fail the lawyer's action.
   */
  const captureUsage = async (notification: { event: string; payload: unknown }): Promise<void> => {
    const record = notification.payload as { id?: string; status?: string; outcome?: string } | null;
    if (!record?.id) return;
    const isJudgment = notification.event === 'kernel.judgment.recorded';
    const isFinishedRun = notification.event === 'run.finished' && record.status === 'completed';
    if (!isJudgment && !isFinishedRun) return;
    try {
      if (!loadEvalSettings(engine.workspace).autoCapture) return;
      const synced = await syncUsageEvals({
        workspace: engine.workspace,
        db: engine.db,
        kernel,
        workspaceLocality: engine.getWorkspaceLocality(),
        only: isJudgment ? { judgmentIds: [record.id] } : { runIds: [record.id] },
      });
      if (synced.added > 0) {
        const { practiceOutdated } = loadEvalSuite(engine.workspace);
        send({
          event: 'eval.suite.updated',
          payload: { suite: presentEvalSuite(engine, synced.suite, kernel), practiceOutdated },
        });
      }
    } catch (err) {
      console.warn('[daemon] benchmark auto-capture skipped:', err instanceof Error ? err.message : String(err));
    }
  };
  const broadcast = (notification: { event: string; payload: unknown }) => {
    send(notification);
    void captureUsage(notification);
  };
  const unsubscribe = engine.subscribe(broadcast);

  const processRegistries = createDefaultProcessRegistries({
    extraLawPacks: opts.lawPacks,
    extraPartnerConnectors: opts.partnerConnectors,
  });
  const processRunner = new ProcessRunner({
    workspace: engine.workspace,
    kernel,
    lawPacks: processRegistries.lawPacks,
    partnerConnectors: processRegistries.partnerConnectors,
    vaultManifest: () => liveVaultManifest(engine.workspace.root, vaultState, env),
    vaultSecrets: secrets,
    db: engine.db,
    providerRouter: engine.router,
    ...(opts.semanticExtractor ? { semanticExtractor: opts.semanticExtractor } : {}),
    onEvent: (event, run) => {
      broadcast({ event: 'process.event', payload: { event, run } });
    },
  });

  const authOk = (req: Request): boolean => {
    const header = req.headers.get('authorization');
    if (!header?.startsWith('Bearer ')) return false;
    return safeEqual(header.slice(7), token);
  };

  const authenticateRpcRequest = (
    req: Request,
  ):
    | { kind: 'admin' }
    | { kind: 'word'; session: WordSessionInfo }
    | { kind: 'origin_mismatch'; message: string }
    | { kind: 'unauthorized' } => {
    const header = req.headers.get('authorization');
    if (!header?.startsWith('Bearer ')) return { kind: 'unauthorized' };
    const candidate = header.slice(7);
    if (safeEqual(candidate, token)) return { kind: 'admin' };
    const wordAuth = wordSessions.verify(req, candidate);
    if (wordAuth.status === 'valid') return { kind: 'word', session: wordAuth.session };
    if (wordAuth.status === 'origin_mismatch') {
      return { kind: 'origin_mismatch', message: wordAuth.message };
    }
    return { kind: 'unauthorized' };
  };

  let server: ReturnType<typeof Bun.serve<WsData>>;
  try {
    server = Bun.serve<WsData>({
      hostname: '127.0.0.1',
      port: opts.port ?? 0,
      ...(opts.tls ? { tls: opts.tls } : {}),
      reusePort: false,
      development: false,
      maxRequestBodySize: MAX_UPLOAD_BYTES,
      error(err) {
        console.error('[daemon] unhandled error:', err.message);
        return Response.json({ error: 'internal server error' }, { status: 500 });
      },
      async fetch(req, srv) {
        if (!isLoopbackHostHeader(req.headers.get('host'))) {
          return new Response('Forbidden host', { status: 403 });
        }
        const url = new URL(req.url);
        const origin = req.headers.get('origin');
        if (!isAllowedOrigin(origin, allowNullOrigin)) {
          return new Response('Forbidden origin', { status: 403 });
        }
        const cors = corsHeaders(origin, allowNullOrigin);
        if (req.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: cors });
        }

        if (url.pathname === '/health' && req.method === 'GET') {
          return Response.json({ ok: true, version: DAEMON_VERSION }, { headers: cors });
        }

        if (url.pathname === '/oauth/callback' && req.method === 'GET') {
          const stateParam = url.searchParams.get('state') ?? '';
          const code = url.searchParams.get('code') ?? '';
          const errorParam = url.searchParams.get('error');
          const safeHeaders = {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
          };
          const pending = stateParam ? oauthStates.consume(stateParam) : null;
          if (!pending) {
            return new Response(
              '<!doctype html><html><body><h2>Invalid or expired sign-in session.</h2><p>Please restart sign-in from Counsel OS.</p></body></html>',
              { status: 400, headers: safeHeaders },
            );
          }
          if (errorParam || !code) {
            return new Response(
              '<!doctype html><html><body><h2>Sign-in was cancelled or denied.</h2><p>You may close this browser tab.</p></body></html>',
              { status: 400, headers: safeHeaders },
            );
          }
          const cfg =
            pending.providerId === 'google_drive'
              ? googleDriveOAuthConfig(pending.clientId)
              : microsoft365OAuthConfig(pending.clientId, pending.tenant ?? 'common');
          try {
            const tokens = await exchangeAuthorizationCode(cfg, {
              code,
              redirectUri: pending.redirectUri,
              codeVerifier: pending.codeVerifier,
              clientSecret: pending.clientSecret,
              tenant: pending.tenant,
            });
            secrets.set(`oauth:${pending.providerId}`, JSON.stringify(tokens));
            connectors.setCloudConnected(pending.providerId, true);
            broadcast({ event: 'connector.updated', payload: connectors.list() });
            return new Response(
              '<!doctype html><html><body style="font-family:sans-serif;padding:32px"><h2>Connected to Counsel OS</h2><p>Your account is linked securely in your OS Keychain. You may close this tab and return to Counsel OS.</p></body></html>',
              { status: 200, headers: safeHeaders },
            );
          } catch {
            return new Response(
              '<!doctype html><html><body><h2>Could not complete token exchange.</h2><p>Please try again from Counsel OS.</p></body></html>',
              { status: 502, headers: safeHeaders },
            );
          }
        }

        if (url.pathname === '/ws') {
          if (sockets.size >= 64) {
            return new Response('Too many connections', { status: 429, headers: cors });
          }
          const authenticated = authOk(req);
          if (srv.upgrade(req, { data: { authenticated } })) return undefined;
          return new Response('WebSocket upgrade failed', { status: 400, headers: cors });
        }

        if (url.pathname === '/rpc' && req.method === 'POST') {
          const auth = authenticateRpcRequest(req);
          if (auth.kind === 'unauthorized') {
            return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          }
          if (auth.kind === 'origin_mismatch') {
            return Response.json(
              { ok: false, code: 'forbidden_origin', message: auth.message },
              { status: 403, headers: cors },
            );
          }
          const body = RpcRequest.safeParse(await req.json().catch(() => null));
          if (!body.success) {
            return Response.json(
              { ok: false, code: 'bad_request', message: body.error.message },
              { status: 400, headers: cors },
            );
          }
          if (auth.kind === 'word' && !WORD_SESSION_ALLOWED_RPC_METHODS.has(body.data.method)) {
            return Response.json(
              {
                id: body.data.id,
                ok: false,
                code: 'forbidden_scope',
                message: `Word Add-in session token is not permitted to invoke "${body.data.method}".`,
              },
              { status: 403, headers: cors },
            );
          }
          const resp = await dispatchRpc(body.data, {
            engine,
            kernel,
            processRunner,
            connectors,
            mcpManager,
            oauthStates,
            activeBatches,
            activeEvalRuns,
            activePlaybookImports,
            activeTabularRuns,
            broadcast,
            getBaseUrl: () => `${httpScheme}://127.0.0.1:${srv.port}`,
            secrets,
            env,
            vaultState,
            registerInRegistry: opts.writeStateFile || opts.registerInRegistry,
            wordSessions,
            ...(auth.kind === 'word' ? { wordSession: auth.session } : {}),
          });
          return Response.json(resp, { headers: cors });
        }

        if (url.pathname === '/vault/export' && req.method === 'GET') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          try {
            const exported = exportVaultZip(engine.workspace, vaultState.manifest);
            return new Response(new Uint8Array(exported.zipBytes), {
              headers: {
                ...cors,
                'Content-Type': 'application/zip',
                'Content-Disposition': contentDispositionHeader(exported.fileName),
                'X-Content-Type-Options': 'nosniff',
              },
            });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : 'Vault export failed.' },
              { status: 500, headers: cors },
            );
          }
        }

        if (url.pathname === '/practice' && req.method === 'GET') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          const content = engine.workspace.exists('practice/practice.md')
            ? engine.workspace.readText('practice/practice.md')
            : '';
          return Response.json(
            { content, version: engine.workspace.version('practice/practice.md') },
            { headers: cors },
          );
        }

        if (url.pathname === '/practice' && req.method === 'PUT') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          // Require expectedVersion (or null) to prevent silent overwrites (M2).
          const body = z
            .object({ content: z.string(), expectedVersion: z.string().nullable() })
            .safeParse(await req.json().catch(() => null));
          if (!body.success) return Response.json({ error: body.error.message }, { status: 400, headers: cors });
          let version: string;
          try {
            version = engine.workspace.writeText('practice/practice.md', body.data.content, {
              expectedVersion: body.data.expectedVersion,
            });
          } catch (err) {
            if (err instanceof WorkspaceConflictError) {
              return Response.json({ error: err.message }, { status: 409, headers: cors });
            }
            return Response.json({ error: 'failed to write practice document' }, { status: 500, headers: cors });
          }
          try {
            await engine.db.indexFile(engine.workspace, 'practice/practice.md');
          } catch {
            /* write succeeded; indexing will retry */
          }
          return Response.json({ version }, { headers: cors });
        }

        if (url.pathname === '/playbook-import/upload' && req.method === 'POST') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          const contentLen = Number(req.headers.get('content-length') ?? '0');
          if (Number.isFinite(contentLen) && contentLen > MAX_UPLOAD_BYTES) {
            return Response.json({ error: 'File exceeds the 25 MB upload limit.' }, { status: 413, headers: cors });
          }
          const sessionId = url.searchParams.get('sessionId');
          const rawName = url.searchParams.get('name') ?? 'redline.docx';
          if (!sessionId) {
            return Response.json({ error: 'sessionId is required' }, { status: 400, headers: cors });
          }
          const buf = new Uint8Array(await req.arrayBuffer());
          if (buf.byteLength === 0 || buf.byteLength > MAX_UPLOAD_BYTES) {
            return Response.json(
              { error: 'File must be between 1 byte and 25 MB.' },
              { status: buf.byteLength > MAX_UPLOAD_BYTES ? 413 : 400, headers: cors },
            );
          }
          try {
            const added = addUploadedDocxToSession({
              workspace: engine.workspace,
              db: engine.db,
              sessionId,
              fileName: rawName,
              bytes: buf,
              workspaceLocality: engine.getWorkspaceLocality(),
            });
            return Response.json(added, { headers: cors });
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Could not scan uploaded .docx file.';
            const status = /not found/i.test(message) ? 404 : /100 MB/i.test(message) ? 413 : 400;
            return Response.json({ error: message }, { status, headers: cors });
          }
        }

        if (url.pathname === '/files/upload' && req.method === 'POST') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          const contentLen = Number(req.headers.get('content-length') ?? '0');
          if (Number.isFinite(contentLen) && contentLen > MAX_UPLOAD_BYTES) {
            return Response.json({ error: 'File exceeds the 25 MB upload limit.' }, { status: 413, headers: cors });
          }
          const matterId = url.searchParams.get('matterId');
          const rawName = url.searchParams.get('name') ?? 'upload.docx';
          if (!matterId || !engine.db.getMatter(matterId)) {
            return Response.json({ error: 'valid matterId is required' }, { status: 400, headers: cors });
          }
          const buf = new Uint8Array(await req.arrayBuffer());
          if (buf.byteLength === 0 || buf.byteLength > MAX_UPLOAD_BYTES) {
            return Response.json(
              { error: 'File must be between 1 byte and 25 MB.' },
              { status: buf.byteLength > MAX_UPLOAD_BYTES ? 413 : 400, headers: cors },
            );
          }
          const safeName = sanitizeFilename(rawName);
          let relPath = `matters/${matterId}/originals/${safeName}`;
          try {
            if (engine.workspace.exists(relPath)) {
              relPath = `matters/${matterId}/originals/${Date.now()}-${safeName}`;
            }
            engine.workspace.writeBytesExclusive(relPath, buf);
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : 'Could not save uploaded file.' },
              { status: 400, headers: cors },
            );
          }
          await engine.db.indexFile(engine.workspace, relPath).catch(() => {});
          return Response.json({ path: relPath, bytes: buf.byteLength }, { headers: cors });
        }

        if (url.pathname === '/tables/export' && req.method === 'GET') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          const matterId = url.searchParams.get('matterId');
          const tableId = url.searchParams.get('tableId');
          const rawFormat = url.searchParams.get('format') ?? 'csv';
          const parsedFormat = TabularExportFormat.safeParse(rawFormat);
          if (!matterId || !tableId || !parsedFormat.success) {
            return Response.json(
              { error: 'matterId, tableId, and format (csv|xlsx) are required' },
              { status: 400, headers: cors },
            );
          }
          try {
            const table = readMatterTable(engine.workspace, matterId, tableId);
            if (!table) {
              return Response.json({ error: 'tabular review table not found' }, { status: 404, headers: cors });
            }
            const fileName = tabularExportFileName(table, parsedFormat.data);
            if (parsedFormat.data === 'csv') {
              const csv = exportTabularReviewToCsv(table);
              const bytes = new TextEncoder().encode(csv);
              return new Response(new Uint8Array(bytes), {
                headers: {
                  ...cors,
                  'Content-Type': 'text/csv; charset=utf-8',
                  'Content-Disposition': contentDispositionHeader(fileName),
                  'X-Content-Type-Options': 'nosniff',
                },
              });
            }
            const bytes = exportTabularReviewToXlsx(table);
            return new Response(new Uint8Array(bytes), {
              headers: {
                ...cors,
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': contentDispositionHeader(fileName),
                'X-Content-Type-Options': 'nosniff',
              },
            });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : 'export failed' },
              { status: 400, headers: cors },
            );
          }
        }

        if (url.pathname === '/files/download' && req.method === 'GET') {
          if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
          const path = url.searchParams.get('path');
          if (!path) return Response.json({ error: 'path required' }, { status: 400, headers: cors });
          try {
            const bytes = engine.workspace.readBytes(path);
            const name = sanitizeFilename(path);
            return new Response(new Uint8Array(bytes), {
              headers: {
                ...cors,
                'Content-Type': mimeForExt(extname(name)),
                'Content-Disposition': contentDispositionHeader(name),
                'X-Content-Type-Options': 'nosniff',
              },
            });
          } catch {
            return Response.json({ error: 'file not found or access denied' }, { status: 404, headers: cors });
          }
        }

        if (opts.wordAddinDistDir && req.method === 'GET' && (url.pathname === '/word-addin' || url.pathname.startsWith('/word-addin/'))) {
          const distRoot = realpathSync(resolve(opts.wordAddinDistDir));
          const boundPort = srv.port;
          const wordSecurityHeaders: Record<string, string> = {
            'Content-Security-Policy': [
              "default-src 'self'",
              "script-src 'self' https://appsforoffice.microsoft.com",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              `connect-src 'self' http://127.0.0.1:${boundPort} https://127.0.0.1:${boundPort} http://localhost:${boundPort} https://localhost:${boundPort}`,
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          };
          const subPath = url.pathname.replace(/^\/word-addin\/?/, '');
          const rel = subPath === '' ? 'taskpane.html' : subPath;
          const candidate = resolve(distRoot, rel);
          if (
            (candidate === distRoot || candidate.startsWith(`${distRoot}${sep}`)) &&
            existsSync(candidate) &&
            statSync(candidate).isFile()
          ) {
            const realCandidate = realpathSync(candidate);
            if (realCandidate === distRoot || realCandidate.startsWith(`${distRoot}${sep}`)) {
              return new Response(Bun.file(realCandidate), {
                headers: { ...wordSecurityHeaders, 'Content-Type': mimeForExt(extname(realCandidate)) },
              });
            }
          }
          if (subPath.startsWith('assets/') || Boolean(extname(subPath))) {
            return new Response('Not found', { status: 404, headers: wordSecurityHeaders });
          }
          const fallback = join(distRoot, 'taskpane.html');
          if (existsSync(fallback)) {
            return new Response(Bun.file(fallback), {
              headers: { ...wordSecurityHeaders, 'Content-Type': 'text/html; charset=utf-8' },
            });
          }
        }

        if (opts.webDistDir && req.method === 'GET') {
          const distRoot = realpathSync(resolve(opts.webDistDir));
          const boundPort = srv.port;
          const securityHeaders: Record<string, string> = {
            'Content-Security-Policy': [
              "default-src 'self'",
              "script-src 'self'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              `connect-src 'self' http://127.0.0.1:${boundPort} ws://127.0.0.1:${boundPort}`,
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          };
          const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
          const candidate = resolve(distRoot, rel);
          if (
            (candidate === distRoot || candidate.startsWith(`${distRoot}${sep}`)) &&
            existsSync(candidate) &&
            statSync(candidate).isFile()
          ) {
            const realCandidate = realpathSync(candidate);
            if (realCandidate === distRoot || realCandidate.startsWith(`${distRoot}${sep}`)) {
              return new Response(Bun.file(realCandidate), {
                headers: { ...securityHeaders, 'Content-Type': mimeForExt(extname(realCandidate)) },
              });
            }
          }
          // Missing asset paths or files with extensions must return 404, not index.html (L5).
          if (url.pathname.startsWith('/assets/') || Boolean(extname(url.pathname))) {
            return new Response('Not found', { status: 404, headers: securityHeaders });
          }
          const fallback = join(distRoot, 'index.html');
          if (existsSync(fallback)) {
            return new Response(Bun.file(fallback), {
              headers: { ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8' },
            });
          }
        }

        return Response.json({ error: 'not found' }, { status: 404, headers: cors });
      },
      websocket: {
        maxPayloadLength: 1_048_576,
        open(ws) {
          sockets.add(ws);
          if (!ws.data.authenticated) {
            ws.data.authTimer = setTimeout(() => {
              if (!ws.data.authenticated) ws.close(1008, 'auth timeout');
            }, 10_000);
          }
        },
        close(ws) {
          if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
          sockets.delete(ws);
        },
        async message(ws, raw) {
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            ws.send(JSON.stringify({ id: '', ok: false, code: 'bad_json', message: 'invalid JSON' }));
            return;
          }
          if (
            !ws.data.authenticated &&
            parsed &&
            typeof parsed === 'object' &&
            (parsed as { type?: unknown }).type === 'auth'
          ) {
            const candidate = String((parsed as { token?: unknown }).token ?? '');
            if (safeEqual(candidate, token)) {
              ws.data.authenticated = true;
              if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
              ws.send(JSON.stringify({ event: 'auth.ok', payload: { version: DAEMON_VERSION } }));
            } else {
              ws.send(JSON.stringify({ event: 'auth.error', payload: { message: 'invalid token' } }));
              ws.close(1008, 'unauthorized');
            }
            return;
          }
          const reqId =
            parsed && typeof parsed === 'object' && typeof (parsed as { id?: unknown }).id === 'string'
              ? (parsed as { id: string }).id
              : '';
          if (!ws.data.authenticated) {
            ws.send(JSON.stringify({ id: reqId, ok: false, code: 'unauthorized', message: 'authenticate first' }));
            return;
          }
          const req = RpcRequest.safeParse(parsed);
          if (!req.success) {
            ws.send(JSON.stringify({ id: reqId, ok: false, code: 'bad_request', message: req.error.message }));
            return;
          }
          const resp = await dispatchRpc(req.data, {
            engine,
            kernel,
            processRunner,
            connectors,
            mcpManager,
            oauthStates,
            activeBatches,
            activeEvalRuns,
            activePlaybookImports,
            activeTabularRuns,
            broadcast,
            getBaseUrl: () => `${httpScheme}://127.0.0.1:${server.port}`,
            secrets,
            env,
            vaultState,
            registerInRegistry: opts.writeStateFile || opts.registerInRegistry,
            wordSessions,
          });
          ws.send(JSON.stringify(resp));
        },
      },
    });
  } catch (err) {
    kernel.close();
    engine.close();
    throw err;
  }

  // Port bind succeeded — now safely reconcile stale dead-PID runs, clean expired playbook staging, warm FTS5 index, verify persisted Ollama models, and connect enabled external MCP servers (H3, H6, H10, M2).
  engine.db.reconcileStaleRuns();
  cleanupExpiredPlaybookImports(engine.workspace);
  await refreshOllamaDriversLocality(engine.router).catch(() => {});
  void engine.reindex().catch(() => {});
  void mcpManager.connectAllEnabled().catch(() => {});

  // Live Word Cmd+S file watcher: notices when the lawyer edits a Counsel OS redline in Word and broadcasts `matter.wordEdited`.
  let mattersWatcher: FSWatcher | null = null;
  let watchTimer: ReturnType<typeof setTimeout> | null = null;
  const notifiedWordHashes = new Map<string, string>();
  const mattersAbsDir = join(engine.workspace.root, 'matters');
  try {
    mkdirSync(mattersAbsDir, { recursive: true, mode: 0o700 });
    // M1: Do NOT filter by `.docx` filename because Word saves via atomic temp-file rename (`~WRD.tmp` -> `A.docx`)
    // and macOS fs.watch reports only the temp filename. Rely on debounce + SHA-256 comparison instead!
    mattersWatcher = watch(mattersAbsDir, { recursive: process.platform !== 'linux' }, () => {
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        // An edit of matter.md in any editor can tighten the policy of a law pack that runs now (M3).
        processRunner.abortRunsWithStalePolicy();
        try {
          const edits = detectWordEdits(engine.workspace);
          for (const edit of edits) {
            if (notifiedWordHashes.get(edit.path) !== edit.currentSha256) {
              notifiedWordHashes.set(edit.path, edit.currentSha256);
              broadcast({ event: 'matter.wordEdited', payload: edit });
            }
          }
        } catch {
          /* non-fatal watcher scan */
        }
      }, 650);
    });
    mattersWatcher.on('error', () => {
      /* ignore transient watcher error */
    });
  } catch {
    mattersWatcher = null;
  }

  const port = server.port ?? 0;
  const statePath = daemonStatePath(engine.workspace.root, env);
  if (opts.writeStateFile) {
    writeFileAtomic(
      statePath,
      JSON.stringify(
        { port, token, workspaceRoot: engine.workspace.root, pid: process.pid, startedAt: new Date().toISOString() },
        null,
        2,
      ),
      { mode: 0o600, dirMode: 0o700 },
    );
  }

  return {
    port,
    url: `${httpScheme}://127.0.0.1:${port}`,
    wsUrl: `${wsScheme}://127.0.0.1:${port}/ws`,
    token,
    engine,
    kernel,
    processRunner,
    connectors,
    mcpManager,
    get vault() {
      return sanitizeVaultManifest(vaultState.manifest);
    },
    vaultSecrets: secrets,
    async stop() {
      unsubscribe();
      if (watchTimer) clearTimeout(watchTimer);
      if (mattersWatcher) {
        try {
          mattersWatcher.close();
        } catch {
          /* ignore */
        }
        mattersWatcher = null;
      }
      for (const ac of activeBatches.values()) ac.abort(new Error('daemon stopping'));
      activeBatches.clear();
      for (const ac of activeEvalRuns.values()) ac.abort(new Error('daemon stopping'));
      activeEvalRuns.clear();
      for (const ac of activePlaybookImports.values()) ac.abort(new Error('daemon stopping'));
      activePlaybookImports.clear();
      for (const entry of activeTabularRuns.values()) entry.ac.abort(new Error('daemon stopping'));
      activeTabularRuns.clear();
      wordSessions.clear();
      processRunner.abortRuns({ reason: 'daemon stopping' });
      await mcpManager.closeAll();
      for (const ws of sockets) ws.close();
      sockets.clear();
      server.stop(true);
      kernel.close();
      engine.close();
      // Delete per-workspace state file ONLY if our PID and token still match (M5).
      if (opts.writeStateFile && existsSync(statePath)) {
        try {
          const cur = JSON.parse(readFileSync(statePath, 'utf8')) as { pid?: number; token?: string };
          if (cur.pid === process.pid && cur.token === token) {
            rmSync(statePath, { force: true });
          }
        } catch {
          /* ignore */
        }
      }
    },
  };
}
