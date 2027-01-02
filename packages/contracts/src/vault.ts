import { z } from 'zod';
import { MatterLocality } from './policy';
import { isAllowedBaseURL, ReasoningEffort } from './providers';

/**
 * Sovereign Vault classification:
 * - `company`: an organization / in-house legal vault (strictly isolated by default).
 * - `client`: an outside-counsel client vault (strictly isolated by default).
 * - `personal`: an individual / household vault.
 */
export const VaultKind = z.enum(['company', 'client', 'personal']);
export type VaultKind = z.infer<typeof VaultKind>;

/**
 * Maximum autonomy level permitted in this vault:
 * - `L1`: assisted workbench; human drives every step.
 * - `L2`: supervised autopilot; pauses at approval gates and records overrides.
 * - `L3`: hands-off bounded processes within standing policy.
 */
export const AutonomyCeiling = z.enum(['L1', 'L2', 'L3']);
export type AutonomyCeiling = z.infer<typeof AutonomyCeiling>;

/**
 * Credential fallback policy for provider/search API keys:
 * - `isolated`: zero fallback to shared/global keys (strict vault-only Keychain scope).
 * - `shared_local_only`: local/personal API keys may fall back to shared Keychain entries;
 *   OAuth tokens (`google_drive`, `microsoft_365`) and external MCP credentials are ALWAYS
 *   strictly vault-scoped regardless of this setting.
 */
export const CredentialScope = z.enum(['isolated', 'shared_local_only']);
export type CredentialScope = z.infer<typeof CredentialScope>;

export const VaultId = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/i, 'vault id must be alphanumeric with dashes/underscores');
export type VaultId = z.infer<typeof VaultId>;

export const VaultActorIdentity = z.object({
  name: z.string().trim().min(1).max(160),
  role: z.string().trim().max(120).optional(),
  capacity: z.string().trim().max(120).optional(),
  jurisdiction: z.string().trim().max(120).optional(),
  email: z.string().trim().max(200).optional(),
});
export type VaultActorIdentity = z.infer<typeof VaultActorIdentity>;

export const ConfiguredProviderEntry = z.object({
  id: z.string().min(3),
  baseURL: z.string().refine(isAllowedBaseURL, 'invalid baseURL').optional(),
  extra: z.record(z.string(), z.string()).optional(),
});
export type ConfiguredProvider = z.infer<typeof ConfiguredProviderEntry>;

export const ExternalMcpServerEntry = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i, 'id must be alphanumeric with dashes/underscores'),
    name: z.string().trim().min(1).max(120),
    transport: z.enum(['stdio', 'http']),
    command: z.string().trim().min(1).max(500).optional(),
    args: z.array(z.string().max(500)).max(32).optional(),
    url: z.string().refine(isAllowedBaseURL, 'MCP URL must be https:// or loopback http://').optional(),
    enabled: z.boolean().default(true),
    /** Declared locality; non-loopback HTTP servers are ALWAYS forced to 'cloud' at runtime. */
    locality: z.enum(['local', 'cloud']).default('cloud'),
    /** Fail-closed: external MCP tools require explicit approval for enterprise_only matters. */
    enterpriseApproved: z.boolean().default(false),
    /** Fail-closed: external MCP tools default to mutating unless marked read-only. */
    mutating: z.boolean().default(true),
  })
  .refine(
    v => (v.transport === 'stdio' ? Boolean(v.command) : Boolean(v.url)),
    'stdio MCP servers require command; http MCP servers require url',
  );
export type ExternalMcpServerConfig = z.infer<typeof ExternalMcpServerEntry>;

/**
 * Per-vault manifest persisted at `<workspaceRoot>/.counsel/vault.json` (0600).
 * Never stores secrets, OAuth tokens, or MCP credentials.
 */
export const VaultManifest = z.object({
  version: z.literal(1).default(1),
  id: VaultId,
  name: z.string().trim().min(1).max(120),
  kind: VaultKind.default('personal'),
  principal: z.string().trim().max(200).optional(),
  defaultLocality: MatterLocality.default('standard'),
  autonomyCeiling: AutonomyCeiling.default('L2'),
  defaultActor: VaultActorIdentity.optional(),
  credentialScope: CredentialScope.default('isolated'),
  defaultProvider: z.string().trim().min(1).optional(),
  reasoningEffort: ReasoningEffort.optional(),
  providers: z.array(ConfiguredProviderEntry).optional(),
  connectors: z.record(z.string(), z.boolean()).default({}),
  mcpServers: z.array(ExternalMcpServerEntry).default([]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type VaultManifest = z.infer<typeof VaultManifest>;

export const VaultRegistryEntry = z.object({
  id: VaultId,
  name: z.string().trim().min(1).max(120),
  kind: VaultKind,
  principal: z.string().trim().max(200).optional(),
  path: z.string().trim().min(1),
  defaultLocality: MatterLocality.default('standard'),
  autonomyCeiling: AutonomyCeiling.default('L2'),
  credentialScope: CredentialScope.default('isolated'),
  lastOpenedAt: z.string().optional(),
  createdAt: z.string().optional(),
});
export type VaultRegistryEntry = z.infer<typeof VaultRegistryEntry>;

export const VaultRegistry = z.object({
  version: z.literal(1).default(1),
  activeVaultId: z.string().optional(),
  vaults: z.array(VaultRegistryEntry).default([]),
});
export type VaultRegistry = z.infer<typeof VaultRegistry>;

/**
 * Live `vault.list` entry with a runtime `existsOnDisk` check.
 * `existsOnDisk` is computed on read and never persisted into `vaults.json`.
 */
export const VaultListEntry = VaultRegistryEntry.extend({
  existsOnDisk: z.boolean(),
});
export type VaultListEntry = z.infer<typeof VaultListEntry>;

export const VaultListResponse = z.object({
  version: z.literal(1).default(1),
  activeVaultId: z.string().optional(),
  vaults: z.array(VaultListEntry).default([]),
});
export type VaultListResponse = z.infer<typeof VaultListResponse>;

export const VaultExportEntry = z.object({
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
});
export type VaultExportEntry = z.infer<typeof VaultExportEntry>;

export const VaultExportManifest = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  vaultId: z.string(),
  vaultName: z.string(),
  kind: VaultKind,
  principal: z.string().optional(),
  defaultLocality: MatterLocality,
  autonomyCeiling: AutonomyCeiling,
  excluded: z.array(z.string()),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  files: z.array(VaultExportEntry),
});
export type VaultExportManifest = z.infer<typeof VaultExportManifest>;
