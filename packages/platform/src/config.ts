import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ConfiguredProviderEntry,
  ExternalMcpServerEntry,
  ReasoningEffort,
  type ConfiguredProvider,
  type ExternalMcpServerConfig,
} from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';

export { ConfiguredProviderEntry, ExternalMcpServerEntry };
export type { ConfiguredProvider, ExternalMcpServerConfig };

export const CounselConfigSchema = z.object({
  version: z.literal(2).default(2),
  defaultProvider: z.string().optional(),
  reasoningEffort: ReasoningEffort.optional(),
  providers: z.array(ConfiguredProviderEntry).default([]),
  connectors: z.record(z.string(), z.boolean()).default({}),
  mcpServers: z.array(ExternalMcpServerEntry).default([]),
});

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
  const parsedEffort = ReasoningEffort.safeParse(obj['reasoningEffort']);

  return {
    version: 2,
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(parsedEffort.success ? { reasoningEffort: parsedEffort.data } : {}),
    providers,
    connectors,
    mcpServers,
  };
}

export function saveCounselConfig(cfg: CounselConfig, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = CounselConfigSchema.parse(cfg);
  writeFileAtomic(configFilePath(env), JSON.stringify(parsed, null, 2), { mode: 0o600, dirMode: 0o700 });
}
