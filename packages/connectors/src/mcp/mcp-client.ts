import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { isAllowedBaseURL, isLoopbackURL, type Locality } from '@counsel-os/contracts';
import {
  mcpServerConfigHash,
  type ExternalMcpServerConfig,
  type McpApprovalGrant,
  type SecretStore,
} from '@counsel-os/platform';

export interface ExternalMcpToolDescriptor {
  serverId: string;
  originalName: string;
  name: string;
  description: string;
  inputSchema: z.ZodType;
  rawJsonSchema: Record<string, unknown>;
  locality: Locality;
  mutating: boolean;
  enterpriseApproved: boolean;
  external: true;
  execute: (input: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>;
}

export interface ExternalMcpServerStatus extends ExternalMcpServerConfig {
  effectiveLocality: Locality;
  connected: boolean;
  toolCount: number;
  hasCredentials: boolean;
  /** True when the operator approved this exact configuration on this machine. */
  approved: boolean;
  /** Identity of the configuration. An approval request must send it back unchanged. */
  configHash: string;
  lastError?: string;
}

/** Thrown when a server has no approval for its current configuration. Nothing was started. */
export class McpApprovalRequiredError extends Error {
  readonly code = 'mcp_approval_required' as const;
  constructor(readonly serverId: string) {
    super(
      `MCP server "${serverId}" is not approved on this machine. Examine its command or URL, then approve it in Connectors or with "counsel-os mcp approve ${serverId}".`,
    );
    this.name = 'McpApprovalRequiredError';
  }
}

interface ActiveConnection {
  client: Client;
  close: () => Promise<void>;
  tools: ExternalMcpToolDescriptor[];
}

const TOOL_CALL_TIMEOUT_MS = 30_000;

function sanitizeToolPart(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return (cleaned || 'tool').slice(0, maxLen);
}

/**
 * Generates a deterministic, collision-free MCP tool name strictly <= 64 chars
 * (OpenAI/Anthropic/Gemini limit), incorporating a short hash of `(serverId, originalName)`
 * so names like `get-doc` and `get_doc` never collide (H4).
 */
export function buildSafeMcpToolName(serverId: string, originalName: string): string {
  const hash = createHash('sha256').update(`${serverId}:${originalName}`).digest('hex').slice(0, 8);
  const sPart = sanitizeToolPart(serverId, 16);
  const tPart = sanitizeToolPart(originalName, 32);
  // Max length: 4 ("mcp_") + 16 + 1 + 32 + 1 + 8 = 62 <= 64
  return `mcp_${sPart}_${tPart}_${hash}`;
}

const ISOLATED_STDIO_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'TZ',
  'NO_COLOR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
]);

/**
 * Builds the environment for stdio MCP child processes:
 * - In `isolated` vaults, starts ONLY from a minimal OS allowlist (`PATH`, `HOME`,
 *   `LANG`, `TMPDIR`, etc.) so host API keys, AWS/GCP credentials, and tokens from
 *   the parent shell NEVER leak into external MCP child processes.
 * - In non-isolated vaults, uses the provided `baseEnv` (already vault-filtered).
 * - Always augments `PATH` so `npx`, `node`, `python3`, `uvx` resolve from Finder (M7),
 *   then overlays ONLY this server's vault-scoped `extraEnv`.
 */
export function buildStdioMcpEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv;
  isolated?: boolean;
  extraEnv?: Record<string, string>;
} = {}): Record<string, string> {
  const source = opts.baseEnv ?? process.env;
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v !== 'string') continue;
    if (opts.isolated && !ISOLATED_STDIO_ENV_ALLOWLIST.has(k)) continue;
    base[k] = v;
  }
  const home = base['HOME'] || homedir();
  const extraPaths = [
    join(home, '.bun', 'bin'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const current = (base['PATH'] ?? '').split(':').filter(Boolean);
  for (const p of extraPaths) {
    if (!current.includes(p)) current.push(p);
  }
  base['PATH'] = current.join(':');
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (k && typeof v === 'string') base[k] = v;
    }
  }
  return base;
}

/**
 * Computes the true privacy locality of an external MCP server. The configuration can come from a vault
 * file that the operator did not write, so its `locality: 'local'` claim counts only when the approval on
 * this machine says the same. Remote HTTP servers are ALWAYS `'cloud'`.
 */
export function resolveMcpServerLocality(
  cfg: ExternalMcpServerConfig,
  grant: McpApprovalGrant | null,
): Locality {
  if (grant?.locality !== 'local') return 'cloud';
  if (cfg.transport === 'http' && (!cfg.url || !isLoopbackURL(cfg.url))) return 'cloud';
  return cfg.locality;
}

function readStoredCredentials(
  secrets: SecretStore | undefined,
  serverId: string,
): { headers?: Record<string, string>; env?: Record<string, string> } {
  if (!secrets) return {};
  const raw = secrets.get(`mcp_creds:${serverId}`);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { headers?: Record<string, string>; env?: Record<string, string> };
    return {
      ...(parsed.headers && typeof parsed.headers === 'object' ? { headers: parsed.headers } : {}),
      ...(parsed.env && typeof parsed.env === 'object' ? { env: parsed.env } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Manages outbound MCP client connections to third-party or local MCP servers
 * (e.g. QMD, Slack, Gmail, NetDocuments, iManage, custom legal knowledge MCPs),
 * exposing their discovered tools with strict Counsel OS privacy metadata so
 * `local_only`, `enterprise_only`, `advisory`, and `supervised` policies apply
 * identically to every external MCP tool.
 */
export interface ExternalMcpManagerOptions {
  baseEnv?: NodeJS.ProcessEnv;
  isolated?: boolean;
}

/** Finds the operator's approval of a configuration. Returns `null` when there is none. */
export type McpApprovalLookup = (serverId: string, configHash: string) => McpApprovalGrant | null;

export class ExternalMcpManager {
  private readonly configs = new Map<string, ExternalMcpServerConfig>();
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly errors = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly secrets?: SecretStore;
  private baseEnv?: NodeJS.ProcessEnv;
  private isolated: boolean;
  private readonly approvalLookup: McpApprovalLookup;

  private bumpGeneration(id: string): number {
    const next = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, next);
    return next;
  }

  constructor(
    initial: ExternalMcpServerConfig[] = [],
    secrets?: SecretStore,
    opts: ExternalMcpManagerOptions & { approvals?: McpApprovalLookup } = {},
  ) {
    // Without a lookup nothing is approved, so nothing starts.
    this.approvalLookup = opts.approvals ?? (() => null);
    this.secrets = secrets;
    this.baseEnv = opts.baseEnv;
    this.isolated = opts.isolated === true;
    for (const cfg of initial) {
      this.configs.set(cfg.id, cfg);
    }
  }

  /** Tears down all active MCP connections, updates environment/configs, and reconnects enabled servers. */
  async reload(configs: ExternalMcpServerConfig[], opts: ExternalMcpManagerOptions): Promise<void> {
    await this.closeAll();
    this.configs.clear();
    this.errors.clear();
    this.baseEnv = opts.baseEnv;
    this.isolated = opts.isolated === true;
    for (const cfg of configs) {
      this.configs.set(cfg.id, cfg);
    }
    await this.connectAllEnabled();
  }

  /** Identity of a server's current configuration, with the names of its stored environment variables. */
  configHash(cfg: ExternalMcpServerConfig, env = readStoredCredentials(this.secrets, cfg.id).env): string {
    return mcpServerConfigHash(cfg, Object.keys(env ?? {}));
  }

  private grantFor(cfg: ExternalMcpServerConfig): McpApprovalGrant | null {
    return this.approvalLookup(cfg.id, this.configHash(cfg));
  }

  private statusOf(cfg: ExternalMcpServerConfig): ExternalMcpServerStatus {
    const conn = this.connections.get(cfg.id);
    const lastError = this.errors.get(cfg.id);
    const grant = this.grantFor(cfg);
    return {
      ...cfg,
      effectiveLocality: resolveMcpServerLocality(cfg, grant),
      connected: Boolean(conn),
      toolCount: conn?.tools.length ?? 0,
      hasCredentials: Boolean(this.secrets?.get(`mcp_creds:${cfg.id}`)),
      approved: grant !== null,
      configHash: this.configHash(cfg),
      ...(lastError ? { lastError } : {}),
    };
  }

  snapshot(): ExternalMcpServerConfig[] {
    return [...this.configs.values()];
  }

  listStatus(): ExternalMcpServerStatus[] {
    return [...this.configs.values()].map(cfg => this.statusOf(cfg));
  }

  setCredentials(serverId: string, creds: { headers?: Record<string, string>; env?: Record<string, string> }): void {
    if (!this.secrets) return;
    const hasHeaders = creds.headers && Object.keys(creds.headers).length > 0;
    const hasEnv = creds.env && Object.keys(creds.env).length > 0;
    if (!hasHeaders && !hasEnv) {
      this.secrets.delete(`mcp_creds:${serverId}`);
    } else {
      this.secrets.set(`mcp_creds:${serverId}`, JSON.stringify(creds));
    }
  }

  /**
   * Adds or updates an external MCP server config. Always disconnects any existing
   * live connection first so reconfigured privacy/mutating flags take effect
   * immediately and stale tools never remain active (H4).
   */
  async addOrUpdate(cfg: ExternalMcpServerConfig): Promise<ExternalMcpServerStatus> {
    if (cfg.transport === 'http' && (!cfg.url || !isAllowedBaseURL(cfg.url))) {
      throw new Error(`Unsafe MCP server URL "${cfg.url ?? ''}": must be https:// or loopback http://.`);
    }
    if (cfg.transport === 'stdio' && !cfg.command?.trim()) {
      throw new Error('stdio MCP server requires a non-empty command.');
    }
    // Mutate config & bump generation synchronously BEFORE awaiting disconnect so concurrent connect/addOrUpdate/remove calls never observe stale state (Blocker 5, M1).
    const prev = this.configs.get(cfg.id);
    if (prev?.transport === 'http' && cfg.transport === 'http' && prev.url && cfg.url) {
      try {
        if (new URL(prev.url).origin !== new URL(cfg.url).origin) {
          this.secrets?.delete(`mcp_creds:${cfg.id}`);
        }
      } catch {
        this.secrets?.delete(`mcp_creds:${cfg.id}`);
      }
    }
    this.bumpGeneration(cfg.id);
    this.configs.set(cfg.id, cfg);
    this.errors.delete(cfg.id);
    await this.disconnect(cfg.id);
    return this.statusOf(this.configs.get(cfg.id) ?? cfg);
  }

  async remove(id: string): Promise<boolean> {
    this.bumpGeneration(id);
    const existed = this.configs.delete(id);
    this.errors.delete(id);
    this.secrets?.delete(`mcp_creds:${id}`);
    await this.disconnect(id);
    return existed;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ExternalMcpServerStatus> {
    const existing = this.configs.get(id);
    if (!existing) throw new Error(`unknown external MCP server: ${id}`);
    this.configs.set(id, { ...existing, enabled });
    if (!enabled) {
      this.bumpGeneration(id);
      await this.disconnect(id);
    }
    return this.listStatus().find(s => s.id === id)!;
  }

  /**
   * Connects every enabled server that the operator approved, in parallel (best-effort; errors recorded per
   * server) (H3). A server without an approval stays stopped and its status asks for one (C1).
   */
  async connectAllEnabled(): Promise<void> {
    const enabledIds = [...this.configs.values()].filter(c => c.enabled).map(c => c.id);
    await Promise.allSettled(enabledIds.map(id => this.connect(id)));
  }

  async connect(
    id: string,
    overrideCreds?: { headers?: Record<string, string>; env?: Record<string, string> },
  ): Promise<ExternalMcpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) throw new Error(`unknown external MCP server: ${id}`);
    if (!cfg.enabled) throw new Error(`external MCP server "${id}" is disabled`);

    const myGen = this.bumpGeneration(id);
    await this.disconnect(id);
    // Re-check generation after awaiting disconnect so a superseded connect never reads a newly saved token for an old URL (M1).
    if (this.generations.get(id) !== myGen) {
      return this.statusOf(this.configs.get(id) ?? cfg);
    }
    this.errors.delete(id);

    const stored = readStoredCredentials(this.secrets, id);
    const headers = overrideCreds?.headers ?? stored.headers;
    const envVars = overrideCreds?.env ?? stored.env;

    // Check the exact values that are used below: the command and the variables that reach the process.
    if (!this.approvalLookup(id, this.configHash(cfg, envVars))) {
      const err = new McpApprovalRequiredError(id);
      this.errors.set(id, err.message);
      throw err;
    }

    const client = new Client({ name: 'counsel-os-client', version: '2.0.0-alpha.0' }, { capabilities: {} });
    let closeTransport: () => Promise<void> = async () => {
      await client.close().catch(() => {});
    };

    const markDisconnected = (reason?: string) => {
      const current = this.connections.get(id);
      if (current && current.client === client) {
        this.connections.delete(id);
        if (reason) this.errors.set(id, reason);
      }
    };

    try {
      if (cfg.transport === 'stdio') {
        const transport = new StdioClientTransport({
          command: cfg.command!,
          args: cfg.args ?? [],
          env: buildStdioMcpEnv({
            baseEnv: this.baseEnv,
            isolated: this.isolated,
            extraEnv: envVars,
          }),
          stderr: 'pipe',
        });
        // Only `onclose` removes a connection; non-fatal `onerror` events (e.g. stdout log lines or SSE hiccups) only record `lastError` (Blocker 2).
        transport.onclose = () => markDisconnected('MCP server process closed');
        transport.onerror = err => {
          if (this.generations.get(id) === myGen) {
            this.errors.set(id, err instanceof Error ? err.message : String(err));
          }
        };
        await client.connect(transport);
        closeTransport = async () => {
          transport.onclose = undefined;
          transport.onerror = undefined;
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
        };
      } else {
        if (!cfg.url || !isAllowedBaseURL(cfg.url)) {
          throw new Error(`Unsafe MCP URL: ${cfg.url ?? ''}`);
        }
        const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
          ...(headers && Object.keys(headers).length > 0 ? { requestInit: { headers } } : {}),
        });
        transport.onclose = () => markDisconnected('MCP HTTP connection closed');
        transport.onerror = err => {
          if (this.generations.get(id) === myGen) {
            this.errors.set(id, err instanceof Error ? err.message : String(err));
          }
        };
        await client.connect(transport);
        closeTransport = async () => {
          transport.onclose = undefined;
          transport.onerror = undefined;
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
        };
      }

      if (this.generations.get(id) !== myGen) {
        await closeTransport();
        return this.statusOf(this.configs.get(id) ?? cfg);
      }

      // Paginate through all pages of listTools (L5).
      const allServerTools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const listed = await client.listTools(cursor ? { cursor } : undefined);
        for (const t of listed.tools ?? []) {
          allServerTools.push({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema as Record<string, unknown> | undefined,
          });
        }
        if (!listed.nextCursor) break;
        cursor = listed.nextCursor;
      }

      // Discard superseded connection if server was reconfigured/removed while connecting (Blocker 5).
      if (this.generations.get(id) !== myGen) {
        await closeTransport();
        return this.statusOf(this.configs.get(id) ?? cfg);
      }

      const tools: ExternalMcpToolDescriptor[] = allServerTools.map(t => {
        const safeName = buildSafeMcpToolName(cfg.id, t.name);
        const schema: Record<string, unknown> =
          t.inputSchema && typeof t.inputSchema === 'object'
            ? t.inputSchema
            : { type: 'object', properties: {} };
        return {
          serverId: cfg.id,
          originalName: t.name,
          name: safeName,
          description: `[External MCP: ${cfg.name} · ${t.name}] ${t.description ?? t.name}`,
          inputSchema: z.record(z.string(), z.unknown()).default({}),
          rawJsonSchema: schema,
          ...this.toolPolicy(cfg),
          external: true as const,
          execute: async (input, execCtx) => {
            if (execCtx.signal.aborted) throw new Error('run cancelled');
            // The operator can revoke the approval while a turn holds this tool.
            const live = this.configs.get(cfg.id);
            if (!live || !this.grantFor(live)) throw new McpApprovalRequiredError(cfg.id);
            const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
            const timeoutSignal = AbortSignal.timeout(TOOL_CALL_TIMEOUT_MS);
            const combined = AbortSignal.any([execCtx.signal, timeoutSignal]);
            const res = await client.callTool(
              { name: t.name, arguments: args },
              undefined,
              { signal: combined, timeout: TOOL_CALL_TIMEOUT_MS },
            );
            // Propagate MCP tool-level errors so the engine marks tool_result.isError = true (M6).
            if (res && typeof res === 'object' && (res as { isError?: unknown }).isError === true) {
              const content = (res as { content?: Array<{ type?: string; text?: string }> }).content;
              const text = content?.map(c => c.text).filter(Boolean).join('\n') || `MCP tool "${t.name}" failed.`;
              throw new Error(text);
            }
            return res;
          },
        };
      });

      this.connections.set(cfg.id, { client, close: closeTransport, tools });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.generations.get(id) === myGen) {
        this.errors.set(cfg.id, msg);
      }
      await closeTransport().catch(() => {});
      throw err;
    }

    return this.listStatus().find(s => s.id === cfg.id)!;
  }

  /** Policy flags of a server's tools. The stricter of the configuration and the approval wins. */
  private toolPolicy(
    cfg: ExternalMcpServerConfig,
  ): Pick<ExternalMcpToolDescriptor, 'locality' | 'mutating' | 'enterpriseApproved'> {
    const grant = this.grantFor(cfg);
    return {
      locality: resolveMcpServerLocality(cfg, grant),
      mutating: cfg.mutating || (grant?.mutating ?? true),
      enterpriseApproved: cfg.enterpriseApproved && (grant?.enterpriseApproved ?? false),
    };
  }

  async disconnect(id: string): Promise<void> {
    const active = this.connections.get(id);
    if (!active) return;
    this.connections.delete(id);
    await active.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    // Bump every server generation first so any in-flight connect() is immediately cancelled & discarded (Blocker 5).
    for (const id of this.configs.keys()) {
      this.bumpGeneration(id);
    }
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map(id => this.disconnect(id)));
  }

  /** Returns all currently connected & enabled external MCP tools for injection into CounselEngine. */
  getActiveTools(): ExternalMcpToolDescriptor[] {
    const out: ExternalMcpToolDescriptor[] = [];
    for (const [id, conn] of this.connections.entries()) {
      const cfg = this.configs.get(id);
      if (!cfg?.enabled || !this.grantFor(cfg)) continue;
      const policy = this.toolPolicy(cfg);
      out.push(...conn.tools.map(tool => ({ ...tool, ...policy })));
    }
    return out;
  }
}
