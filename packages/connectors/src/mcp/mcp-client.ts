import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { isAllowedBaseURL, isLoopbackURL, type Locality } from '@counsel-os/contracts';
import type { ExternalMcpServerConfig } from '@counsel-os/platform';

export interface ExternalMcpToolDescriptor {
  serverId: string;
  originalName: string;
  name: string;
  description: string;
  inputSchema: z.ZodType;
  locality: Locality;
  mutating: boolean;
  enterpriseApproved: boolean;
  execute: (input: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>;
}

export interface ExternalMcpServerStatus extends ExternalMcpServerConfig {
  effectiveLocality: Locality;
  connected: boolean;
  toolCount: number;
  lastError?: string;
}

interface ActiveConnection {
  client: Client;
  close: () => Promise<void>;
  tools: ExternalMcpToolDescriptor[];
}

function sanitizeToolPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 48) || 'tool';
}

/**
 * Computes the true privacy locality of an external MCP server.
 * Remote HTTP servers are ALWAYS `'cloud'` regardless of config claims;
 * loopback HTTP servers can be `'local'`; stdio servers honor their declared
 * locality (defaulting fail-closed to `'cloud'`).
 */
export function resolveMcpServerLocality(cfg: ExternalMcpServerConfig): Locality {
  if (cfg.transport === 'http') {
    if (!cfg.url || !isLoopbackURL(cfg.url)) return 'cloud';
    return cfg.locality;
  }
  return cfg.locality;
}

/**
 * Manages outbound MCP client connections to third-party or local MCP servers
 * (e.g. QMD, Slack, Gmail, NetDocuments, iManage, custom legal knowledge MCPs),
 * exposing their discovered tools with strict Counsel OS privacy metadata so
 * `local_only`, `enterprise_only`, `advisory`, and `supervised` policies apply
 * identically to every external MCP tool.
 */
export class ExternalMcpManager {
  private readonly configs = new Map<string, ExternalMcpServerConfig>();
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly errors = new Map<string, string>();

  constructor(initial: ExternalMcpServerConfig[] = []) {
    for (const cfg of initial) {
      this.configs.set(cfg.id, cfg);
    }
  }

  snapshot(): ExternalMcpServerConfig[] {
    return [...this.configs.values()];
  }

  listStatus(): ExternalMcpServerStatus[] {
    return [...this.configs.values()].map(cfg => {
      const conn = this.connections.get(cfg.id);
      const lastError = this.errors.get(cfg.id);
      return {
        ...cfg,
        effectiveLocality: resolveMcpServerLocality(cfg),
        connected: Boolean(conn),
        toolCount: conn?.tools.length ?? 0,
        ...(lastError ? { lastError } : {}),
      };
    });
  }

  addOrUpdate(cfg: ExternalMcpServerConfig): ExternalMcpServerStatus {
    if (cfg.transport === 'http' && (!cfg.url || !isAllowedBaseURL(cfg.url))) {
      throw new Error(`Unsafe MCP server URL "${cfg.url ?? ''}": must be https:// or loopback http://.`);
    }
    if (cfg.transport === 'stdio' && !cfg.command?.trim()) {
      throw new Error('stdio MCP server requires a non-empty command.');
    }
    this.configs.set(cfg.id, cfg);
    this.errors.delete(cfg.id);
    return this.listStatus().find(s => s.id === cfg.id)!;
  }

  async remove(id: string): Promise<boolean> {
    await this.disconnect(id);
    this.errors.delete(id);
    return this.configs.delete(id);
  }

  async setEnabled(id: string, enabled: boolean): Promise<ExternalMcpServerStatus> {
    const existing = this.configs.get(id);
    if (!existing) throw new Error(`unknown external MCP server: ${id}`);
    this.configs.set(id, { ...existing, enabled });
    if (!enabled) {
      await this.disconnect(id);
    }
    return this.listStatus().find(s => s.id === id)!;
  }

  async connect(id: string, authHeaders?: Record<string, string>): Promise<ExternalMcpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) throw new Error(`unknown external MCP server: ${id}`);
    if (!cfg.enabled) throw new Error(`external MCP server "${id}" is disabled`);

    await this.disconnect(id);
    this.errors.delete(id);

    const client = new Client({ name: 'counsel-os-client', version: '2.0.0-alpha.0' }, { capabilities: {} });
    let closeTransport: () => Promise<void>;

    try {
      if (cfg.transport === 'stdio') {
        const transport = new StdioClientTransport({
          command: cfg.command!,
          args: cfg.args ?? [],
          stderr: 'pipe',
        });
        await client.connect(transport);
        closeTransport = async () => {
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
        };
      } else {
        if (!cfg.url || !isAllowedBaseURL(cfg.url)) {
          throw new Error(`Unsafe MCP URL: ${cfg.url ?? ''}`);
        }
        const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
          ...(authHeaders ? { requestInit: { headers: authHeaders } } : {}),
        });
        await client.connect(transport);
        closeTransport = async () => {
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
        };
      }

      const listed = await client.listTools();
      const effectiveLocality = resolveMcpServerLocality(cfg);
      const tools: ExternalMcpToolDescriptor[] = (listed.tools ?? []).map(t => ({
        serverId: cfg.id,
        originalName: t.name,
        name: `mcp_${sanitizeToolPart(cfg.id)}_${sanitizeToolPart(t.name)}`,
        description: `[External MCP: ${cfg.name}] ${t.description ?? t.name}`,
        inputSchema: z.record(z.string(), z.unknown()).default({}),
        locality: effectiveLocality,
        mutating: cfg.mutating,
        enterpriseApproved: cfg.enterpriseApproved,
        execute: async (input, execCtx) => {
          if (execCtx.signal.aborted) throw new Error('run cancelled');
          const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
          const res = await client.callTool({ name: t.name, arguments: args });
          return res;
        },
      }));

      this.connections.set(cfg.id, { client, close: closeTransport, tools });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(cfg.id, msg);
      await client.close().catch(() => {});
      throw err;
    }

    return this.listStatus().find(s => s.id === cfg.id)!;
  }

  async disconnect(id: string): Promise<void> {
    const active = this.connections.get(id);
    if (!active) return;
    this.connections.delete(id);
    await active.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map(id => this.disconnect(id)));
  }

  /** Returns all currently connected & enabled external MCP tools for injection into CounselEngine. */
  getActiveTools(): ExternalMcpToolDescriptor[] {
    const out: ExternalMcpToolDescriptor[] = [];
    for (const [id, conn] of this.connections.entries()) {
      const cfg = this.configs.get(id);
      if (!cfg?.enabled) continue;
      out.push(...conn.tools);
    }
    return out;
  }
}
