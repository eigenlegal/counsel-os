import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  type ApprovalRequest,
  type ArtifactKind,
  type ArtifactSummary,
  type MatterPolicy,
} from '@counsel-os/contracts';
import {
  AuthorityLookup,
  StatuteLookup,
  fetchEcfrAuthority,
  fetchUscStatute,
  publisherHash,
  publisherKey,
} from '@counsel-os/connectors';
import {
  applyRedlines,
  checkDocx,
  checkText,
  compareDocuments,
  compareOutputName,
  detectFormat,
  diffRounds,
  docxToMarkdown,
  extractRedlines,
  openDocx,
  redlineOutputName,
} from '@counsel-os/documents';
import { getPrimitive, listPrimitiveNames } from '@counsel-os/methodology';
import type { ToolDef } from '@counsel-os/providers';
import {
  StateDb,
  WorkspaceStore,
  isMatterPath,
  isProtectedKnowledgePath,
  sweepDocket,
} from '@counsel-os/storage';

export interface PolicyScopedTool extends ToolDef {
  /** Whether this tool sends data off the user's machine. */
  locality: 'local' | 'cloud';
  /** Whether this tool mutates workspace files or external systems. */
  mutating?: boolean;
}

export interface ToolAssemblyContext {
  workspace: WorkspaceStore;
  db: StateDb;
  policy: MatterPolicy;
  threadId: string;
  runId: string;
  extraTools?: PolicyScopedTool[];
  onApprovalRequested?: (approval: ApprovalRequest) => void;
  onArtifactProduced?: (artifact: { id: string; path: string; kind: ArtifactKind; summary: ArtifactSummary }) => void;
  onCitation?: (citation: { sourceId: string; title: string; url?: string }) => void;
}

/**
 * Builds the policy-filtered toolset for a run:
 * - `local_only` strips every cloud tool (including live eCFR/USC/web/cloud MCP).
 * - `advisory` strips every mutating tool (no file writes or redline generation).
 */
export function buildEngineTools(ctx: ToolAssemblyContext): ToolDef[] {
  const all: PolicyScopedTool[] = [
    {
      name: 'workspace_read',
      locality: 'local',
      description: 'Read a text/markdown file from the local workspace by workspace-relative path (e.g. practice/practice.md).',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => ({
        path,
        content: ctx.workspace.readText(path),
        version: ctx.workspace.version(path),
      }),
    },
    {
      name: 'workspace_list',
      locality: 'local',
      description: 'List files and folders inside a workspace-relative directory (use "." for root).',
      inputSchema: z.object({ dir: z.string().default('.') }),
      execute: async ({ dir }: { dir: string }) => ctx.workspace.list(dir),
    },
    {
      name: 'workspace_search',
      locality: 'local',
      description: 'Full-text search across Your Practice, Counterparties, and Matters (including indexed .docx and .pdf text).',
      inputSchema: z.object({
        query: z.string(),
        kind: z.enum(['practice', 'counterparty', 'matter']).optional(),
        matterId: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async ({ query, kind, matterId, limit }: { query: string; kind?: string; matterId?: string; limit?: number }) =>
        ctx.db.search(query, { kind, matterId, limit }),
    },
    {
      name: 'read_primitive',
      locality: 'local',
      description: `Load detailed methodology instructions for a primitive (${listPrimitiveNames().join(', ')}).`,
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }: { name: string }) => {
        const text = getPrimitive(name);
        if (!text) throw new Error(`unknown primitive: ${name}. Available: ${listPrimitiveNames().join(', ')}`);
        return text;
      },
    },
    {
      name: 'matter_write',
      locality: 'local',
      mutating: true,
      description: 'Write or update a markdown note strictly inside matters/<matter-id>/. Refuses practice/ and counterparties/.',
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        expectedVersion: z.string().nullable().optional(),
      }),
      execute: async ({ path, content, expectedVersion }: { path: string; content: string; expectedVersion?: string | null }) => {
        if (!isMatterPath(path) || isProtectedKnowledgePath(path)) {
          throw new Error(`matter_write only writes inside matters/. Use propose_update for ${path}.`);
        }
        const version = ctx.workspace.writeText(path, content, { expectedVersion });
        return { path, version };
      },
    },
    {
      name: 'propose_update',
      locality: 'local',
      description: 'Propose an update to Your Practice (practice/) or Counterparties (counterparties/) for one-click lawyer approval.',
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        rationale: z.string(),
      }),
      execute: async ({ path, content, rationale }: { path: string; content: string; rationale: string }) => {
        const { normalized } = ctx.workspace.resolveSafe(path);
        const kind = normalized.toLowerCase().startsWith('counterparties/') ? 'counterparty_update' : 'practice_update';
        const expectedVersion = ctx.workspace.version(normalized);
        const approval = ctx.db.createApproval({
          threadId: ctx.threadId,
          runId: ctx.runId,
          kind,
          targetPath: normalized,
          rationale,
          proposedContent: content,
          expectedVersion,
        });
        ctx.onApprovalRequested?.(approval);
        return { approvalId: approval.id, status: approval.status, path: normalized };
      },
    },
    {
      name: 'docx_read',
      locality: 'local',
      description: 'Read a .docx file in the workspace as markdown (including tracked changes and comments).',
      inputSchema: z.object({
        path: z.string(),
        changes: z.enum(['all', 'accept', 'reject']).default('all'),
      }),
      execute: async ({ path, changes }: { path: string; changes: 'all' | 'accept' | 'reject' }) => {
        const pkg = openDocx(ctx.workspace.readBytes(path));
        return docxToMarkdown(pkg, { changes, comments: true });
      },
    },
    {
      name: 'docx_extract_redlines',
      locality: 'local',
      description: 'Extract counterparty tracked changes and margin comments from a returned .docx.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        const pkg = openDocx(ctx.workspace.readBytes(path));
        return extractRedlines(pkg, path);
      },
    },
    {
      name: 'docx_check',
      locality: 'local',
      description: 'Run deterministic mechanical QA (dangling cross-references, undefined terms, exhibits, party-name drift) on a .docx or .md.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        const fmt = detectFormat(path);
        const bytes = ctx.workspace.readBytes(path);
        return fmt === 'docx'
          ? checkDocx(openDocx(bytes), path)
          : checkText(new TextDecoder('utf-8').decode(bytes), fmt, path);
      },
    },
    {
      name: 'docx_diff_rounds',
      locality: 'local',
      description: 'Compare negotiation rounds (our sent draft vs counterparty returned draft, with optional baseline).',
      inputSchema: z.object({
        ours: z.string(),
        theirs: z.string(),
        base: z.string().optional(),
      }),
      execute: async ({ ours, theirs, base }: { ours: string; theirs: string; base?: string }) =>
        diffRounds({
          ours: openDocx(ctx.workspace.readBytes(ours)),
          theirs: openDocx(ctx.workspace.readBytes(theirs)),
          base: base ? openDocx(ctx.workspace.readBytes(base)) : null,
          names: { ours, theirs, base: base ?? null },
        }),
    },
    {
      name: 'docx_apply_redlines',
      locality: 'local',
      mutating: true,
      description: 'Apply native Word tracked-changes redlines and margin comments to a .docx, saving a new file under matters/ without overwriting the original.',
      inputSchema: z.object({
        original: z.string(),
        items: z.array(
          z.object({
            current: z.string(),
            proposed: z.string(),
            comment: z.string().nullable().optional(),
            author: z.string().optional(),
            match: z.record(z.string(), z.unknown()).nullable().optional(),
          }),
        ),
        track: z.boolean().default(true),
        author: z.string().default('Counsel OS'),
        output: z.string().optional(),
      }),
      execute: async ({
        original,
        items,
        track,
        author,
        output,
      }: {
        original: string;
        items: Array<{ current: string; proposed: string; comment?: string | null; author?: string; match?: Record<string, unknown> | null }>;
        track: boolean;
        author: string;
        output?: string;
      }) => {
        const pkg = openDocx(ctx.workspace.readBytes(original));
        const result = applyRedlines(pkg, items, { track, defaultAuthor: author });
        const bytes = pkg.save();
        const defaultName = redlineOutputName(original, new Date());
        const target = output ?? defaultName;
        if (!isMatterPath(target)) {
          throw new Error(`Redlined documents must be saved inside matters/: got ${target}`);
        }
        let finalPath = target;
        if (ctx.workspace.exists(finalPath)) {
          finalPath = join(dirname(finalPath), `${randomUUID().slice(0, 6)}-${finalPath.split('/').pop()}`).replace(/\\/g, '/');
        }
        ctx.workspace.writeBytesExclusive(finalPath, bytes);
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.applied.length,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalPath, kind: 'docx-redline', summary });
        return { output: finalPath, summary, applied: result.applied.length, skipped: result.skipped };
      },
    },
    {
      name: 'docx_compare',
      locality: 'local',
      mutating: true,
      description: 'Compare two independently edited .docx files and generate a native tracked-changes comparison .docx.',
      inputSchema: z.object({
        original: z.string(),
        revised: z.string(),
        author: z.string().default('Counsel OS'),
        output: z.string().optional(),
      }),
      execute: async ({ original, revised, author, output }: { original: string; revised: string; author: string; output?: string }) => {
        const pkg = openDocx(ctx.workspace.readBytes(original));
        const result = compareDocuments(pkg, openDocx(ctx.workspace.readBytes(revised)), { author });
        const bytes = pkg.save();
        const target = output ?? compareOutputName(original, new Date());
        if (!isMatterPath(target)) throw new Error(`Comparison output must be inside matters/: got ${target}`);
        ctx.workspace.writeBytesExclusive(target, bytes);
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.paragraphs.changed + result.paragraphs.inserted + result.paragraphs.deleted,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: target, kind: 'docx-compare', summary });
        return { output: target, summary };
      },
    },
    {
      name: 'docket_sweep',
      locality: 'local',
      description: 'Sweep all matters for upcoming, overdue, and malformed deadlines.',
      inputSchema: z.object({ windowDays: z.number().int().min(1).max(365).default(60) }),
      execute: async ({ windowDays }: { windowDays: number }) => sweepDocket(ctx.workspace, { windowDays }),
    },
    {
      name: 'ecfr_lookup',
      locality: 'cloud',
      description: 'Fetch exact current (or dated) U.S. federal regulation text from eCFR with verifiable citation metadata.',
      inputSchema: AuthorityLookup,
      execute: async (input: z.infer<typeof AuthorityLookup>, execCtx) => {
        const snap = await fetchEcfrAuthority(input, execCtx.signal);
        const receipt = ctx.db.saveAuthorityReceipt({
          publisher: snap.publication.publisher,
          key: publisherKey(snap.publication),
          title: snap.title,
          url: snap.publication.url,
          versionDate: snap.publication.versionDate,
          retrievedAt: snap.retrievedAt,
          sha256: publisherHash(snap.bytes),
          bodyText: snap.extracted.body ?? '',
          notes: snap.extracted.extraction.notes,
        });
        ctx.onCitation?.({ sourceId: receipt.id, title: receipt.title, url: receipt.url });
        return { receiptId: receipt.id, title: receipt.title, url: receipt.url, versionDate: receipt.versionDate, text: receipt.bodyText, notes: receipt.notes };
      },
    },
    {
      name: 'uscode_lookup',
      locality: 'cloud',
      description: 'Fetch exact U.S. Code federal statute text from uscode.house.gov with laws-in-effect metadata.',
      inputSchema: StatuteLookup,
      execute: async (input: z.infer<typeof StatuteLookup>, execCtx) => {
        const snap = await fetchUscStatute(input, execCtx.signal);
        const receipt = ctx.db.saveAuthorityReceipt({
          publisher: snap.publication.publisher,
          key: publisherKey(snap.publication),
          title: snap.title,
          url: snap.publication.url,
          versionDate: snap.publication.versionDate,
          retrievedAt: snap.retrievedAt,
          sha256: publisherHash(snap.bytes),
          bodyText: snap.extracted.body ?? '',
          notes: snap.extracted.extraction.notes,
        });
        ctx.onCitation?.({ sourceId: receipt.id, title: receipt.title, url: receipt.url });
        return { receiptId: receipt.id, title: receipt.title, url: receipt.url, versionDate: receipt.versionDate, text: receipt.bodyText, notes: receipt.notes };
      },
    },
    ...(ctx.extraTools ?? []),
  ];

  return all
    .filter(t => (ctx.policy.locality === 'local_only' ? t.locality === 'local' : true))
    .filter(t => (ctx.policy.interactionMode === 'advisory' ? !t.mutating : true))
    .map(({ locality: _l, mutating: _m, ...toolDef }) => toolDef);
}
