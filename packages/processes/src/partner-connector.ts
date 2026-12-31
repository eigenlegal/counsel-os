import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  isAllowedBaseURL,
  MatterLocality,
  PrivacyViolationError,
} from '@counsel-os/contracts';
import {
  KernelEntityId,
  NormHierarchy,
  NormVerificationStatus,
  type UpsertNormInput,
} from '@counsel-os/kernel';
import {
  isStrictlyVaultScopedKey,
  vaultSecretKey,
  type SecretStore,
} from '@counsel-os/platform';
import {
  recordProvenanceReceipt,
  sha256Hex,
  type ProvenanceActorRef,
  type ProvenanceReceipt,
  type WorkspaceStore,
} from '@counsel-os/storage';

const PARTNER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

export const PartnerAuthType = z.enum(['none', 'api_key', 'oauth']);
export type PartnerAuthType = z.infer<typeof PartnerAuthType>;

export const PartnerLocality = z.enum(['local', 'cloud']);
export type PartnerLocality = z.infer<typeof PartnerLocality>;

export const PartnerRateLimit = z.object({
  requestsPerMinute: z.number().int().positive().max(10_000),
  burst: z.number().int().positive().max(1_000).optional(),
  concurrency: z.number().int().positive().max(64).optional(),
});
export type PartnerRateLimit = z.infer<typeof PartnerRateLimit>;

/**
 * Declarative zero-data-custody PartnerConnector / NormSource manifest.
 *
 * Queries execute directly from the user's machine to the legal data partner
 * (or a local store/publisher) with zero Counsel OS intermediary server.
 * Credentials live strictly in the vault-scoped Keychain namespace
 * (`vault:<vaultId>:<keychainKey>`).
 */
export const ConnectorManifest = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(PARTNER_ID_RE, 'connector id must be alphanumeric with dots, dashes, or underscores'),
    version: z.string().trim().min(1).max(40).default('1.0.0'),
    name: z.string().trim().min(1).max(160),
    publisher: z.string().trim().min(1).max(160),
    domain: z.string().trim().min(1).max(120),
    description: z.string().trim().max(600).optional(),
    authType: PartnerAuthType,
    /**
     * Vault-scoped Keychain key name (e.g. `partner:courtlistener` or `oauth:partner_docket`).
     * Automatically scoped to `vault:<vaultId>:<keychainKey>` by `createVaultSecretStore`.
     */
    keychainKey: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(
        v => !v.includes('\0') && !v.includes('\n') && !v.includes('\r') && !v.toLowerCase().startsWith('vault:'),
        'keychainKey cannot contain control characters or nested vault: prefix',
      )
      .refine(
        v => v.toLowerCase().startsWith('partner:') || v.toLowerCase().startsWith('oauth:'),
        'keychainKey must start with "partner:" or "oauth:" to enforce strict vault isolation',
      )
      .optional(),
    signupUrl: z.string().trim().refine(isSafeHttpsUrl, 'signupUrl must be an https:// URL').optional(),
    docsUrl: z.string().trim().refine(isSafeHttpsUrl, 'docsUrl must be an https:// URL').optional(),
    endpointUrl: z
      .string()
      .trim()
      .refine(isAllowedBaseURL, 'endpointUrl must be https:// or loopback http://')
      .optional(),
    rateLimit: PartnerRateLimit,
    locality: PartnerLocality,
    zeroDataCustody: z.literal(true).default(true),
    /** Fail-closed for `enterprise_only` matters unless explicitly approved. */
    enterpriseApproved: z.boolean().default(false),
  })
  .refine(
    v => v.authType === 'none' || Boolean(v.keychainKey),
    'connectors with api_key or oauth authType must declare a vault-scoped keychainKey',
  );
export type ConnectorManifest = z.infer<typeof ConnectorManifest>;

export const PartnerCitationRecord = z.object({
  id: KernelEntityId.optional(),
  connectorId: z.string().trim().min(1).max(80),
  publisher: z.string().trim().min(1).max(160),
  citation: z.string().trim().min(1).max(300),
  title: z.string().trim().max(240).optional(),
  jurisdiction: z.string().trim().min(1).max(120),
  hierarchy: NormHierarchy,
  url: z.string().trim().min(1).max(600),
  versionDate: z.string().trim().min(1).max(64),
  retrievedAt: z.string().trim().min(1).max(64),
  bodyText: z.string().min(1).max(200_000),
  excerpt: z.string().max(1000).optional(),
  effectiveFrom: z.string().trim().max(64).optional(),
  effectiveTo: z.string().trim().max(64).optional(),
  verificationStatus: NormVerificationStatus.default('verified_live'),
  rawSha256: z.string().regex(SHA256_RE, 'rawSha256 must be a 64-char lowercase hex digest').optional(),
});
export type PartnerCitationRecord = z.infer<typeof PartnerCitationRecord>;

export interface PartnerNormQuery {
  query: string;
  jurisdiction?: string;
  citations?: string[];
  asOf?: string;
  limit?: number;
  params?: Record<string, unknown>;
}

export interface PartnerQueryContext {
  vaultId: string;
  matterId?: string;
  matterLocality: MatterLocality;
  credential: string | null;
  now: Date;
}

export interface PartnerCitationProvenanceAdapter {
  /** Maps a partner citation record into a canonical `@counsel-os/kernel` Norm upsert payload. */
  toNormInput(
    record: PartnerCitationRecord,
    opts?: { matterId?: string; receiptPath?: string; receiptHash?: string },
  ): UpsertNormInput;
  /**
   * Persists the retrieved partner citation payload inside the matter folder and records
   * a hash-chained `ProvenanceReceipt` in `matters/<matterId>/provenance.json`.
   */
  recordProvenance(
    workspace: WorkspaceStore,
    matterId: string,
    record: PartnerCitationRecord,
    opts?: {
      matterLocality?: MatterLocality;
      actor?: ProvenanceActorRef;
      hmacKey?: string;
    },
  ): { artifactPath: string; receipt: ProvenanceReceipt };
}

export interface PartnerConnectorPlugin {
  readonly manifest: ConnectorManifest;
  query(request: PartnerNormQuery, ctx: PartnerQueryContext): Promise<PartnerCitationRecord[]> | PartnerCitationRecord[];
  readonly provenanceAdapter?: PartnerCitationProvenanceAdapter;
}

/** Computes a deterministic SHA-256 digest of a partner citation payload. */
export function computeCitationSha256(record: Pick<PartnerCitationRecord, 'connectorId' | 'citation' | 'versionDate' | 'bodyText'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        connectorId: record.connectorId,
        citation: record.citation,
        versionDate: record.versionDate,
        bodyText: record.bodyText,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Resolves the vault-scoped Keychain key name (`vault:<vaultId>:<keychainKey>`)
 * for a PartnerConnector manifest. Always strictly vault-scoped.
 */
export function resolvePartnerVaultKeychainKey(vaultId: string, manifest: ConnectorManifest): string | null {
  if (!manifest.keychainKey) return null;
  if (!isStrictlyVaultScopedKey(manifest.keychainKey)) {
    throw new Error(
      `Partner connector "${manifest.id}" keychainKey "${manifest.keychainKey}" is not strictly vault-scoped.`,
    );
  }
  return vaultSecretKey(vaultId, manifest.keychainKey);
}

/**
 * Reads the partner connector's credential strictly from the vault-scoped `SecretStore`.
 * Never falls back to global/unscoped keys or environment variables.
 */
export function readPartnerCredential(
  manifest: ConnectorManifest,
  vaultSecrets?: SecretStore,
): string | null {
  if (manifest.authType === 'none') return null;
  if (!manifest.keychainKey) {
    throw new Error(`Partner connector "${manifest.id}" requires authType="${manifest.authType}" without a keychainKey.`);
  }
  if (!vaultSecrets) return null;
  return vaultSecrets.get(manifest.keychainKey);
}

/**
 * Enforces hard per-matter privacy walls before any PartnerConnector query leaves the machine.
 * Local partner connectors (`locality === 'local'`) are always permitted; cloud connectors are
 * blocked on `local_only` matters and require `enterpriseApproved: true` on `enterprise_only` matters.
 */
export function assertPartnerConnectorAllowed(
  manifest: ConnectorManifest,
  matterLocality: MatterLocality,
): void {
  if (manifest.locality === 'local') return;
  if (matterLocality === 'local_only') {
    throw new PrivacyViolationError(
      `Partner connector "${manifest.id}" (${manifest.publisher}) is a cloud connector and is blocked for this local-only matter.`,
    );
  }
  if (matterLocality === 'enterprise_only' && !manifest.enterpriseApproved) {
    throw new PrivacyViolationError(
      `Partner connector "${manifest.id}" (${manifest.publisher}) is not marked enterprise-approved for this enterprise-only matter.`,
    );
  }
}

function safeSlug(raw: string, maxLen = 40): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned || 'citation';
}

/**
 * Canonical default `ProvenanceReceipt` adapter for PartnerConnector / NormSource plugins.
 * Writes an immutable JSON authority snapshot inside `matters/<matterId>/authorities/`
 * and appends a hash-chained `ProvenanceReceipt` to `matters/<matterId>/provenance.json`.
 */
export const defaultPartnerCitationProvenanceAdapter: PartnerCitationProvenanceAdapter = {
  toNormInput(record, opts = {}) {
    const parsed = PartnerCitationRecord.parse(record);
    const digest = parsed.rawSha256 ?? computeCitationSha256(parsed);
    const deterministicId =
      parsed.id ?? `norm:${safeSlug(parsed.connectorId, 24)}:${safeSlug(parsed.citation, 40)}:${digest.slice(0, 8)}`;
    return {
      id: deterministicId,
      ...(opts.matterId ? { matterId: opts.matterId } : {}),
      ...(parsed.title ? { title: parsed.title } : {}),
      jurisdiction: parsed.jurisdiction,
      hierarchy: parsed.hierarchy,
      citation: parsed.citation,
      summary: (parsed.excerpt ?? parsed.bodyText).slice(0, 4000),
      ...(parsed.effectiveFrom ? { effectiveFrom: parsed.effectiveFrom } : {}),
      ...(parsed.effectiveTo ? { effectiveTo: parsed.effectiveTo } : {}),
      verificationStatus: parsed.verificationStatus,
      sourceRef: {
        kind: opts.receiptPath ? 'provenance_receipt' : 'authority_receipt',
        uri: opts.receiptPath ?? parsed.url,
        label: `${parsed.publisher} — ${parsed.citation}${opts.receiptHash ? ` (receipt:${opts.receiptHash.slice(0, 12)})` : ''}`,
        excerpt: (parsed.excerpt ?? parsed.bodyText).slice(0, 1000),
      },
    };
  },

  recordProvenance(workspace, matterId, record, opts = {}) {
    const parsed = PartnerCitationRecord.parse(record);
    const rawSha256 = parsed.rawSha256 ?? computeCitationSha256(parsed);
    const payload = {
      version: 1,
      zeroDataCustody: true,
      connectorId: parsed.connectorId,
      publisher: parsed.publisher,
      citation: parsed.citation,
      ...(parsed.title ? { title: parsed.title } : {}),
      jurisdiction: parsed.jurisdiction,
      hierarchy: parsed.hierarchy,
      url: parsed.url,
      versionDate: parsed.versionDate,
      retrievedAt: parsed.retrievedAt,
      verificationStatus: parsed.verificationStatus,
      ...(parsed.effectiveFrom ? { effectiveFrom: parsed.effectiveFrom } : {}),
      ...(parsed.effectiveTo ? { effectiveTo: parsed.effectiveTo } : {}),
      rawSha256,
      bodyText: parsed.bodyText,
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const bytes = new TextEncoder().encode(serialized);
    const artifactPath = `matters/${matterId}/authorities/partner-${safeSlug(parsed.connectorId, 24)}-${rawSha256.slice(0, 12)}.json`;
    // Write deterministically; identical content is idempotent so prior receipts remain verified.
    if (!workspace.exists(artifactPath) || sha256Hex(workspace.readBytes(artifactPath)) !== sha256Hex(bytes)) {
      workspace.writeText(artifactPath, serialized);
    }
    const receipt = recordProvenanceReceipt(workspace, {
      matterId,
      artifactPath,
      artifactKind: 'brief',
      artifactBytes: bytes,
      tool: `partner_connector:${parsed.connectorId}`,
      modelLocality: 'local',
      ...(opts.actor ? { actor: opts.actor } : {}),
      ...(opts.matterLocality ? { matterLocality: opts.matterLocality } : {}),
      ...(opts.hmacKey ? { hmacKey: opts.hmacKey } : {}),
    });
    return { artifactPath, receipt };
  },
};

/** Built-in declarative manifests for Counsel OS primary-law connectors (direct client-to-publisher). */
export const BUILTIN_PARTNER_MANIFESTS: readonly ConnectorManifest[] = [
  ConnectorManifest.parse({
    id: 'ecfr',
    version: '1.0.0',
    name: 'eCFR (Federal Regulations)',
    publisher: 'Office of the Federal Register (NARA)',
    domain: 'us_federal_regulations',
    description: 'Direct XML lookup against the U.S. Code of Federal Regulations with currency dates.',
    authType: 'none',
    docsUrl: 'https://www.ecfr.gov/developers/documentation/api/v1',
    endpointUrl: 'https://www.ecfr.gov',
    rateLimit: { requestsPerMinute: 60, burst: 10, concurrency: 4 },
    locality: 'cloud',
    zeroDataCustody: true,
    enterpriseApproved: false,
  }),
  ConnectorManifest.parse({
    id: 'uscode',
    version: '1.0.0',
    name: 'U.S. Code (Federal Statutes)',
    publisher: 'U.S. House Office of the Law Revision Counsel',
    domain: 'us_federal_statutes',
    description: 'Direct retrieval of U.S. Code sections with public law currency metadata.',
    authType: 'none',
    docsUrl: 'https://uscode.house.gov',
    endpointUrl: 'https://uscode.house.gov',
    rateLimit: { requestsPerMinute: 30, burst: 5, concurrency: 2 },
    locality: 'cloud',
    zeroDataCustody: true,
    enterpriseApproved: false,
  }),
  ConnectorManifest.parse({
    id: 'courtlistener',
    version: '1.0.0',
    name: 'CourtListener (Case Law)',
    publisher: 'Free Law Project',
    domain: 'us_case_law',
    description: 'Direct federal and state judicial opinion search using a vault-scoped API token.',
    authType: 'api_key',
    keychainKey: 'partner:courtlistener',
    signupUrl: 'https://www.courtlistener.com/sign-in/',
    docsUrl: 'https://www.courtlistener.com/help/api/',
    endpointUrl: 'https://www.courtlistener.com',
    rateLimit: { requestsPerMinute: 60, burst: 10, concurrency: 4 },
    locality: 'cloud',
    zeroDataCustody: true,
    enterpriseApproved: false,
  }),
  ConnectorManifest.parse({
    id: 'edgar',
    version: '1.0.0',
    name: 'SEC EDGAR (Filings & Precedent)',
    publisher: 'U.S. Securities and Exchange Commission',
    domain: 'securities_filings',
    description: 'Direct public SEC filing and Exhibit 10 material contract lookup.',
    authType: 'none',
    docsUrl: 'https://www.sec.gov/os/accessing-edgar-data',
    endpointUrl: 'https://data.sec.gov',
    rateLimit: { requestsPerMinute: 60, burst: 8, concurrency: 2 },
    locality: 'cloud',
    zeroDataCustody: true,
    enterpriseApproved: false,
  }),
];

/**
 * Local in-process rate & concurrency limiter enforcing a connector's declared
 * `rateLimit.requestsPerMinute`, `rateLimit.burst`, and `rateLimit.concurrency`
 * directly on the user's machine.
 */
export class PartnerRateLimiter {
  private readonly timestamps = new Map<string, number[]>();
  private readonly burstBuckets = new Map<string, { tokens: number; lastRefillMs: number }>();
  private readonly inFlight = new Map<string, number>();

  acquireConcurrency(manifest: ConnectorManifest): void {
    const maxConcurrency = manifest.rateLimit.concurrency;
    if (maxConcurrency === undefined) return;
    const active = this.inFlight.get(manifest.id) ?? 0;
    if (active >= maxConcurrency) {
      throw new Error(
        `Partner connector "${manifest.id}" concurrency limit exceeded (max ${maxConcurrency} in-flight requests). Wait before retrying.`,
      );
    }
    this.inFlight.set(manifest.id, active + 1);
  }

  releaseConcurrency(manifest: ConnectorManifest): void {
    if (manifest.rateLimit.concurrency === undefined) return;
    const active = this.inFlight.get(manifest.id) ?? 0;
    if (active <= 1) {
      this.inFlight.delete(manifest.id);
    } else {
      this.inFlight.set(manifest.id, active - 1);
    }
  }

  consume(manifest: ConnectorManifest, nowMs = Date.now()): void {
    const windowStart = nowMs - 60_000;
    const prev = (this.timestamps.get(manifest.id) ?? []).filter(t => t > windowStart);
    const limit = manifest.rateLimit.requestsPerMinute;
    if (prev.length >= limit) {
      throw new Error(
        `Partner connector "${manifest.id}" rate limit exceeded (${limit} requests/min). Wait before retrying.`,
      );
    }

    const burstLimit = manifest.rateLimit.burst;
    if (burstLimit !== undefined) {
      const refillPerMs = limit / 60_000;
      const existing = this.burstBuckets.get(manifest.id) ?? {
        tokens: burstLimit,
        lastRefillMs: nowMs,
      };
      const elapsedMs = Math.max(0, nowMs - existing.lastRefillMs);
      const refilled = Math.min(burstLimit, existing.tokens + elapsedMs * refillPerMs);
      if (refilled < 1) {
        throw new Error(
          `Partner connector "${manifest.id}" rate limit burst exceeded (max burst ${burstLimit}). Wait before retrying.`,
        );
      }
      this.burstBuckets.set(manifest.id, {
        tokens: refilled - 1,
        lastRefillMs: nowMs,
      });
    }

    prev.push(nowMs);
    this.timestamps.set(manifest.id, prev);
  }

  remaining(manifest: ConnectorManifest, nowMs = Date.now()): number {
    const windowStart = nowMs - 60_000;
    const active = (this.timestamps.get(manifest.id) ?? []).filter(t => t > windowStart).length;
    const rpmRemaining = Math.max(0, manifest.rateLimit.requestsPerMinute - active);
    const burstLimit = manifest.rateLimit.burst;
    if (burstLimit === undefined) return rpmRemaining;
    const existing = this.burstBuckets.get(manifest.id);
    if (!existing) return Math.min(rpmRemaining, burstLimit);
    const refillPerMs = manifest.rateLimit.requestsPerMinute / 60_000;
    const elapsedMs = Math.max(0, nowMs - existing.lastRefillMs);
    const refilled = Math.min(burstLimit, existing.tokens + elapsedMs * refillPerMs);
    return Math.min(rpmRemaining, Math.floor(refilled));
  }
}

export interface ExecutedPartnerQueryResult {
  manifest: ConnectorManifest;
  records: PartnerCitationRecord[];
  norms: UpsertNormInput[];
  receipts: Array<{ citation: string; artifactPath: string; receipt: ProvenanceReceipt }>;
}

/**
 * Registry of zero-data-custody PartnerConnector plugins.
 * Enforces privacy locality, vault-scoped Keychain lookup, local rate limiting,
 * and automatic canonical citation ProvenanceReceipt generation.
 */
export class PartnerConnectorRegistry {
  private readonly plugins = new Map<string, PartnerConnectorPlugin>();
  private readonly manifests = new Map<string, ConnectorManifest>();
  private readonly rateLimiter = new PartnerRateLimiter();

  constructor(opts: { includeBuiltins?: boolean } = {}) {
    if (opts.includeBuiltins !== false) {
      for (const m of BUILTIN_PARTNER_MANIFESTS) {
        this.manifests.set(m.id, m);
      }
    }
  }

  registerManifest(manifest: ConnectorManifest): ConnectorManifest {
    const parsed = ConnectorManifest.parse(manifest);
    this.manifests.set(parsed.id, parsed);
    return parsed;
  }

  registerPlugin(plugin: PartnerConnectorPlugin): ConnectorManifest {
    if (typeof plugin.query !== 'function') {
      throw new Error(
        `Partner connector plugin "${plugin.manifest?.id ?? 'unknown'}" must implement a query() method.`,
      );
    }
    const parsed = ConnectorManifest.parse(plugin.manifest);
    const validated: PartnerConnectorPlugin = {
      manifest: parsed,
      query: (request, ctx) => plugin.query(request, ctx),
      ...(plugin.provenanceAdapter ? { provenanceAdapter: plugin.provenanceAdapter } : {}),
    };
    this.manifests.set(parsed.id, parsed);
    this.plugins.set(parsed.id, validated);
    return parsed;
  }

  getManifest(id: string): ConnectorManifest | null {
    return this.manifests.get(id) ?? null;
  }

  getPlugin(id: string): PartnerConnectorPlugin | null {
    return this.plugins.get(id) ?? null;
  }

  listManifests(): ConnectorManifest[] {
    return [...this.manifests.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  listPlugins(): PartnerConnectorPlugin[] {
    return [...this.plugins.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  async executeQuery(input: {
    connectorId: string;
    query: PartnerNormQuery;
    vaultId: string;
    matterId?: string;
    matterLocality: MatterLocality;
    vaultSecrets?: SecretStore;
    workspace?: WorkspaceStore;
    actor?: ProvenanceActorRef;
    now?: Date;
  }): Promise<ExecutedPartnerQueryResult> {
    const plugin = this.plugins.get(input.connectorId);
    if (!plugin) {
      throw new Error(`Partner connector plugin "${input.connectorId}" is not registered.`);
    }
    const manifest = plugin.manifest;
    assertPartnerConnectorAllowed(manifest, input.matterLocality);

    const credential = readPartnerCredential(manifest, input.vaultSecrets);
    if (manifest.authType !== 'none' && !credential) {
      throw new Error(
        `Partner connector "${manifest.id}" (${manifest.publisher}) requires ${manifest.authType} credential at vault Keychain key "${manifest.keychainKey}".`,
      );
    }

    const now = input.now ?? new Date();
    this.rateLimiter.acquireConcurrency(manifest);
    let rawRecords: PartnerCitationRecord[];
    try {
      this.rateLimiter.consume(manifest, now.getTime());
      rawRecords = await plugin.query(input.query, {
        vaultId: input.vaultId,
        matterId: input.matterId,
        matterLocality: input.matterLocality,
        credential,
        now,
      });
    } finally {
      this.rateLimiter.releaseConcurrency(manifest);
    }

    const adapter = plugin.provenanceAdapter ?? defaultPartnerCitationProvenanceAdapter;
    const records: PartnerCitationRecord[] = [];
    const norms: UpsertNormInput[] = [];
    const receipts: Array<{ citation: string; artifactPath: string; receipt: ProvenanceReceipt }> = [];

    for (const raw of rawRecords) {
      const parsed = PartnerCitationRecord.parse({
        ...raw,
        connectorId: raw.connectorId || manifest.id,
        publisher: raw.publisher || manifest.publisher,
      });
      const enriched: PartnerCitationRecord = {
        ...parsed,
        rawSha256: parsed.rawSha256 ?? computeCitationSha256(parsed),
      };
      records.push(enriched);

      let receiptPath: string | undefined;
      let receiptHash: string | undefined;
      if (input.workspace && input.matterId) {
        const recorded = adapter.recordProvenance(input.workspace, input.matterId, enriched, {
          matterLocality: input.matterLocality,
          actor: input.actor,
        });
        receiptPath = recorded.artifactPath;
        receiptHash = recorded.receipt.receiptHash;
        receipts.push({
          citation: enriched.citation,
          artifactPath: recorded.artifactPath,
          receipt: recorded.receipt,
        });
      }

      norms.push(
        adapter.toNormInput(enriched, {
          matterId: input.matterId,
          receiptPath,
          receiptHash,
        }),
      );
    }

    return { manifest, records, norms, receipts };
  }
}
