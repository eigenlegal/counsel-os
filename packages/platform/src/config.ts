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

export const CounselConfigSchema = z.object({
  version: z.literal(2).default(2),
  defaultProvider: z.string().optional(),
  providers: z.array(ConfiguredProviderEntry).default([]),
  connectors: z.record(z.string(), z.boolean()).default({}),
});

export type ConfiguredProvider = z.infer<typeof ConfiguredProviderEntry>;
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
