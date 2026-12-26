import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { z } from 'zod';
import {
  InteractionMode,
  MatterLocality,
  RpcRequest,
  TaskId,
  type RpcResponse,
} from '@counsel-os/contracts';
import { ConnectorRegistry } from '@counsel-os/connectors';
import { extractDocument, extractImage, isImageName } from '@counsel-os/documents';
import { CounselEngine } from '@counsel-os/engine';
import { counselHome, openSecretStore, writeFileAtomic, type SecretStore } from '@counsel-os/platform';
import { createDirectDriver, probeProviders, type ProviderDriver } from '@counsel-os/providers';

export const DAEMON_VERSION = '2.0.0-alpha.0';
const MAX_UPLOAD_BYTES = 25_000_000;

export interface DaemonOptions {
  workspaceRoot: string;
  port?: number;
  token?: string;
  drivers?: ProviderDriver[];
  defaultProviderId?: string;
  secrets?: SecretStore;
  connectors?: ConnectorRegistry;
  webDistDir?: string;
  writeStateFile?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RunningDaemon {
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  engine: CounselEngine;
  connectors: ConnectorRegistry;
  stop(): Promise<void>;
}

interface WsData {
  authenticated: boolean;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true;
  if (origin === 'null') return true; // Electron file:// / custom scheme
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !isAllowedOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    Vary: 'Origin',
  };
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': case '.mjs': return 'application/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.json': return 'application/json; charset=utf-8';
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? 'document.bin';
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  return cleaned || 'document.bin';
}

export async function dispatchRpc(
  req: z.infer<typeof RpcRequest>,
  ctx: { engine: CounselEngine; connectors: ConnectorRegistry; secrets: SecretStore; env: NodeJS.ProcessEnv },
): Promise<RpcResponse> {
  const { engine, connectors, secrets, env } = ctx;
  const ok = (result: unknown): RpcResponse => ({ id: req.id, ok: true, result });
  const fail = (code: string, message: string): RpcResponse => ({ id: req.id, ok: false, code, message });

  try {
    switch (req.method) {
      case 'workspace.info':
        return ok({
          version: DAEMON_VERSION,
          workspaceRoot: engine.workspace.root,
          mattersCount: engine.db.listMatters().length,
          pendingApprovals: engine.listApprovals('pending').length,
          providers: engine.router.list().map(d => ({
            id: d.id,
            vendor: d.vendor,
            locality: d.capabilities.locality,
            capabilities: d.capabilities,
          })),
        });

      case 'matters.list':
        return ok(engine.db.listMatters());

      case 'matters.get': {
        const { id } = z.object({ id: z.string() }).parse(req.params);
        const matter = engine.db.getMatter(id);
        if (!matter) return fail('not_found', `unknown matter: ${id}`);
        const mdPath = `matters/${id}/matter.md`;
        const notes = engine.workspace.exists(mdPath) ? engine.workspace.readText(mdPath) : '';
        const files = engine.workspace.walkFiles(`matters/${id}`);
        const threads = engine.db.listThreads(id);
        return ok({ matter, notes, files, threads });
      }

      case 'matters.create': {
        const input = z
          .object({
            title: z.string().trim().min(1).max(200),
            counterparty: z.string().trim().max(200).optional(),
            locality: MatterLocality.optional(),
            interactionMode: InteractionMode.optional(),
          })
          .parse(req.params);
        return ok(engine.createMatter(input));
      }

      case 'matters.updatePolicy': {
        const input = z
          .object({
            id: z.string(),
            locality: MatterLocality.optional(),
            interactionMode: InteractionMode.optional(),
            stage: z.enum(['intake', 'working', 'closed']).optional(),
          })
          .parse(req.params);
        return ok(engine.updateMatterPolicy(input.id, input));
      }

      case 'threads.list': {
        const { matterId } = z.object({ matterId: z.string().optional() }).parse(req.params ?? {});
        return ok(engine.db.listThreads(matterId));
      }

      case 'threads.get': {
        const { id, afterSeq } = z.object({ id: z.string(), afterSeq: z.number().int().nonnegative().optional() }).parse(req.params);
        const thread = engine.db.getThread(id);
        if (!thread) return fail('not_found', `unknown thread: ${id}`);
        return ok({ thread, events: engine.db.listEvents(id, afterSeq ?? 0) });
      }

      case 'threads.create': {
        const input = z
          .object({ title: z.string().optional(), matterId: z.string().optional(), task: TaskId.optional() })
          .parse(req.params ?? {});
        return ok(engine.createThread(input));
      }

      case 'runs.start': {
        const input = z
          .object({
            threadId: z.string(),
            message: z.string().min(1),
            providerId: z.string().optional(),
            task: TaskId.optional(),
          })
          .parse(req.params);
        // Kick off run in background; live events stream over WS notifications.
        const iterator = engine.runTurn(input)[Symbol.asyncIterator]();
        const first = await iterator.next();
        const runId = first.done ? '' : first.value.runId;
        if (!first.done && first.value.type === 'error' && !engine.db.getRun(runId)) {
          return fail('run_rejected', first.value.message);
        }
        // Drain remaining events asynchronously in background.
        void (async () => {
          try {
            while (!(await iterator.next()).done) {
              /* events broadcast via engine.subscribe */
            }
          } catch {
            /* handled inside engine */
          }
        })();
        return ok({ runId });
      }

      case 'runs.cancel': {
        const { runId } = z.object({ runId: z.string() }).parse(req.params);
        return ok({ cancelled: engine.cancelRun(runId) });
      }

      case 'approvals.list': {
        const { status } = z
          .object({ status: z.enum(['pending', 'approved', 'rejected', 'conflict']).optional() })
          .parse(req.params ?? {});
        return ok(engine.listApprovals(status));
      }

      case 'approvals.decide': {
        const { id, decision } = z.object({ id: z.string(), decision: z.enum(['approve', 'reject']) }).parse(req.params);
        return ok(await engine.decideApproval(id, decision));
      }

      case 'providers.probe':
        return ok(await probeProviders({ secrets, env }));

      case 'providers.configure': {
        const input = z
          .object({
            id: z.string(),
            apiKey: z.string().optional(),
            baseURL: z.string().optional(),
            makeDefault: z.boolean().optional(),
          })
          .parse(req.params);
        if (input.apiKey) {
          const vendor = input.id.split('/')[0]!;
          secrets.set(vendor, input.apiKey);
        }
        const driver = createDirectDriver(input.id, {
          apiKey: input.apiKey ?? secrets.get(input.id.split('/')[0]!) ?? undefined,
          baseURL: input.baseURL,
          env,
        });
        engine.router.register(driver);
        if (input.makeDefault) engine.router.setDefault(driver.id);
        return ok({ id: driver.id, locality: driver.capabilities.locality });
      }

      case 'connectors.list':
        return ok(connectors.list());

      case 'connectors.toggle': {
        const { id, enabled } = z.object({ id: z.string(), enabled: z.boolean() }).parse(req.params);
        return ok(connectors.setEnabled(id, enabled));
      }

      case 'docket.sweep': {
        const { windowDays } = z.object({ windowDays: z.number().int().min(1).max(365).optional() }).parse(req.params ?? {});
        return ok(engine.docket(windowDays ?? 60));
      }

      case 'documents.extract': {
        const { path } = z.object({ path: z.string() }).parse(req.params);
        const bytes = engine.workspace.readBytes(path);
        const ext = extname(path).slice(1).toLowerCase();
        if (isImageName(path)) return ok(extractImage(Buffer.from(bytes), path));
        return ok(await extractDocument(bytes, ext));
      }

      default:
        return fail('not_implemented', `RPC method not implemented: ${req.method}`);
    }
  } catch (err) {
    return fail('error', err instanceof Error ? err.message : String(err));
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const env = opts.env ?? process.env;
  const token = opts.token ?? randomBytes(32).toString('hex');
  const secrets = opts.secrets ?? openSecretStore({ env });
  const connectors = opts.connectors ?? new ConnectorRegistry({ env });
  const engine = new CounselEngine({
    workspaceRoot: opts.workspaceRoot,
    drivers: opts.drivers,
    defaultProviderId: opts.defaultProviderId,
  });

  const sockets = new Set<ServerWebSocket<WsData>>();
  const unsubscribe = engine.subscribe(notification => {
    const frame = JSON.stringify(notification);
    for (const ws of sockets) {
      if (ws.data.authenticated) {
        try {
          ws.send(frame);
        } catch {
          /* socket closing */
        }
      }
    }
  });

  const authOk = (req: Request): boolean => {
    const header = req.headers.get('authorization');
    if (!header?.startsWith('Bearer ')) return false;
    return safeEqual(header.slice(7), token);
  };

  const server = Bun.serve<WsData>({
    hostname: '127.0.0.1',
    port: opts.port ?? 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const origin = req.headers.get('origin');
      if (!isAllowedOrigin(origin)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const cors = corsHeaders(origin);
      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }

      if (url.pathname === '/health' && req.method === 'GET') {
        return Response.json({ ok: true, version: DAEMON_VERSION }, { headers: cors });
      }

      // WebSocket RPC upgrade
      if (url.pathname === '/ws') {
        const authenticated = authOk(req);
        if (srv.upgrade(req, { data: { authenticated } })) return undefined;
        return new Response('WebSocket upgrade failed', { status: 400, headers: cors });
      }

      // Authenticated API routes
      if (url.pathname === '/rpc' && req.method === 'POST') {
        if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const body = RpcRequest.safeParse(await req.json().catch(() => null));
        if (!body.success) {
          return Response.json({ ok: false, code: 'bad_request', message: body.error.message }, { status: 400, headers: cors });
        }
        const resp = await dispatchRpc(body.data, { engine, connectors, secrets, env });
        return Response.json(resp, { headers: cors });
      }

      if (url.pathname === '/practice' && req.method === 'GET') {
        if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const content = engine.workspace.exists('practice/practice.md')
          ? engine.workspace.readText('practice/practice.md')
          : '';
        return Response.json(
          { content, version: engine.workspace.version('practice/practice.md') },
          { headers: cors },
        );
      }

      if (url.pathname === '/practice' && req.method === 'PUT') {
        if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const body = z
          .object({ content: z.string(), expectedVersion: z.string().nullable().optional() })
          .safeParse(await req.json().catch(() => null));
        if (!body.success) return Response.json({ error: body.error.message }, { status: 400, headers: cors });
        try {
          const version = engine.workspace.writeText('practice/practice.md', body.data.content, {
            expectedVersion: body.data.expectedVersion,
          });
          await engine.reindex();
          return Response.json({ version }, { headers: cors });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409, headers: cors });
        }
      }

      if (url.pathname === '/files/upload' && req.method === 'POST') {
        if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const matterId = url.searchParams.get('matterId');
        const rawName = url.searchParams.get('name') ?? 'upload.docx';
        if (!matterId || !engine.db.getMatter(matterId)) {
          return Response.json({ error: 'valid matterId is required' }, { status: 400, headers: cors });
        }
        const buf = new Uint8Array(await req.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > MAX_UPLOAD_BYTES) {
          return Response.json({ error: 'file must be between 1 byte and 25 MB' }, { status: 400, headers: cors });
        }
        const safeName = sanitizeFilename(rawName);
        let relPath = `matters/${matterId}/originals/${safeName}`;
        if (engine.workspace.exists(relPath)) {
          relPath = `matters/${matterId}/originals/${Date.now()}-${safeName}`;
        }
        engine.workspace.writeBytesExclusive(relPath, buf);
        await engine.reindex();
        return Response.json({ path: relPath, bytes: buf.byteLength }, { headers: cors });
      }

      if (url.pathname === '/files/download' && req.method === 'GET') {
        if (!authOk(req)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const path = url.searchParams.get('path');
        if (!path) return Response.json({ error: 'path required' }, { status: 400, headers: cors });
        try {
          const bytes = engine.workspace.readBytes(path);
          const name = sanitizeFilename(path);
          return new Response(bytes, {
            headers: {
              ...cors,
              'Content-Type': mimeForExt(extname(name)),
              'Content-Disposition': `attachment; filename="${name}"`,
              'X-Content-Type-Options': 'nosniff',
            },
          });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 404, headers: cors });
        }
      }

      // Optional built Web UI static serving
      if (opts.webDistDir && req.method === 'GET') {
        const distRoot = resolve(opts.webDistDir);
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const candidate = resolve(distRoot, rel);
        if (candidate.startsWith(distRoot) && existsSync(candidate) && statSync(candidate).isFile()) {
          return new Response(Bun.file(candidate), {
            headers: { 'Content-Type': mimeForExt(extname(candidate)), 'X-Content-Type-Options': 'nosniff' },
          });
        }
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) {
          return new Response(Bun.file(fallback), {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
      }

      return Response.json({ error: 'not found' }, { status: 404, headers: cors });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      close(ws) {
        sockets.delete(ws);
      },
      async message(ws, raw) {
        const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          ws.send(JSON.stringify({ id: '', ok: false, code: 'bad_json', message: 'invalid JSON' }));
          return;
        }
        // First-frame auth message for browser WebSocket clients that cannot set Authorization header.
        if (
          !ws.data.authenticated &&
          parsed &&
          typeof parsed === 'object' &&
          (parsed as { type?: unknown }).type === 'auth'
        ) {
          const candidate = String((parsed as { token?: unknown }).token ?? '');
          if (safeEqual(candidate, token)) {
            ws.data.authenticated = true;
            ws.send(JSON.stringify({ event: 'auth.ok', payload: { version: DAEMON_VERSION } }));
          } else {
            ws.send(JSON.stringify({ event: 'auth.error', payload: { message: 'invalid token' } }));
            ws.close(1008, 'unauthorized');
          }
          return;
        }
        if (!ws.data.authenticated) {
          ws.send(JSON.stringify({ id: '', ok: false, code: 'unauthorized', message: 'authenticate first' }));
          return;
        }
        const req = RpcRequest.safeParse(parsed);
        if (!req.success) {
          ws.send(JSON.stringify({ id: '', ok: false, code: 'bad_request', message: req.error.message }));
          return;
        }
        const resp = await dispatchRpc(req.data, { engine, connectors, secrets, env });
        ws.send(JSON.stringify(resp));
      },
    },
  });

  const port = server.port ?? 0;
  const statePath = join(counselHome(env), 'daemon.json');
  if (opts.writeStateFile) {
    writeFileAtomic(
      statePath,
      JSON.stringify({ port, token, workspaceRoot: engine.workspace.root, pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600, dirMode: 0o700 },
    );
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    token,
    engine,
    connectors,
    async stop() {
      unsubscribe();
      for (const ws of sockets) ws.close();
      sockets.clear();
      server.stop(true);
      engine.close();
      if (opts.writeStateFile) {
        try {
          rmSync(statePath, { force: true });
        } catch {
          /* ignore */
        }
      }
    },
  };
}
