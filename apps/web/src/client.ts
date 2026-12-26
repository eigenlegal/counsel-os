import type { RpcMethod, RpcNotification, RpcResponse } from '@counsel-os/contracts';

export interface DesktopBridge {
  getConnection(): Promise<{ url: string; wsUrl: string; token: string; workspaceRoot: string }>;
  openFile(relPath: string): Promise<{ ok: boolean; error?: string }>;
  chooseWorkspace(): Promise<{ path: string | null }>;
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

type NotificationHandler = (notif: RpcNotification) => void;

/**
 * Typed client over Counsel OS daemon's HTTP + WebSocket JSON-RPC transport.
 * Works identically inside Electron (`window.counselDesktop`) and in a browser.
 */
export class CounselClient {
  private ws: WebSocket | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<NotificationHandler>();
  private closed = false;

  constructor(readonly conn: ConnectionInfo) {}

  onNotification(handler: NotificationHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.conn.wsUrl);
      this.ws = ws;
      let authed = false;
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token: this.conn.token }));
      };
      ws.onerror = () => {
        if (!authed) reject(new Error('Could not connect to local Counsel OS engine.'));
      };
      ws.onclose = () => {
        for (const p of this.pending.values()) p.reject(new Error('Connection closed'));
        this.pending.clear();
        if (!this.closed && authed) {
          setTimeout(() => {
            if (!this.closed) void this.connect().catch(() => {});
          }, 1500);
        }
      };
      ws.onmessage = ev => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg['event'] === 'auth.ok') {
          authed = true;
          resolve();
          return;
        }
        if (msg['event'] === 'auth.error') {
          reject(new Error('Daemon rejected authentication token.'));
          return;
        }
        if (typeof msg['id'] === 'string' && this.pending.has(msg['id'])) {
          const entry = this.pending.get(msg['id'])!;
          this.pending.delete(msg['id']);
          const resp = msg as unknown as RpcResponse;
          if (resp.ok) entry.resolve(resp.result);
          else entry.reject(new Error(resp.message));
          return;
        }
        if (typeof msg['event'] === 'string') {
          const notif: RpcNotification = { event: msg['event'], payload: msg['payload'] };
          for (const listener of this.listeners) listener(notif);
        }
      };
    });
  }

  disconnect(): void {
    this.closed = true;
    this.ws?.close();
    this.ws = null;
  }

  async call<T = unknown>(method: RpcMethod, params?: unknown): Promise<T> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const id = `req-${++this.reqCounter}`;
      return new Promise<T>((resolve, reject) => {
        this.pending.set(id, { resolve: v => resolve(v as T), reject });
        this.ws!.send(JSON.stringify({ id, method, params }));
      });
    }
    const res = await fetch(`${this.conn.url}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.conn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: `http-${++this.reqCounter}`, method, params }),
    });
    const data = (await res.json()) as RpcResponse;
    if (!data.ok) throw new Error(data.message);
    return data.result as T;
  }

  async getPractice(): Promise<{ content: string; version: string | null }> {
    const res = await fetch(`${this.conn.url}/practice`, {
      headers: { Authorization: `Bearer ${this.conn.token}` },
    });
    if (!res.ok) throw new Error(`Failed to load Your Practice (${res.status})`);
    return (await res.json()) as { content: string; version: string | null };
  }

  async savePractice(content: string, expectedVersion: string | null): Promise<{ version: string }> {
    const res = await fetch(`${this.conn.url}/practice`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.conn.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content, expectedVersion }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Save failed (${res.status})`);
    }
    return (await res.json()) as { version: string };
  }

  async uploadFile(matterId: string, file: File): Promise<{ path: string; bytes: number }> {
    const res = await fetch(
      `${this.conn.url}/files/upload?matterId=${encodeURIComponent(matterId)}&name=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.conn.token}` },
        body: await file.arrayBuffer(),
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
    });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return res.blob();
  }
}
