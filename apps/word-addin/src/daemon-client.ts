import type {
  MatterLocality,
  RpcMethod,
  RpcResponse,
  WordAnonymizePlanResult,
  WordCheckDocumentResult,
  WordExplainResult,
  WordFallbackResult,
  WordFallbackStance,
  WordFillTemplatePlanResult,
  WordReviewResult,
  WordScope,
} from '@counsel-os/contracts';
import type { ProviderSummary } from './policy';

const SESSION_URL_KEY = 'counsel_os_word_daemon_url';
const SESSION_TOKEN_KEY = 'counsel_os_word_daemon_token';

/**
 * Enforces strict loopback-only connectivity from the Word task pane to the
 * local Counsel OS daemon. Rejects any non-loopback host, credentials in URL,
 * or non-HTTP(S) scheme before any network request is attempted.
 */
export function assertLoopbackDaemonUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Daemon URL is required (e.g. https://127.0.0.1:7432 or http://127.0.0.1:7431).');
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`Invalid daemon URL: "${trimmed}".`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Daemon URL must use http:// or https:// (got ${u.protocol}).`);
  }
  if (u.username || u.password) {
    throw new Error('Daemon URL must not include embedded credentials.');
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    throw new Error(
      `Refusing to connect to non-loopback host "${u.hostname}". Counsel OS Word Add-in connects strictly to 127.0.0.1 / localhost with zero cloud relay.`,
    );
  }
  return u.origin;
}

export interface StoredConnection {
  daemonUrl: string;
  token: string;
}

export function defaultDaemonUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      return assertLoopbackDaemonUrl(window.location.origin);
    } catch {
      /* fall back */
    }
  }
  return 'https://127.0.0.1:7432';
}

export function loadSessionConnection(): StoredConnection | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const daemonUrl = sessionStorage.getItem(SESSION_URL_KEY);
    const token = sessionStorage.getItem(SESSION_TOKEN_KEY);
    if (!daemonUrl || !token) return null;
    return { daemonUrl: assertLoopbackDaemonUrl(daemonUrl), token };
  } catch {
    return null;
  }
}

export function saveSessionConnection(conn: StoredConnection): void {
  const safeUrl = assertLoopbackDaemonUrl(conn.daemonUrl);
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.setItem(SESSION_URL_KEY, safeUrl);
    sessionStorage.setItem(SESSION_TOKEN_KEY, conn.token);
  }
}

export function clearSessionConnection(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SESSION_URL_KEY);
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
    }
  } catch {
    /* ignore */
  }
}

export interface MatterSummary {
  id: string;
  title: string;
  counterparty?: string | null;
  locality: MatterLocality;
  effectiveLocality?: MatterLocality;
  files?: string[];
}

export interface WorkspaceInfoProvider {
  id: string;
  vendor?: string;
  locality: 'local' | 'cloud';
  capabilities?: {
    locality: 'local' | 'cloud';
    auth?: 'local' | 'subscription' | 'apikey' | 'azure' | 'sigv4' | 'gcp';
  };
  localityReason?: string;
}

export interface WorkspaceInfoResult {
  version: string;
  workspaceRoot: string;
  workspaceLocality: MatterLocality;
  defaultProviderId?: string | null;
  providers?: WorkspaceInfoProvider[];
  vault?: { id: string; name: string; kind: string; defaultLocality: MatterLocality };
}

export interface LiveMatterPolicyResult {
  locality: MatterLocality;
  interactionMode?: string;
  warnings?: string[];
}

export interface ProcessSummary {
  processId: string;
  name: string;
  description: string;
  lawPackId: string;
  lawPackVersion: string;
}

export class DaemonRpcError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'DaemonRpcError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class WordDaemonClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { daemonUrl: string; token: string; fetch?: typeof fetch }) {
    this.baseUrl = assertLoopbackDaemonUrl(opts.daemonUrl);
    const trimmedToken = opts.token.trim();
    if (!trimmedToken) {
      throw new Error('A local Counsel OS session token is required.');
    }
    this.token = trimmedToken;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async rpc<T>(method: RpcMethod, params?: unknown): Promise<T> {
    const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `w-${Date.now()}`;
    const res = await this.fetchImpl(`${this.baseUrl}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id, method, params }),
    });

    const data = (await res.json().catch(() => null)) as RpcResponse | { error?: string; code?: string; message?: string } | null;
    if (!res.ok) {
      const code =
        data && 'code' in data && typeof data.code === 'string'
          ? data.code
          : res.status === 401
            ? 'unauthorized'
            : res.status === 403
              ? 'forbidden'
              : 'http_error';
      const msg =
        data && 'message' in data && typeof data.message === 'string'
          ? data.message
          : data && 'error' in data && typeof data.error === 'string'
            ? data.error
            : `Daemon request failed (HTTP ${res.status}).`;
      throw new DaemonRpcError(code, msg, res.status);
    }

    if (!data || !('ok' in data)) {
      throw new DaemonRpcError('bad_response', 'Daemon returned an invalid RPC response.', res.status);
    }
    if (!data.ok) {
      throw new DaemonRpcError(data.code, data.message, res.status);
    }
    return data.result as T;
  }

  workspaceInfo(): Promise<WorkspaceInfoResult> {
    return this.rpc<WorkspaceInfoResult>('workspace.info');
  }

  listMatters(): Promise<MatterSummary[]> {
    return this.rpc<MatterSummary[]>('matters.list');
  }

  getMatterPolicy(matterId: string): Promise<LiveMatterPolicyResult> {
    return this.rpc<LiveMatterPolicyResult>('kernel.matterPolicy', { matterId });
  }

  getMatter(id: string): Promise<{
    matter: MatterSummary;
    notes?: string;
    files?: string[];
  }> {
    return this.rpc('matters.get', { id });
  }

  probeProviders(): Promise<{ defaultProviderId?: string | null; providers: ProviderSummary[] }> {
    return this.rpc('providers.probe');
  }

  listProcesses(): Promise<{ processes: ProcessSummary[] }> {
    return this.rpc('process.list');
  }

  checkDocument(params: {
    text: string;
    paragraphs?: string[];
    documentName?: string;
  }): Promise<WordCheckDocumentResult> {
    return this.rpc<WordCheckDocumentResult>('word.checkDocument', params);
  }

  review(params: {
    matterId: string;
    text: string;
    scope: WordScope;
    providerId?: string;
    lawPackId?: string;
    instructions?: string;
  }): Promise<WordReviewResult> {
    return this.rpc<WordReviewResult>('word.review', params);
  }

  explain(params: {
    matterId: string;
    text: string;
    scope: WordScope;
    providerId?: string;
  }): Promise<WordExplainResult> {
    return this.rpc<WordExplainResult>('word.explain', params);
  }

  draftFallback(params: {
    matterId: string;
    text: string;
    partySide: string;
    stance: WordFallbackStance;
    instructions?: string;
    providerId?: string;
  }): Promise<WordFallbackResult> {
    return this.rpc<WordFallbackResult>('word.draftFallback', params);
  }

  anonymizePlan(params: {
    matterId: string;
    text: string;
    useModel?: boolean;
    includeAmounts?: boolean;
    providerId?: string;
  }): Promise<WordAnonymizePlanResult> {
    return this.rpc<WordAnonymizePlanResult>('word.anonymizePlan', params);
  }

  fillTemplatePlan(params: {
    matterId: string;
    text: string;
    termSheetText?: string;
    sourceDocPaths?: string[];
    overrides?: Record<string, string>;
    useModel?: boolean;
    providerId?: string;
  }): Promise<WordFillTemplatePlanResult> {
    return this.rpc<WordFillTemplatePlanResult>('word.fillTemplatePlan', params);
  }

  revokeSelfSession(): Promise<{ revoked: boolean; sessionId?: string }> {
    return this.rpc('word.sessionRevoke', {});
  }
}
