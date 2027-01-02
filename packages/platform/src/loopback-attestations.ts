import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isLoopbackURL } from '@counsel-os/contracts';
import { writeFileAtomic } from './atomic-write';
import { counselHome } from './home';

/**
 * Per-machine attestations for custom loopback AI gateways (e.g. local llama.cpp / vLLM /
 * custom-port Ollama), stored OUTSIDE every vault in `<counselHome>/loopback-attestations.json`.
 *
 * A vault folder can be shared, downloaded, or cloned from another machine, so `vault.json`
 * must NEVER be able to assert that a custom loopback endpoint is strictly local (M2).
 * Only an explicit operator attestation recorded on THIS machine grants `'local'` locality.
 */
const LoopbackAttestation = z.object({
  baseURL: z.string().min(1),
  attestedAt: z.string(),
});
export type LoopbackAttestation = z.infer<typeof LoopbackAttestation>;

export function loopbackAttestationsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(counselHome(env), 'loopback-attestations.json');
}

/**
 * Canonicalizes a loopback URL into a stable attestation key (`origin + normalized pathname`),
 * or returns `null` if the URL is invalid or not strictly loopback.
 */
export function normalizeLoopbackAttestationUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !isLoopbackURL(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

/** Reads per-machine loopback attestations. Missing or damaged files yield an empty list (fail closed). */
export function loadLoopbackAttestations(env: NodeJS.ProcessEnv = process.env): LoopbackAttestation[] {
  const file = loopbackAttestationsPath(env);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { attestations?: unknown };
    if (!Array.isArray(raw?.attestations)) return [];
    return raw.attestations.flatMap(item => {
      const parsed = LoopbackAttestation.safeParse(item);
      if (!parsed.success) return [];
      const canonical = normalizeLoopbackAttestationUrl(parsed.data.baseURL);
      if (!canonical) return [];
      return [{ baseURL: canonical, attestedAt: parsed.data.attestedAt }];
    });
  } catch {
    return [];
  }
}

function saveLoopbackAttestations(attestations: LoopbackAttestation[], env: NodeJS.ProcessEnv): void {
  writeFileAtomic(
    loopbackAttestationsPath(env),
    `${JSON.stringify({ version: 1, attestations }, null, 2)}\n`,
    { mode: 0o600, dirMode: 0o700 },
  );
}

/** True when `baseURL` has been explicitly attested as local-only on this machine. */
export function isLoopbackBaseUrlAttested(
  baseURL: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const canonical = normalizeLoopbackAttestationUrl(baseURL);
  if (!canonical) return false;
  return loadLoopbackAttestations(env).some(a => a.baseURL === canonical);
}

/** Records explicit operator attestation for a loopback gateway URL on this machine. */
export function attestLoopbackBaseUrl(
  baseURL: string,
  env: NodeJS.ProcessEnv = process.env,
): LoopbackAttestation {
  const canonical = normalizeLoopbackAttestationUrl(baseURL);
  if (!canonical) {
    throw new Error(`Cannot attest non-loopback URL "${baseURL}" as local-only.`);
  }
  const entry: LoopbackAttestation = {
    baseURL: canonical,
    attestedAt: new Date().toISOString(),
  };
  const others = loadLoopbackAttestations(env).filter(a => a.baseURL !== canonical);
  saveLoopbackAttestations([...others, entry], env);
  return entry;
}

/** Removes an earlier per-machine loopback attestation. Returns false if none existed. */
export function revokeLoopbackBaseUrl(
  baseURL: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const canonical = normalizeLoopbackAttestationUrl(baseURL);
  if (!canonical) return false;
  const existing = loadLoopbackAttestations(env);
  const kept = existing.filter(a => a.baseURL !== canonical);
  if (kept.length === existing.length) return false;
  saveLoopbackAttestations(kept, env);
  return true;
}
