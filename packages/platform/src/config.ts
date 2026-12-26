import { existsSync, readFileSync } from 'node:fs';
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

export function loadCounselConfig(env: NodeJS.ProcessEnv = process.env): CounselConfig {
  const file = configFilePath(env);
  if (!existsSync(file)) return CounselConfigSchema.parse({});
  try {
    return CounselConfigSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return CounselConfigSchema.parse({});
  }
}

export function saveCounselConfig(cfg: CounselConfig, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = CounselConfigSchema.parse(cfg);
  writeFileAtomic(configFilePath(env), JSON.stringify(parsed, null, 2), { mode: 0o600, dirMode: 0o700 });
}
