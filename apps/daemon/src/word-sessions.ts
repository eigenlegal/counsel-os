import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { RpcMethod, WordSessionCreated, WordSessionInfo } from '@counsel-os/contracts';

const DEFAULT_TTL_MINUTES = 8 * 60;
const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 24 * 60;
const MAX_ACTIVE_WORD_SESSIONS = 32;

/**
 * Least-privilege RPC methods allowed for a Word Add-in per-session token.
 * Admin mutations (`vault.update`, `mcp.approve`, `providers.configure`, `runs.start`,
 * `documents.redline`, etc.) remain strictly restricted to the full daemon token.
 */
export const WORD_SESSION_ALLOWED_RPC_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  'workspace.info',
  'matters.list',
  'matters.get',
  'kernel.matterPolicy',
  'providers.probe',
  'process.list',
  'word.checkDocument',
  'word.review',
  'word.explain',
  'word.draftFallback',
  'word.anonymizePlan',
  'word.fillTemplatePlan',
  'word.sessionRevoke',
]);

/**
 * Strictly validates that an origin is a loopback HTTP(S) origin
 * (`127.0.0.1`, `localhost`, or `[::1]`) with no credentials or path tricks.
 * Rejects `null`, LAN IPs, public hosts, and non-HTTP(S) schemes.
 */
export function normalizeStrictLoopbackOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '[::1]') {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

interface StoredWordSession {
  sessionId: string;
  label: string;
  token: string;
  allowedOrigin: string;
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

export type WordSessionVerifyResult =
  | { status: 'valid'; session: WordSessionInfo }
  | { status: 'origin_mismatch'; message: string }
  | { status: 'invalid' };

/**
 * In-memory, revocable, origin-bound per-session token store for the local
 * Microsoft Word Task-Pane Add-in.
 */
export class WordSessionStore {
  private readonly sessions = new Map<string, StoredWordSession>();

  private pruneExpired(nowMs = Date.now()): void {
    for (const [id, s] of this.sessions.entries()) {
      if (s.expiresAtMs <= nowMs) {
        this.sessions.delete(id);
      }
    }
  }

  create(opts: { label?: string; allowedOrigin: string; ttlMinutes?: number }): WordSessionCreated {
    const nowMs = Date.now();
    this.pruneExpired(nowMs);

    const normalizedOrigin = normalizeStrictLoopbackOrigin(opts.allowedOrigin);
    if (!normalizedOrigin) {
      throw new Error(
        `Word Add-in session origin must be a loopback http(s) origin (127.0.0.1, localhost, or [::1]); received "${opts.allowedOrigin}".`,
      );
    }

    if (this.sessions.size >= MAX_ACTIVE_WORD_SESSIONS) {
      // Evict the oldest session to stay bounded.
      const oldest = [...this.sessions.values()].sort((a, b) => a.expiresAtMs - b.expiresAtMs)[0];
      if (oldest) this.sessions.delete(oldest.sessionId);
    }

    const ttlMinutes = Math.min(
      MAX_TTL_MINUTES,
      Math.max(MIN_TTL_MINUTES, Math.floor(opts.ttlMinutes ?? DEFAULT_TTL_MINUTES)),
    );
    const sessionId = `ws_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const token = `cs_word_${randomBytes(32).toString('hex')}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMinutes * 60_000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const label = opts.label?.trim() || 'Microsoft Word Task Pane';

    const stored: StoredWordSession = {
      sessionId,
      label,
      token,
      allowedOrigin: normalizedOrigin,
      createdAt,
      expiresAt,
      expiresAtMs,
    };
    this.sessions.set(sessionId, stored);

    return {
      sessionId,
      label,
      token,
      allowedOrigin: normalizedOrigin,
      createdAt,
      expiresAt,
    };
  }

  /**
   * Verifies a Bearer token against active Word Add-in sessions and strictly
   * checks `Origin` / `Referer` / `Sec-Fetch-Site` headers against the session's
   * pinned loopback origin.
   */
  verify(req: Request, bearerToken: string): WordSessionVerifyResult {
    const nowMs = Date.now();
    this.pruneExpired(nowMs);

    let matched: StoredWordSession | null = null;
    for (const session of this.sessions.values()) {
      if (safeEqual(bearerToken, session.token)) {
        matched = session;
      }
    }
    if (!matched) return { status: 'invalid' };

    const originHeader = req.headers.get('origin');
    if (originHeader !== null) {
      const normalized = normalizeStrictLoopbackOrigin(originHeader);
      if (!normalized || normalized !== matched.allowedOrigin) {
        return {
          status: 'origin_mismatch',
          message: `Word Add-in session is pinned to loopback origin ${matched.allowedOrigin}; rejected origin "${originHeader}".`,
        };
      }
    } else {
      const referer = req.headers.get('referer');
      if (referer) {
        const refOrigin = normalizeStrictLoopbackOrigin(referer);
        if (!refOrigin || refOrigin !== matched.allowedOrigin) {
          return {
            status: 'origin_mismatch',
            message: `Word Add-in session is pinned to loopback origin ${matched.allowedOrigin}; rejected referer.`,
          };
        }
      }
      const secFetchSite = req.headers.get('sec-fetch-site')?.toLowerCase();
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return {
          status: 'origin_mismatch',
          message: `Word Add-in session rejected cross-site fetch (${secFetchSite}).`,
        };
      }
    }

    return {
      status: 'valid',
      session: {
        sessionId: matched.sessionId,
        label: matched.label,
        allowedOrigin: matched.allowedOrigin,
        createdAt: matched.createdAt,
        expiresAt: matched.expiresAt,
      },
    };
  }

  list(): WordSessionInfo[] {
    this.pruneExpired();
    return [...this.sessions.values()].map(s => ({
      sessionId: s.sessionId,
      label: s.label,
      allowedOrigin: s.allowedOrigin,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
    }));
  }

  revoke(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }
}
