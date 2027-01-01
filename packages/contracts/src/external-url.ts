/** A longer link can hide its real target, or carry document text out in its query. */
export const MAX_EXTERNAL_URL_LENGTH = 2048;

export interface ExternalUrl {
  /** The full normalized address. It is ASCII only, so a look-alike host shows as `xn--`. */
  href: string;
  host: string;
}

/**
 * Parses a link that can come from a model or a document. Returns `null` unless it is an absolute http(s)
 * address that the user can examine: no user name before the host, and not longer than the limit.
 */
export function parseExternalUrl(raw: unknown): ExternalUrl | null {
  if (typeof raw !== 'string') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // `https://bank.example@other.example/` looks like the first host but opens the second one.
  if (url.username || url.password) return null;
  if (!url.host || url.href.length > MAX_EXTERNAL_URL_LENGTH) return null;
  return { href: url.href, host: url.host };
}

/** Writes control, direction, and non-ASCII characters as `\u` escapes, so untrusted text shows what it is. */
export function escapeUntrustedText(raw: string): string {
  return raw.replace(/[^\x20-\x7e]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
