import { randomUUID } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { z } from 'zod';
import {
  PrivacyViolationError,
  type ApprovalRequest,
  type ArtifactKind,
  type ArtifactSummary,
  type MatterPolicy,
} from '@counsel-os/contracts';
import {
  AuthorityLookup,
  CourtListenerQuery,
  EdgarQuery,
  StatuteLookup,
  WebSearchQuery,
  fetchEcfrAuthority,
  fetchUscStatute,
  publisherHash,
  publisherKey,
  runWebSearch,
  searchCourtListener,
  searchEdgar,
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
import { isProviderAllowedByLocality, type ProviderDriver, type ToolDef } from '@counsel-os/providers';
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
  /** Required explicit flag: true if the tool mutates files or triggers external side effects. */
  mutating: boolean;
  /** Required explicit flag: true if this cloud tool is approved for `enterprise_only` matters. */
  enterpriseApproved: boolean;
}

export interface ToolAssemblyContext {
  workspace: WorkspaceStore;
  db: StateDb;
  driver: ProviderDriver;
  policy: MatterPolicy;
  activeMatterId: string | null;
  threadId: string;
  runId: string;
  extraTools?: PolicyScopedTool[];
  onApprovalRequested?: (approval: ApprovalRequest) => void;
  onArtifactProduced?: (artifact: { id: string; path: string; kind: ArtifactKind; summary: ArtifactSummary }) => void;
  onCitation?: (citation: { sourceId: string; title: string; url?: string }) => void;
}

const PROTECTED_TEXT_EXTS = new Set(['.md', '.txt']);

/**
 * Computes every matter ID that the current `driver` is NOT allowed to read.
 * Prevents cross-matter privacy leaks (C1): a cloud run on a `standard` matter
 * can never read, list, search, docket-sweep, or inspect `.docx` files from a
 * `local_only` (or unpermitted `enterprise_only`) matter.
 */
export function computeDisallowedMatters(
  db: StateDb,
  workspace: WorkspaceStore,
  driver: ProviderDriver,
): Set<string> {
  const blocked = new Set<string>();
  for (const matter of db.listMatters()) {
    const effective = db.policyForMatter(matter.id, 'standard', workspace);
    if (!isProviderAllowedByLocality(driver, effective.locality)) {
      blocked.add(matter.id);
    }
  }
  return blocked;
}

function assertPathReadableByDriver(
  workspace: WorkspaceStore,
  relPath: string,
  disallowedMatters: ReadonlySet<string>,
): void {
  const { normalized } = workspace.resolveSafe(relPath);
  const { kind, matterId } = workspace.classifyPath(normalized);
  if (kind === 'matter' && matterId && disallowedMatters.has(matterId)) {
    throw new PrivacyViolationError(
      `Access denied: matter "${matterId}" has stricter data locality than the active model.`,
    );
  }
}

function pickUniquePath(workspace: WorkspaceStore, target: string): string {
  if (!workspace.exists(target)) return target;
  const dir = dirname(target);
  const base = target.split('/').pop() ?? target;
  for (let i = 0; i < 10; i++) {
    const candidate = `${dir === '.' ? '' : `${dir}/`}${randomUUID().slice(0, 6)}-${base}`;
    if (!workspace.exists(candidate)) return candidate;
  }
  throw new Error('Could not allocate a unique output filename.');
}

function isToolPermittedByPolicy(tool: PolicyScopedTool, policy: MatterPolicy): boolean {
  if (policy.locality === 'local_only' && tool.locality !== 'local') return false;
  if (policy.locality === 'enterprise_only' && tool.locality !== 'local' && !tool.enterpriseApproved) return false;
  if (policy.interactionMode === 'advisory' && tool.mutating) return false;
  return true;
}

/**
 * Builds the policy-filtered, matter-scoped toolset for a run:
 * - Cross-matter privacy isolation (C1): read/list/search/docx/docket refuse disallowed matters.
 * - `local_only` strips every cloud tool.
 * - `enterprise_only` strips cloud tools without `enterpriseApproved: true`.
 * - `advisory` strips all mutating tools (including `propose_update`).
 * - `supervised` gates mutating & cloud tools behind an explicit `tool_call` approval request.
 * - Re-checks policy at execution time (H7) against fresh policy state.
 */
export function buildEngineTools(ctx: ToolAssemblyContext): ToolDef[] {
  const disallowed = computeDisallowedMatters(ctx.db, ctx.workspace, ctx.driver);

  const all: PolicyScopedTool[] = [
    {
      name: 'workspace_read',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Read a text/markdown file from the local workspace by workspace-relative path (e.g. practice/practice.md).',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        assertPathReadableByDriver(ctx.workspace, path, disallowed);
        return {
          path,
          content: ctx.workspace.readText(path),
          version: ctx.workspace.version(path),
        };
      },
    },
    {
      name: 'workspace_list',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'List files and folders inside a workspace-relative directory (use "." for root).',
      inputSchema: z.object({ dir: z.string().default('.') }),
      execute: async ({ dir }: { dir: string }) => {
        assertPathReadableByDriver(ctx.workspace, dir, disallowed);
        return ctx.workspace.list(dir).filter(entry => {
          const { kind, matterId } = ctx.workspace.classifyPath(entry.path);
          return !(kind === 'matter' && matterId && disallowed.has(matterId));
        });
      },
    },
    {
      name: 'workspace_search',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Full-text search across Your Practice, Counterparties, and permitted Matters (including indexed .docx and .pdf text).',
      inputSchema: z.object({
        query: z.string(),
        kind: z.enum(['practice', 'counterparty', 'matter']).optional(),
        matterId: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async ({ query, kind, matterId, limit }: { query: string; kind?: string; matterId?: string; limit?: number }) => {
        if (matterId && disallowed.has(matterId)) {
          throw new PrivacyViolationError(`Access denied: matter "${matterId}" cannot be searched from this provider.`);
        }
        return ctx.db.search(query, { kind, matterId, excludeMatterIds: disallowed, limit });
      },
    },
    {
      name: 'read_primitive',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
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
      enterpriseApproved: true,
      description:
        'Write or update a markdown (.md) note strictly inside the active matter (never originals/ or redlines/). ' +
        'Pass expectedVersion from workspace_read when updating an existing file (or null for a new file).',
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        expectedVersion: z.string().nullable().optional(),
      }),
      execute: async ({ path, content, expectedVersion }: { path: string; content: string; expectedVersion?: string | null }) => {
        const { normalized } = ctx.workspace.resolveSafe(path);
        const lower = normalized.toLowerCase();
        if (!isMatterPath(normalized) || isProtectedKnowledgePath(normalized)) {
          throw new Error(`matter_write only writes inside matters/. Use propose_update for ${normalized}.`);
        }
        if (extname(lower) !== '.md') {
          throw new Error(`matter_write only allows .md notes (refused: ${normalized}).`);
        }
        const parts = lower.split('/');
        if (parts.includes('originals') || parts.includes('redlines')) {
          throw new Error(`matter_write cannot modify originals/ or redlines/ (${normalized}).`);
        }
        if (ctx.activeMatterId && parts[1] !== ctx.activeMatterId.toLowerCase()) {
          throw new Error(`matter_write is scoped to the active matter "${ctx.activeMatterId}" (got ${normalized}).`);
        }
        assertPathReadableByDriver(ctx.workspace, normalized, disallowed);
        const exists = ctx.workspace.exists(normalized);
        if (exists && expectedVersion === undefined) {
          throw new Error(`expectedVersion is required when overwriting an existing file (${normalized}); read it first.`);
        }
        const version = ctx.workspace.writeText(normalized, content, {
          expectedVersion: expectedVersion === undefined ? null : expectedVersion,
        });
        return { path: normalized, version };
      },
    },
    {
      name: 'propose_update',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
      description:
        'Propose a markdown/text update to Your Practice (practice/) or Counterparties (counterparties/) for one-click lawyer approval. ' +
        'Always supply expectedVersion from workspace_read (or null if creating a new file).',
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        rationale: z.string(),
        expectedVersion: z.string().nullable(),
      }),
      execute: async ({
        path,
        content,
        rationale,
        expectedVersion,
      }: {
        path: string;
        content: string;
        rationale: string;
        expectedVersion: string | null;
      }) => {
        const { normalized } = ctx.workspace.resolveSafe(path);
        if (!isProtectedKnowledgePath(normalized)) {
          throw new Error(`propose_update is restricted to practice/ and counterparties/ (got ${normalized}).`);
        }
        if (!PROTECTED_TEXT_EXTS.has(extname(normalized).toLowerCase())) {
          throw new Error(`propose_update only accepts .md or .txt files (got ${normalized}).`);
        }
        const kind = normalized.toLowerCase().startsWith('counterparties/') ? 'counterparty_update' : 'practice_update';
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
      mutating: false,
      enterpriseApproved: true,
      description: 'Read a .docx file in the workspace as markdown (including tracked changes and comments).',
      inputSchema: z.object({
        path: z.string(),
        changes: z.enum(['all', 'accept', 'reject']).default('all'),
      }),
      execute: async ({ path, changes }: { path: string; changes: 'all' | 'accept' | 'reject' }) => {
        assertPathReadableByDriver(ctx.workspace, path, disallowed);
        const pkg = openDocx(ctx.workspace.readBytes(path));
        return docxToMarkdown(pkg, { changes, comments: true });
      },
    },
    {
      name: 'docx_extract_redlines',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Extract counterparty tracked changes and margin comments from a returned .docx.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        assertPathReadableByDriver(ctx.workspace, path, disallowed);
        const pkg = openDocx(ctx.workspace.readBytes(path));
        return extractRedlines(pkg, path);
      },
    },
    {
      name: 'docx_check',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Run deterministic mechanical QA (dangling cross-references, undefined terms, exhibits, party-name drift) on a .docx or .md.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        assertPathReadableByDriver(ctx.workspace, path, disallowed);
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
      mutating: false,
      enterpriseApproved: true,
      description: 'Compare negotiation rounds (our sent draft vs counterparty returned draft, with optional baseline).',
      inputSchema: z.object({
        ours: z.string(),
        theirs: z.string(),
        base: z.string().optional(),
      }),
      execute: async ({ ours, theirs, base }: { ours: string; theirs: string; base?: string }) => {
        assertPathReadableByDriver(ctx.workspace, ours, disallowed);
        assertPathReadableByDriver(ctx.workspace, theirs, disallowed);
        if (base) assertPathReadableByDriver(ctx.workspace, base, disallowed);
        return diffRounds({
          ours: openDocx(ctx.workspace.readBytes(ours)),
          theirs: openDocx(ctx.workspace.readBytes(theirs)),
          base: base ? openDocx(ctx.workspace.readBytes(base)) : null,
          names: { ours, theirs, base: base ?? null },
        });
      },
    },
    {
      name: 'docx_apply_redlines',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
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
        assertPathReadableByDriver(ctx.workspace, original, disallowed);
        const pkg = openDocx(ctx.workspace.readBytes(original));
        const result = applyRedlines(pkg, items, { track, defaultAuthor: author });
        if (result.applied.length === 0) {
          throw new Error(
            `No redline edits applied (${result.skipped.length} skipped). Verify exact verbatim text before retrying.`,
          );
        }
        const bytes = pkg.save();
        const target = output ?? redlineOutputName(original, new Date());
        const { normalized } = ctx.workspace.resolveSafe(target);
        if (!isMatterPath(normalized)) {
          throw new Error(`Redlined documents must be saved inside matters/: got ${normalized}`);
        }
        assertPathReadableByDriver(ctx.workspace, normalized, disallowed);
        const finalPath = pickUniquePath(ctx.workspace, normalized);
        ctx.workspace.writeBytesExclusive(finalPath, bytes);
        const kind: ArtifactKind = track ? 'docx-redline' : 'docx-clean';
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.applied.length,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalPath, kind, summary });
        return { output: finalPath, kind, summary, applied: result.applied.length, skipped: result.skipped };
      },
    },
    {
      name: 'docx_compare',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
      description: 'Compare two independently edited .docx files and generate a native tracked-changes comparison .docx.',
      inputSchema: z.object({
        original: z.string(),
        revised: z.string(),
        author: z.string().default('Counsel OS'),
        output: z.string().optional(),
      }),
      execute: async ({ original, revised, author, output }: { original: string; revised: string; author: string; output?: string }) => {
        assertPathReadableByDriver(ctx.workspace, original, disallowed);
        assertPathReadableByDriver(ctx.workspace, revised, disallowed);
        const pkg = openDocx(ctx.workspace.readBytes(original));
        const result = compareDocuments(pkg, openDocx(ctx.workspace.readBytes(revised)), { author });
        const bytes = pkg.save();
        const target = output ?? compareOutputName(original, new Date());
        const { normalized } = ctx.workspace.resolveSafe(target);
        if (!isMatterPath(normalized)) throw new Error(`Comparison output must be inside matters/: got ${normalized}`);
        assertPathReadableByDriver(ctx.workspace, normalized, disallowed);
        const finalPath = pickUniquePath(ctx.workspace, normalized);
        ctx.workspace.writeBytesExclusive(finalPath, bytes);
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.paragraphs.changed + result.paragraphs.inserted + result.paragraphs.deleted,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalPath, kind: 'docx-compare', summary });
        return { output: finalPath, summary };
      },
    },
    {
      name: 'docket_sweep',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Sweep permitted matters for upcoming, overdue, and malformed deadlines.',
      inputSchema: z.object({ windowDays: z.number().int().min(1).max(365).default(60) }),
      execute: async ({ windowDays }: { windowDays: number }) =>
        sweepDocket(ctx.workspace, { windowDays, excludeMatterIds: disallowed }),
    },
    {
      name: 'ecfr_lookup',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: true,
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
        return {
          receiptId: receipt.id,
          title: receipt.title,
          url: receipt.url,
          versionDate: receipt.versionDate,
          text: receipt.bodyText,
          notes: receipt.notes,
        };
      },
    },
    {
      name: 'uscode_lookup',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: true,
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
        return {
          receiptId: receipt.id,
          title: receipt.title,
          url: receipt.url,
          versionDate: receipt.versionDate,
          text: receipt.bodyText,
          notes: receipt.notes,
        };
      },
    },
    {
      name: 'courtlistener_search',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: true,
      description: 'Search U.S. federal and state court opinions via Free Law Project / CourtListener.',
      inputSchema: CourtListenerQuery,
      execute: async (input: z.infer<typeof CourtListenerQuery>, execCtx) => {
        const res = await searchCourtListener(input, execCtx.signal);
        for (const hit of res.hits.slice(0, 3)) {
          ctx.onCitation?.({ sourceId: `courtlistener:${hit.url}`, title: hit.caseName, url: hit.url });
        }
        return res;
      },
    },
    {
      name: 'edgar_search',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: true,
      description: 'Search public SEC EDGAR filings and Exhibit 10 material contracts for market precedent.',
      inputSchema: EdgarQuery,
      execute: async (input: z.infer<typeof EdgarQuery>, execCtx) => {
        const res = await searchEdgar(input, execCtx.signal);
        for (const hit of res.hits.slice(0, 3)) {
          ctx.onCitation?.({ sourceId: `edgar:${hit.accessionNumber}`, title: `${hit.entityName} (${hit.form})`, url: hit.url });
        }
        return res;
      },
    },
    {
      name: 'web_search',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: false,
      description: 'Search the public web for current regulatory guidance or legal developments (requires configured search key or provider-native search).',
      inputSchema: WebSearchQuery,
      execute: async (input: z.infer<typeof WebSearchQuery>, execCtx) => runWebSearch(input, execCtx.signal),
    },
    ...(ctx.extraTools ?? []),
  ];

  // Wrap every permitted tool with execution-time policy + supervised-mode enforcement.
  return all
    .filter(t => isToolPermittedByPolicy(t, ctx.policy))
    .map(tool => {
      const wrapped: ToolDef = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        execute: async (input, execCtx) => {
          if (execCtx.signal.aborted) {
            throw new Error('run cancelled');
          }
          // Re-check policy at execution time against live matter state (H7 / M4).
          const livePolicy = ctx.db.policyForMatter(ctx.activeMatterId, ctx.policy.locality, ctx.workspace);
          if (!isToolPermittedByPolicy(tool, livePolicy)) {
            throw new PrivacyViolationError(
              `Tool "${tool.name}" is blocked under current matter policy (${livePolicy.locality} / ${livePolicy.interactionMode}).`,
            );
          }
          // In `supervised` mode, any mutating tool (other than `propose_update`) or cloud tool
          // creates an explicit pending `tool_call` approval instead of executing silently (H6).
          if (
            livePolicy.interactionMode === 'supervised' &&
            tool.name !== 'propose_update' &&
            (tool.mutating || tool.locality === 'cloud')
          ) {
            const approval = ctx.db.createApproval({
              threadId: ctx.threadId,
              runId: ctx.runId,
              kind: 'tool_call',
              rationale: `Supervised approval required before running ${tool.name}: ${JSON.stringify(input).slice(0, 400)}`,
            });
            ctx.onApprovalRequested?.(approval);
            return {
              status: 'approval_required',
              approvalId: approval.id,
              message: `Supervised mode paused "${tool.name}" pending lawyer approval (${approval.id}).`,
            };
          }
          return tool.execute(input, execCtx);
        },
      };
      return wrapped;
    });
}
