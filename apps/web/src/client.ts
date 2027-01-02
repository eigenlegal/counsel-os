import { PROCESS_RUN_RPC_TIMEOUT_MS } from '@counsel-os/contracts/timeouts';
import type {
  AutonomyCeiling,
  CredentialScope,
  MatterLocality,
  RpcMethod,
  RpcNotification,
  RpcResponse,
  VaultKind,
  VaultListResponse,
  VaultManifest,
} from '@counsel-os/contracts';

export interface DesktopBridge {
  platform?: string;
  getConnection(): Promise<{ url: string; wsUrl: string; token: string; workspaceRoot: string }>;
  openFile(relPath: string): Promise<{ ok: boolean; error?: string }>;
  revealInFolder?: (relPath: string) => Promise<{ ok: boolean; error?: string }>;
  copyRichText?: (payload: { text: string; html?: string }) => Promise<{ ok: boolean; error?: string }>;
  chooseWorkspace(): Promise<{ path: string | null }>;
  switchWorkspace(): Promise<{ ok: boolean; canceled?: boolean; workspaceRoot?: string; error?: string }>;
  listVaults?: () => Promise<VaultListResponse>;
  switchVault?: (vaultId: string) => Promise<{ ok: boolean; workspaceRoot?: string; error?: string }>;
  removeVault?: (
    vaultId: string,
    opts?: { switchToVaultId?: string; confirmPrivacyDowngrade?: boolean },
  ) => Promise<{
    ok: boolean;
    code?: string;
    downgrades?: string[];
    removedVaultId?: string;
    switchedToVaultId?: string;
    registry?: VaultListResponse;
    error?: string;
  }>;
  createVault?: (input: {
    name: string;
    kind: VaultKind;
    principal?: string;
    defaultLocality?: MatterLocality;
    autonomyCeiling?: AutonomyCeiling;
    credentialScope?: CredentialScope;
    path?: string;
    switchNow?: boolean;
  }) => Promise<{
    ok: boolean;
    canceled?: boolean;
    alreadyExists?: boolean;
    openedExisting?: boolean;
    existingPath?: string;
    manifest?: VaultManifest;
    workspaceRoot?: string;
    error?: string;
  }>;
  exportVault?: () => Promise<{
    ok: boolean;
    canceled?: boolean;
    outputPath?: string;
    fileName?: string;
    bytes?: number;
    fileCount?: number;
    error?: string;
  }>;
  consumePendingExternalFiles?: () => Promise<Array<{ name: string; base64: string }>>;
  onOpenExternalFile?: (cb: (payload: { name: string; base64: string }) => void) => () => void;
  onFocusComposer?: (cb: () => void) => () => void;
  voiceStatus?: () => Promise<{ available: boolean; onDevice: boolean; engine: string; reason?: string; locale?: string }>;
  voiceStart?: () => Promise<{ ok: boolean; sessionId?: number; error?: string }>;
  voiceStop?: (opts?: { discard?: boolean }) => Promise<{ ok: boolean }>;
  confirmTouchId?: (payload: { reason: string }) => Promise<{ supported: boolean; verified: boolean; error?: string }>;
  onVoiceEvent?: (cb: (ev: { type: string; text?: string; message?: string; sessionId?: number }) => void) => () => void;
}

declare global {
  interface Window {
    counselDesktop?: DesktopBridge;
  }
}

export interface ConnectionInfo {
  url: string;
  wsUrl: string;
  token: string;
  workspaceRoot?: string;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/** An error that the daemon returned. `code` is stable; the message is for the user. */
export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

type NotificationHandler = (notif: RpcNotification) => void;
type StatusHandler = (status: ConnectionStatus) => void;

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const BASE_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 8_000;

/**
 * Typed client over Counsel OS daemon's HTTP + WebSocket JSON-RPC transport.
 * Deduplicates concurrent connect() calls, retries with exponential backoff
 * across outages, tracks connection state, and enforces per-request timeouts (H6).
 */
export class CounselClient {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reqCounter = 0;
  private status: ConnectionStatus = 'disconnected';
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly listeners = new Set<NotificationHandler>();
  private readonly statusListeners = new Set<StatusHandler>();
  private closed = false;

  constructor(
    readonly conn: ConnectionInfo,
    private readonly rpcTimeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
  ) {}

  getStatus(): ConnectionStatus {
    return this.status;
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusListeners.add(handler);
    return () => this.statusListeners.delete(handler);
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const h of this.statusListeners) h(next);
  }

  onNotification(handler: NotificationHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = Math.min(BASE_RECONNECT_MS * 2 ** this.reconnectAttempt, MAX_RECONNECT_MS);
    this.reconnectAttempt += 1;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.connect().catch(() => {
        if (!this.closed) this.scheduleReconnect();
      });
    }, delay);
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Client is disconnected.');
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.status === 'connected') return;
    if (this.connectPromise) return this.connectPromise;

    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.conn.wsUrl);
      this.ws = ws;
      let authed = false;
      let settled = false;

      const finishReject = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.onopen = () => {
        if (this.ws !== ws) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ type: 'auth', token: this.conn.token }));
      };

      ws.onerror = () => {
        if (!authed) finishReject(new Error('Could not connect to local Counsel OS engine.'));
      };

      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('Connection closed'));
        }
        this.pending.clear();
        if (!authed) {
          finishReject(new Error('Connection closed before authentication completed.'));
        }
        if (!this.closed) {
          this.scheduleReconnect();
        } else {
          this.setStatus('disconnected');
        }
      };

      ws.onmessage = ev => {
        if (this.ws !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg['event'] === 'auth.ok') {
          authed = true;
          this.reconnectAttempt = 0;
          this.setStatus('connected');
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        if (msg['event'] === 'auth.error') {
          this.closed = true;
          this.setStatus('disconnected');
          finishReject(new Error('Daemon rejected authentication token.'));
          return;
        }
        if (typeof msg['id'] === 'string' && this.pending.has(msg['id'])) {
          const entry = this.pending.get(msg['id'])!;
          this.pending.delete(msg['id']);
          clearTimeout(entry.timer);
          const resp = msg as unknown as RpcResponse;
          if (resp.ok) entry.resolve(resp.result);
          else entry.reject(new RpcError(resp.code, resp.message));
          return;
        }
        if (typeof msg['event'] === 'string') {
          const notif: RpcNotification = { event: msg['event'], payload: msg['payload'] };
          for (const listener of this.listeners) listener(notif);
        }
      };
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Client disconnected'));
    }
    this.pending.clear();
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setStatus('disconnected');
  }

  async call<T = unknown>(method: RpcMethod, params?: unknown): Promise<T> {
    const timeoutMs =
      method === 'process.run' ? Math.max(this.rpcTimeoutMs, PROCESS_RUN_RPC_TIMEOUT_MS) : this.rpcTimeoutMs;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.status === 'connected') {
      const id = `req-${++this.reqCounter}`;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`RPC request "${method}" timed out.`));
        }, timeoutMs);
        this.pending.set(id, { resolve: v => resolve(v as T), reject, timer });
        try {
          this.ws!.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }
    const res = await fetch(`${this.conn.url}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.conn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: `http-${++this.reqCounter}`, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as RpcResponse;
    if (!data.ok) throw new RpcError(data.code, data.message);
    return data.result as T;
  }

  async getPractice(): Promise<{ content: string; version: string | null }> {
    const res = await fetch(`${this.conn.url}/practice`, {
      headers: { Authorization: `Bearer ${this.conn.token}` },
      signal: AbortSignal.timeout(this.rpcTimeoutMs),
    });
    if (!res.ok) throw new Error(`Failed to load Your Practice (${res.status})`);
    return (await res.json()) as { content: string; version: string | null };
  }

  async savePractice(
    content: string,
    expectedVersion: string | null,
  ): Promise<{ version: string }> {
    const res = await fetch(`${this.conn.url}/practice`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.conn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content, expectedVersion }),
      signal: AbortSignal.timeout(this.rpcTimeoutMs),
    });
    if (res.status === 409) {
      const err = new Error('Your Practice was updated on disk while you were editing.');
      (err as Error & { status?: number }).status = 409;
      throw err;
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Save failed (${res.status})`);
    }
    return (await res.json()) as { version: string };
  }

  async uploadPlaybookDocx(
    sessionId: string,
    file: File,
  ): Promise<{ session: import('@counsel-os/contracts').PlaybookImportSessionView; duplicate: boolean; addedFileId: string }> {
    const res = await fetch(
      `${this.conn.url}/playbook-import/upload?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.conn.token}` },
        body: await file.arrayBuffer(),
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Upload failed (${res.status})`);
    }
    return (await res.json()) as {
      session: import('@counsel-os/contracts').PlaybookImportSessionView;
      duplicate: boolean;
      addedFileId: string;
    };
  }

  async uploadFile(matterId: string, file: File): Promise<{ path: string; bytes: number }> {
    const res = await fetch(
      `${this.conn.url}/files/upload?matterId=${encodeURIComponent(matterId)}&name=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.conn.token}` },
        body: await file.arrayBuffer(),
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Upload failed (${res.status})`);
    }
    return (await res.json()) as { path: string; bytes: number };
  }

  async downloadFile(relPath: string): Promise<Blob> {
    const res = await fetch(`${this.conn.url}/files/download?path=${encodeURIComponent(relPath)}`, {
      headers: { Authorization: `Bearer ${this.conn.token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return res.blob();
  }

  async exportVaultZip(): Promise<{ blob: Blob; fileName: string }> {
    const res = await fetch(`${this.conn.url}/vault/export`, {
      headers: { Authorization: `Bearer ${this.conn.token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Vault export failed (${res.status})`);
    }
    const cd = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/i.exec(cd);
    const fileName = match?.[1] ?? 'vault-export.zip';
    return { blob: await res.blob(), fileName };
  }

  async exportTableFile(
    matterId: string,
    tableId: string,
    format: 'csv' | 'xlsx',
  ): Promise<{ blob: Blob; fileName: string }> {
    const qs = new URLSearchParams({ matterId, tableId, format });
    const res = await fetch(`${this.conn.url}/tables/export?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${this.conn.token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Table export failed (${res.status})`);
    }
    const cd = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/i.exec(cd);
    const fileName = match?.[1] ?? `tabular-review.${format}`;
    return { blob: await res.blob(), fileName };
  }

  listProcesses<T = unknown>(params?: { matterId?: string; processId?: string; status?: string }): Promise<T> {
    return this.call<T>('process.list', params ?? {});
  }

  runProcess<T = unknown>(params: {
    processId: string;
    matterId: string;
    runId?: string;
    forceGate?: boolean;
    providerId?: string;
    stopAfterStage?: string;
    inputs?: Record<string, unknown>;
  }): Promise<T> {
    return this.call<T>('process.run', params);
  }

  preflightProcess<T = unknown>(params: { matterId: string; providerId?: string }): Promise<T> {
    return this.call<T>('process.preflight', params);
  }

  decideProcessItem<T = unknown>(params: {
    runId: string;
    matterId?: string;
    targetKind: 'finding' | 'clock';
    targetId: string;
    decision: 'approve' | 'edit' | 'reject';
    editedSummary?: string;
    correctedDeadline?: string;
    disengagementCategory?: string;
    rationale?: string;
    acknowledgeDrift?: boolean;
  }): Promise<T> {
    return this.call<T>('process.decide', params);
  }

  getProcessStatus<T = unknown>(params: {
    runId?: string;
    matterId?: string;
    processId?: string;
    status?: string;
  }): Promise<T> {
    return this.call<T>('process.status', params);
  }

  approveProcessGate<T = unknown>(params: {
    runId: string;
    matterId?: string;
    decision: 'approve' | 'edit' | 'reject';
    actId?: string;
    editedContent?: string;
    disengagementCategory?: string;
    rationale?: string;
    diffSummary?: string;
    acknowledgeDrift?: boolean;
    actor?: {
      id?: string;
      name: string;
      kind?: string;
      capacity?: string;
      jurisdiction?: string;
    };
  }): Promise<T> {
    return this.call<T>('process.approve', params);
  }

  getDisengagementRate<T = unknown>(params?: {
    taskClass?: string;
    matterId?: string;
    days?: number;
    from?: string;
    to?: string;
    sync?: boolean;
  }): Promise<T> {
    return this.call<T>('kernel.disengagementRate', params ?? {});
  }
}
