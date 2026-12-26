import { createHash, randomBytes } from 'node:crypto';
import { readBoundedResponse } from '../authority/courtlistener';

export interface OAuthProviderConfig {
  id: 'google_drive' | 'microsoft_365';
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scopes: string[];
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
  tokenType?: string;
  tenant?: string;
}

export interface PendingOAuthState {
  providerId: 'google_drive' | 'microsoft_365';
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  tenant?: string;
  createdAt: number;
}

const MAX_TOKEN_RESPONSE_BYTES = 256_000;
const STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_TIMEOUT_MS = 15_000;

export function createPkceChallenge(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

/** Single-use CSRF state store with automatic expiration for loopback OAuth flows (H5). */
export class OAuthStateStore {
  private readonly pending = new Map<string, PendingOAuthState>();

  create(
    providerId: 'google_drive' | 'microsoft_365',
    redirectUri: string,
    meta: { clientId: string; clientSecret?: string; tenant?: string } = { clientId: '' },
  ): {
    state: string;
    codeChallenge: string;
  } {
    this.prune();
    const state = randomBytes(24).toString('base64url');
    const { verifier, challenge } = createPkceChallenge();
    this.pending.set(state, {
      providerId,
      codeVerifier: verifier,
      redirectUri,
      clientId: meta.clientId,
      ...(meta.clientSecret ? { clientSecret: meta.clientSecret } : {}),
      ...(meta.tenant ? { tenant: meta.tenant } : {}),
      createdAt: Date.now(),
    });
    return { state, codeChallenge: challenge };
  }

  consume(state: string): PendingOAuthState | null {
    this.prune();
    const entry = this.pending.get(state);
    if (!entry) return null;
    this.pending.delete(state);
    return entry;
  }

  private prune(): void {
    const cutoff = Date.now() - STATE_TTL_MS;
    for (const [k, v] of this.pending.entries()) {
      if (v.createdAt < cutoff) this.pending.delete(k);
    }
  }
}

export function buildOAuthAuthorizeUrl(
  cfg: OAuthProviderConfig,
  opts: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(cfg.authorizeUrl);
  if (url.protocol !== 'https:') throw new Error('OAuth authorizeUrl must use https://');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', cfg.scopes.join(' '));
  url.searchParams.set('state', opts.state);
  url.searchParams.set('code_challenge', opts.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (cfg.id === 'google_drive') {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
  }
  return url.toString();
}

export async function exchangeAuthorizationCode(
  cfg: OAuthProviderConfig,
  opts: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
    clientSecret?: string;
    tenant?: string;
    transport?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<OAuthTokens> {
  const tokenUrl = new URL(cfg.tokenUrl);
  if (tokenUrl.protocol !== 'https:') throw new Error('OAuth tokenUrl must use https://');
  const transport = opts.transport ?? fetch;
  const sig = opts.signal ?? AbortSignal.timeout(OAUTH_TIMEOUT_MS);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: cfg.clientId,
    code_verifier: opts.codeVerifier,
    ...(opts.clientSecret ? { client_secret: opts.clientSecret } : {}),
  });

  const res = await transport(tokenUrl.toString(), {
    method: 'POST',
    signal: sig,
    redirect: 'error',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const buf = await readBoundedResponse(res, MAX_TOKEN_RESPONSE_BYTES, sig);
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (${res.status})`);
  }
  const parsed = JSON.parse(buf.toString('utf8')) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  };
  if (!parsed.access_token) throw new Error('OAuth token response missing access_token');
  return {
    accessToken: parsed.access_token,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(typeof parsed.expires_in === 'number'
      ? { expiresAt: new Date(Date.now() + parsed.expires_in * 1000).toISOString() }
      : {}),
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    ...(parsed.token_type ? { tokenType: parsed.token_type } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
  };
}

export class OAuthRefreshError extends Error {
  readonly invalidGrant: boolean;
  constructor(message: string, opts: { invalidGrant: boolean }) {
    super(message);
    this.name = 'OAuthRefreshError';
    this.invalidGrant = opts.invalidGrant;
  }
}

/** Refreshes an expired OAuth access token using the stored refresh token (H5, L3, Blocker 4). */
export async function refreshOAuthToken(
  cfg: OAuthProviderConfig,
  opts: {
    refreshToken: string;
    clientSecret?: string;
    tenant?: string;
    transport?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<OAuthTokens> {
  const tokenUrl = new URL(cfg.tokenUrl);
  if (tokenUrl.protocol !== 'https:') throw new Error('OAuth tokenUrl must use https://');
  const transport = opts.transport ?? fetch;
  const sig = opts.signal ?? AbortSignal.timeout(OAUTH_TIMEOUT_MS);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: opts.refreshToken,
    client_id: cfg.clientId,
    ...(opts.clientSecret ? { client_secret: opts.clientSecret } : {}),
  });

  const res = await transport(tokenUrl.toString(), {
    method: 'POST',
    signal: sig,
    redirect: 'error',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const buf = await readBoundedResponse(res, MAX_TOKEN_RESPONSE_BYTES, sig);
  if (!res.ok) {
    let oauthErr = '';
    try {
      const errBody = JSON.parse(buf.toString('utf8')) as { error?: unknown };
      if (typeof errBody.error === 'string') oauthErr = errBody.error;
    } catch {
      /* non-JSON error body */
    }
    throw new OAuthRefreshError(`OAuth token refresh failed (${res.status}${oauthErr ? `: ${oauthErr}` : ''})`, {
      invalidGrant: res.status === 400 && oauthErr === 'invalid_grant',
    });
  }
  const parsed = JSON.parse(buf.toString('utf8')) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  };
  if (!parsed.access_token) throw new Error('OAuth refresh response missing access_token');
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token ?? opts.refreshToken,
    ...(typeof parsed.expires_in === 'number'
      ? { expiresAt: new Date(Date.now() + parsed.expires_in * 1000).toISOString() }
      : {}),
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    ...(parsed.token_type ? { tokenType: parsed.token_type } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
  };
}

export function isTokenExpiringSoon(tokens: OAuthTokens, skewMs = 60_000): boolean {
  if (!tokens.expiresAt) return false;
  const exp = Date.parse(tokens.expiresAt);
  if (!Number.isFinite(exp)) return false;
  return Date.now() + skewMs >= exp;
}
