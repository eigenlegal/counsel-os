import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { PrivacyViolationError, type MatterPolicy } from '@counsel-os/contracts';
import {
  buildEngineTools,
  computeDisallowedMatters,
  resolvePracticePathLocality,
  type CounselEngine,
} from '@counsel-os/engine';
import { isProviderAllowedByLocality, type ProviderDriver } from '@counsel-os/providers';
import { foldSegment } from '@counsel-os/storage';

export interface CounselMcpOptions {
  /**
   * External MCP clients (Cursor, Claude Code, Codex, etc.) generally send tool
   * outputs to cloud LLMs. Therefore `local_only` and `enterprise_only` matters
   * are HIDDEN by default unless `allowLocalMatters: true` is passed for a local
   * model host.
   */
  allowLocalMatters?: boolean;
  /** Restrict MCP tools to read-only (`advisory`) mode. */
  readOnly?: boolean;
  /** Optional matter to scope MCP tool calls to. */
  matterId?: string | null;
}

function syntheticClientDriver(allowLocalMatters: boolean): ProviderDriver {
  return {
    id: allowLocalMatters ? 'mcp-client/local' : 'mcp-client/cloud',
    vendor: 'mcp-client',
    kind: 'harness',
    capabilities: {
      tools: true,
      caching: false,
      thinking: false,
      vision: false,
      webSearch: false,
      contextTokens: 200_000,
      auth: allowLocalMatters ? 'local' : 'apikey',
      locality: allowLocalMatters ? 'local' : 'cloud',
    },
    async *runTurn() {
      /* never invoked directly; used solely for locality policy checks */
    },
  };
}

/**
 * First-class public MCP server exposing Counsel OS Tools, Resources, and Prompts
 * to any external AI client (T3 Code, Cursor, Codex, Claude Code, Gemini CLI,
 * Claude Desktop). Backed by the exact same `CounselEngine`, approval queue, and
 * fresh cross-matter privacy guards as the Electron desktop app.
 */
export function createCounselMcpServer(engine: CounselEngine, opts: CounselMcpOptions = {}): McpServer {
  const allowLocalMatters = opts.allowLocalMatters === true;
  const driver = syntheticClientDriver(allowLocalMatters);
  const wsLocality = engine.getWorkspaceLocality();
  const policy: MatterPolicy = {
    // When --allow-local-matters is explicitly enabled for a strictly local MCP host,
    // use local_only policy so local matters are readable AND cloud tools remain blocked (Blocker 3 + C2).
    locality: allowLocalMatters ? 'local_only' : wsLocality,
    interactionMode: opts.readOnly ? 'advisory' : 'working',
    source: allowLocalMatters ? 'workspace' : wsLocality === 'standard' ? 'default' : 'workspace',
    ...(opts.matterId ? { matterId: opts.matterId } : {}),
  };

  // Create an MCP thread lazily (not in read-only mode unless needed).
  let mcpThreadId: string | null = null;
  const ensureThreadId = (): string => {
    if (!mcpThreadId) {
      mcpThreadId = engine.createThread({
        title: 'MCP Client Session',
        ...(opts.matterId ? { matterId: opts.matterId } : {}),
      }).id;
    }
    return mcpThreadId;
  };

  const server = new McpServer({
    name: 'counsel-os',
    version: '2.0.0-alpha.0',
  });

  const tools = buildEngineTools({
    workspace: engine.workspace,
    db: engine.db,
    driver,
    policy,
    workspaceLocality: wsLocality,
    connectors: engine.connectors,
    activeMatterId: opts.matterId ?? null,
    threadId: opts.readOnly ? 'mcp-readonly' : ensureThreadId(),
    runId: 'mcp-session',
    // External MCP tool calls are not persisted as thread events on the MCP session thread.
    // Omit threadId from redline snapshots and fail closed on Review Slip provenance (P1-J).
    untrackedThread: true,
  });

  for (const t of tools) {
    const shape =
      t.inputSchema instanceof z.ZodObject ? (t.inputSchema as z.ZodObject<z.ZodRawShape>).shape : {};
    server.tool(t.name, t.description, shape, async (args: Record<string, unknown>, extra) => {
      const parsed = t.inputSchema.safeParse(args);
      if (!parsed.success) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Invalid arguments: ${parsed.error.message}` }],
        };
      }
      try {
        const signal = extra?.signal ?? new AbortController().signal;
        const result = await t.execute(parsed.data, { signal });
        return {
          content: [
            {
              type: 'text' as const,
              text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
        };
      }
    });
  }

  // ── MCP Resources (freshly filtered via computeDisallowedMatters on EVERY read — H3) ──

  server.resource('practice', 'counsel://practice', async uri => {
    const practiceLoc = resolvePracticePathLocality(
      engine.workspace,
      'practice/practice.md',
      engine.getWorkspaceLocality(),
    );
    if (!isProviderAllowedByLocality(driver, practiceLoc)) {
      throw new PrivacyViolationError(
        `Access denied: practice/practice.md is marked ${practiceLoc} and is hidden from cloud MCP clients. Restart with --allow-local-matters for a local-only model host.`,
      );
    }
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: engine.workspace.exists('practice/practice.md')
            ? engine.workspace.readText('practice/practice.md')
            : '# Your Practice\n',
        },
      ],
    };
  });

  server.resource('matters', 'counsel://matters', async uri => {
    const blocked = computeDisallowedMatters(engine.db, engine.workspace, driver, wsLocality);
    engine.db.syncMattersFromWorkspace(engine.workspace, wsLocality);
    const visible = engine.db.listMatters().filter(m => !blocked.has(foldSegment(m.id)));
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(visible, null, 2),
        },
      ],
    };
  });

  server.resource('docket', 'counsel://docket', async uri => {
    const blocked = computeDisallowedMatters(engine.db, engine.workspace, driver, wsLocality);
    const report = engine.docket(60);
    const filtered = {
      ...report,
      overdue: report.overdue.filter(e => !blocked.has(foldSegment(e.matterId))),
      dueSoon: report.dueSoon.filter(e => !blocked.has(foldSegment(e.matterId))),
      upcoming: report.upcoming.filter(e => !blocked.has(foldSegment(e.matterId))),
      malformed: report.malformed.filter(e => !blocked.has(foldSegment(e.matterId))),
    };
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(filtered, null, 2),
        },
      ],
    };
  });

  // ── MCP Prompts ──────────────────────────────────────────────────────────

  server.prompt(
    'review-contract',
    'Review a contract against Your Practice, counterparty history, and live primary law.',
    { path: z.string().describe('Workspace-relative path to the contract (.docx or .md)') },
    ({ path }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Review the contract at "${path}" using Counsel OS:\n` +
              `1. Read the document with docx_read (or workspace_read) and read counsel://practice.\n` +
              `2. Search workspace_search for any prior history with the counterparty.\n` +
              `3. Verify any regulatory issues via eCFR, U.S. Code, CourtListener, SEC EDGAR, or public_web_fetch.\n` +
              `4. Deliver Green / Yellow / Red clause verdicts with concrete counter-language.\n` +
              `5. Propose any durable playbook/counterparty learnings via propose_update.`,
          },
        },
      ],
    }),
  );

  server.prompt(
    'redline-document',
    'Produce a native Word tracked-changes redline (.docx) with counterparty-facing margin comments.',
    {
      path: z.string().describe('Workspace-relative path to the source .docx'),
      focus: z.string().optional().describe('Optional focus areas or instructions'),
    },
    ({ path, focus }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Load the "redline" primitive via read_primitive, read "${path}" with docx_read, and apply surgical ` +
              `tracked-changes redlines with constructive margin comments via docx_apply_redlines.` +
              (focus ? `\n\nFocus: ${focus}` : ''),
          },
        },
      ],
    }),
  );

  server.prompt('docket-sweep', 'Run a read-only deadline sweep across all permitted matters.', () => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: 'Call docket_sweep and present overdue, due-soon, upcoming, and malformed deadlines in one clean table.',
        },
      },
    ],
  }));

  return server;
}

/**
 * Runs the MCP server over stdio and stays alive until the transport closes,
 * stdin ends, or SIGINT/SIGTERM arrives — then cleanly closes `engine` (C3).
 */
export async function runMcpStdio(engine: CounselEngine, opts: CounselMcpOptions = {}): Promise<void> {
  const server = createCounselMcpServer(engine, opts);
  const transport = new StdioServerTransport();

  const done = new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.stdin.off('end', finish);
      process.stdin.off('close', finish);
      resolve();
    };
    transport.onclose = finish;
    process.stdin.once('end', finish);
    process.stdin.once('close', finish);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });

  await server.connect(transport);
  try {
    await done;
  } finally {
    await server.close().catch(() => {});
    engine.close();
  }
}
