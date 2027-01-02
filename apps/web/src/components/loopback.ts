const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True when `raw` is a valid URL whose host is loopback (`127.0.0.1`, `localhost`, `[::1]`). */
export function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(raw.trim()).hostname);
  } catch {
    return false;
  }
}

/**
 * True when `(vendor, rawBaseUrl)` targets a custom loopback gateway that requires explicit
 * per-machine local-only attestation (`openai-compatible` on loopback, or `ollama`/`lmstudio`
 * on a non-default loopback protocol/port/path).
 */
export function isCustomLoopbackEndpoint(vendor: string, rawBaseUrl: string): boolean {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || !isLoopbackUrl(trimmed)) return false;
  if (vendor === 'openai-compatible') return true;
  if (vendor !== 'ollama' && vendor !== 'lmstudio') return false;
  try {
    const norm =
      vendor === 'ollama'
        ? trimmed.replace(/\/+$/, '').replace(/\/api$/, '')
        : trimmed.replace(/\/+$/, '');
    const actual = new URL(norm);
    const def = new URL(vendor === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234/v1');
    const portOf = (u: URL) => u.port || (u.protocol === 'https:' ? '443' : '80');
    return (
      actual.protocol !== def.protocol ||
      portOf(actual) !== portOf(def) ||
      actual.pathname.replace(/\/+$/, '') !== def.pathname.replace(/\/+$/, '')
    );
  } catch {
    return true;
  }
}

/**
 * Canonicalizes `(vendor, rawBaseUrl)` to match the daemon's per-machine attestation key
 * (`origin + normalized pathname`, stripping Ollama's `/api` suffix when present).
 */
export function canonicalLoopbackAttestationUrl(vendor: string, rawBaseUrl: string): string | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || !isLoopbackUrl(trimmed)) return null;
  try {
    const normalizedInput =
      vendor === 'ollama' ? trimmed.replace(/\/+$/, '').replace(/\/api$/, '') : trimmed;
    const parsed = new URL(normalizedInput);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

/** True when `(vendor, rawBaseUrl)` matches a loopback URL already attested on this machine. */
export function isLoopbackEndpointAttested(
  vendor: string,
  rawBaseUrl: string,
  attestedUrls: readonly string[],
): boolean {
  const canonical = canonicalLoopbackAttestationUrl(vendor, rawBaseUrl);
  if (!canonical) return false;
  return attestedUrls.includes(canonical);
}
