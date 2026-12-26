import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isAllowedBaseURL } from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';

const ConfiguredProviderEntry = z.object({
  id: z.string().min(3),
  baseURL: z.string().refine(isAllowedBaseURL, 'invalid baseURL').optional(),
  extra: z.record(z.string(), z.string()).optional(),
});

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

export const CounselConfigSchema = z.object({
  version: z.literal(2).default(2),
  defaultProvider: z.string().optional(),
  providers: z.array(ConfiguredProviderEntry).default([]),
  connectors: z.record(z.string(), z.boolean()).default({}),
  mcpServers: z.array(ExternalMcpServerEntry).default([]),
});

export type ConfiguredProvider = z.infer<typeof ConfiguredProviderEntry>;
export type ExternalMcpServerConfig = z.infer<typeof ExternalMcpServerEntry>;
export type CounselConfig = z.infer<typeof CounselConfigSchema>;

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(counselHome(env), 'config.json');
}

function backupCorruptConfig(file: string): void {
  try {
    if (existsSync(file)) {
      copyFileSync(file, `${file}.bak`);
    }
  } catch {
    /* non-fatal */
  }
}

/**
 * Loads `<counselHome>/config.json` resiliently: validates each provider,
 * connector toggle, and MCP server row independently so one malformed entry
 * NEVER wipes out valid provider or connector settings, and creates a `.bak`
 * copy whenever invalid data is encountered (M2).
 */
export function loadCounselConfig(env: NodeJS.ProcessEnv = process.env): CounselConfig {
  const file = configFilePath(env);
  if (!existsSync(file)) return CounselConfigSchema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    backupCorruptConfig(file);
    return CounselConfigSchema.parse({});
  }
  const direct = CounselConfigSchema.safeParse(raw);
  if (direct.success) return direct.data;

  backupCorruptConfig(file);
  if (!raw || typeof raw !== 'object') return CounselConfigSchema.parse({});
  const obj = raw as Record<string, unknown>;

  const providers: ConfiguredProvider[] = [];
  if (Array.isArray(obj['providers'])) {
    for (const item of obj['providers']) {
      const p = ConfiguredProviderEntry.safeParse(item);
      if (p.success) providers.push(p.data);
    }
  }

  const connectors: Record<string, boolean> = {};
  if (obj['connectors'] && typeof obj['connectors'] === 'object' && !Array.isArray(obj['connectors'])) {
    for (const [k, v] of Object.entries(obj['connectors'] as Record<string, unknown>)) {
      if (typeof v === 'boolean') connectors[k] = v;
    }
  }

  const mcpServers: ExternalMcpServerConfig[] = [];
  if (Array.isArray(obj['mcpServers'])) {
    for (const item of obj['mcpServers']) {
      const m = ExternalMcpServerEntry.safeParse(item);
      if (m.success) mcpServers.push(m.data);
    }
  }

  const defaultProvider =
    typeof obj['defaultProvider'] === 'string' && obj['defaultProvider'].trim()
      ? obj['defaultProvider'].trim()
      : undefined;

  return {
    version: 2,
    ...(defaultProvider ? { defaultProvider } : {}),
    providers,
    connectors,
    mcpServers,
  };
}

export function saveCounselConfig(cfg: CounselConfig, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = CounselConfigSchema.parse(cfg);
  writeFileAtomic(configFilePath(env), JSON.stringify(parsed, null, 2), { mode: 0o600, dirMode: 0o700 });
}
