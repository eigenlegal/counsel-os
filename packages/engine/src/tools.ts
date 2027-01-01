import { randomUUID } from 'node:crypto';
import { statSync, unlinkSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { z } from 'zod';
import {
  PrivacyViolationError,
  type ApprovalRequest,
  type ArtifactKind,
  type ArtifactSummary,
  type InlineCardKind,
  type MatterLocality,
  type MatterPolicy,
} from '@counsel-os/contracts';
import {
  AuthorityLookup,
  ConnectorRegistry,
  CourtListenerQuery,
  EdgarQuery,
  StatuteLookup,
  WebSearchQuery,
  downloadWebPage,
  extractWebHtml,
  fetchEcfrAuthority,
  fetchUscStatute,
  publisherHash,
  publisherKey,
  runWebSearch,
  searchCourtListener,
  searchEdgar,
} from '@counsel-os/connectors';
import {
  analyzeDealSet,
  analyzeRedlineRestraint,
  applyRedlines,
  buildExecutionPackage,
  checkDocx,
  checkText,
  ClientDecisionBrief,
  compareDocuments,
  compareOutputName,
  detectFormat,
  diffRounds,
  docxToMarkdown,
  extractDocument,
  extractPdfForModel,
  extractRedlines,
  openDocx,
  redlineOutputName,
  scanDocxBrackets,
  scanTextBrackets,
} from '@counsel-os/documents';
import { getPrimitive, listPrimitiveNames } from '@counsel-os/methodology';
import { isProviderAllowedByLocality, type ProviderDriver, type ToolDef } from '@counsel-os/providers';
import {
  ContractDocumentType,
  ContractStatus,
  ObligationCategory,
  ObligationOwner,
  ObligationStatus,
  StateDb,
  WorkspaceStore,
  foldSegment,
  isEvalPath,
  isKernelPath,
  isMatterPath,
  isProtectedKnowledgePath,
  ledgerPathForMatter,
  parseDocumentPrivacyPolicy,
  parseFrontmatter,
  queryPortfolio,
  recordExecutedContract,
  recordProvenanceReceipt,
  stricterLocality,
  stricterMode,
  sweepDocket,
  verifyMatterProvenance,
  withoutPolicyKeys,
} from '@counsel-os/storage';
import { evaluateClientIntake } from './intake';
import {
  LOCALITY_RANK,
  createCounterpartyLocalityResolver,
  isStricterLocality,
  localityLabel,
  parseDocLocalityFromFrontmatter,
  resolveCounterpartyLocality,
  resolveCounterpartyPolicy,
  resolveMatterPolicyLive,
  resolvePracticePathLocality,
  resolvePracticePathPolicy,
} from './locality';
import {
  addCustomEvalCase,
  analyzeMatterRounds,
  analyzeSentDocDelta,
  assertCanonicalMatterId,
  recordGeneratedRedlineSnapshot,
  sentDocApprovalSourceContext,
} from './rounds';

export interface PolicyScopedTool extends ToolDef {
  /** Whether this tool sends data off the user's machine. */
  locality: 'local' | 'cloud';
  /** Required explicit flag: true if the tool mutates files or triggers external side effects. */
  mutating: boolean;
  /** Required explicit flag: true if this cloud tool is approved for `enterprise_only` matters. */
  enterpriseApproved: boolean;
  /** True for third-party external MCP tools (mutating external tools require approval even in working mode, M3). */
  external?: boolean;
  /** Optional connector id checked dynamically against ConnectorRegistry (H7). */
  connectorId?: string;
}

export interface ToolAssemblyContext {
  workspace: WorkspaceStore;
  db: StateDb;
  driver: ProviderDriver;
  policy: MatterPolicy;
  /** Un-tightened matter/workspace policy used for cross-matter isolation (Gate 4 C2). */
  basePolicy?: MatterPolicy;
  workspaceLocality?: MatterLocality;
  connectors?: ConnectorRegistry;
  activeMatterId: string | null;
  threadId: string;
  runId: string;
  /**
   * True when `threadId` does not persist turn/tool events in `db` (e.g. external MCP sessions).
   * Omits `threadId` from generated redline snapshots and tags Review Slips with a `local_only`
   * provenance floor so usage benchmarks fail closed instead of reading an empty thread.
   */
  untrackedThread?: boolean;
  extraTools?: PolicyScopedTool[];
  onApprovalRequested?: (approval: ApprovalRequest) => void;
  onArtifactProduced?: (artifact: { id: string; path: string; kind: ArtifactKind; summary: ArtifactSummary }) => void;
  onCitation?: (citation: { sourceId: string; title: string; url?: string; sourceKind?: string }) => void;
  onCard?: (card: {
    cardKind: InlineCardKind;
    title: string;
    summary: string;
    data: Record<string, unknown>;
  }) => void;
  onLedgerUpdated?: (info: { matterId: string }) => void;
  /** Emits a visible non-fatal warning RunEvent to the active thread (e.g. redline saved into standard matter during a locked turn). */
  onWarning?: (message: string) => void;
  /** Invoked synchronously when a tool reads a `practice/` file stricter than the current turn locality (G1/G2). */
  onLocalityTightened?: (locality: MatterLocality) => void;
}

const PROTECTED_TEXT_EXTS = new Set(['.md', '.txt']);

/**
 * Computes every folded matter ID that a run is NOT allowed to read, freshly
 * scanning BOTH SQLite AND every entry under `matters/` on disk (C1, C2, H1, H3).
 *
 * A matter is blocked whenever:
 * 1. The active model/driver is not permitted by the matter's locality, OR
 * 2. The run's `threadPolicy` has a weaker locality than the matter (e.g., a
 *    `standard` / General Chat thread cannot read `local_only` or `enterprise_only`
 *    matters, preventing local models from leaking `local_only` text into cloud
 *    tools like `web_search`, `public_web_fetch`, or cloud MCP servers) (Gate 4 C2).
 */
export function computeDisallowedMatters(
  db: StateDb,
  workspace: WorkspaceStore,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
  threadPolicy?: MatterPolicy,
): Set<string> {
  const allMatterIds = new Set<string>();
  for (const m of db.listMatters()) allMatterIds.add(foldSegment(m.id));
  for (const entry of workspace.list('matters')) {
    const id = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
    if (id) allMatterIds.add(id);
  }

  const blocked = new Set<string>();
  for (const id of allMatterIds) {
    const effective = resolveMatterPolicyLive(db, workspace, id, workspaceDefault);
    if (!isProviderAllowedByLocality(driver, effective.locality)) {
      blocked.add(id);
      continue;
    }
    if (threadPolicy && LOCALITY_RANK[effective.locality] > LOCALITY_RANK[threadPolicy.locality]) {
      blocked.add(id);
    }
  }
  return blocked;
}

/**
 * Checks whether a specific `practice/` file may be read by `driver`.
 * Practice files are workspace-wide guidance usable across General Chat and
 * Standard Matters whenever the active driver satisfies the file's locality;
 * reading a stricter Practice file dynamically tightens the turn's effective
 * locality (blocking subsequent cloud tools and locking thread history) (G1/G2).
 */
export function isPracticePathReadable(
  workspace: WorkspaceStore,
  relPath: string,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
): { allowed: boolean; locality: MatterLocality } {
  const locality = resolvePracticePathLocality(workspace, relPath, workspaceDefault);
  if (!isProviderAllowedByLocality(driver, locality)) {
    return { allowed: false, locality };
  }
  return { allowed: true, locality };
}

/**
 * Computes every `practice/` file path that a run/MCP client is NOT allowed to read or search,
 * freshly scanning `practice/` on disk.
 */
export function computeDisallowedPracticePaths(
  workspace: WorkspaceStore,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
): Set<string> {
  const blocked = new Set<string>();
  const seen = new Set<string>();
  if (workspace.exists('practice/practice.md')) seen.add('practice/practice.md');
  if (workspace.exists('practice')) {
    for (const file of workspace.walkFiles('practice')) {
      seen.add(file.path);
    }
  }
  for (const relPath of seen) {
    const check = isPracticePathReadable(workspace, relPath, driver, workspaceDefault);
    if (!check.allowed) {
      blocked.add(relPath);
    }
  }
  return blocked;
}

/**
 * Returns true if any `practice/` file readable by `driver` has a locality strictly
 * higher than `baseLocality`. Used to disable native provider web search (`enableWebSearch`)
 * up front when a local or enterprise driver could dynamically read a stricter library
 * playbook mid-turn (G2).
 */
export function hasStricterReadablePracticeFiles(
  workspace: WorkspaceStore,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
  baseLocality: MatterLocality = 'standard',
): boolean {
  const seen = new Set<string>();
  if (workspace.exists('practice/practice.md')) seen.add('practice/practice.md');
  if (workspace.exists('practice')) {
    for (const file of workspace.walkFiles('practice')) {
      seen.add(file.path);
    }
  }
  for (const relPath of seen) {
    const check = isPracticePathReadable(workspace, relPath, driver, workspaceDefault);
    if (check.allowed && LOCALITY_RANK[check.locality] > LOCALITY_RANK[baseLocality]) {
      return true;
    }
  }
  return false;
}

/** Live locality of every file under `counterparties/`. */
function counterpartyFileLocalities(
  workspace: WorkspaceStore,
  db: StateDb,
  workspaceDefault: MatterLocality,
): Array<{ path: string; locality: MatterLocality }> {
  if (!workspace.exists('counterparties')) return [];
  const localityOf = createCounterpartyLocalityResolver(workspace, db, workspaceDefault);
  return workspace.walkFiles('counterparties').map(file => ({ path: file.path, locality: localityOf(file.path) }));
}

/** Computes every counterparty dossier path that `driver` is NOT allowed to read or search (H2). */
export function computeDisallowedCounterpartyPaths(
  workspace: WorkspaceStore,
  db: StateDb,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
): Set<string> {
  return new Set(
    counterpartyFileLocalities(workspace, db, workspaceDefault)
      .filter(file => !isProviderAllowedByLocality(driver, file.locality))
      .map(file => file.path),
  );
}

/**
 * Returns true if `driver` can read a dossier stricter than `baseLocality`. Native provider web search
 * then stays off, because a tool call in the same turn can load that dossier (H2).
 */
export function hasStricterReadableCounterpartyFiles(
  workspace: WorkspaceStore,
  db: StateDb,
  driver: ProviderDriver,
  workspaceDefault: MatterLocality = 'standard',
  baseLocality: MatterLocality = 'standard',
): boolean {
  return counterpartyFileLocalities(workspace, db, workspaceDefault).some(
    file => isProviderAllowedByLocality(driver, file.locality) && isStricterLocality(file.locality, baseLocality),
  );
}

interface KnowledgeAccessCheck {
  db: StateDb;
  driver: ProviderDriver;
  workspaceDefault: MatterLocality;
  onAccess?: (locality: MatterLocality) => void;
  onWarning?: (message: string) => void;
}

function assertPathReadableByDriver(
  workspace: WorkspaceStore,
  relPath: string,
  disallowedMatters: ReadonlySet<string>,
  knowledgeCheck?: KnowledgeAccessCheck,
): void {
  const { normalized, abs } = workspace.resolveSafe(relPath);
  if (isEvalPath(normalized)) {
    throw new PrivacyViolationError(
      'Access denied: evals/ benchmark artifacts are isolated from chat workspace tools.',
    );
  }
  if (isKernelPath(normalized)) {
    throw new PrivacyViolationError(
      'Access denied: kernel/ metadata and ledgers are isolated from generic workspace tools.',
    );
  }
  const { kind, matterId } = workspace.classifyPath(normalized);
  if (kind === 'matter' && matterId && disallowedMatters.has(foldSegment(matterId))) {
    throw new PrivacyViolationError(
      `Access denied: matter "${matterId}" has stricter data locality than the active model.`,
    );
  }
  if ((kind === 'practice' || kind === 'counterparty') && knowledgeCheck) {
    const folded = normalized.normalize('NFKC').toLowerCase();
    const isDir =
      folded === 'practice' ||
      folded === 'practice/library' ||
      folded === 'practice/authorities' ||
      folded === 'counterparties' ||
      (workspace.exists(normalized) && statSync(abs).isDirectory());
    if (!isDir) {
      const resolved =
        kind === 'practice'
          ? resolvePracticePathPolicy(workspace, normalized, knowledgeCheck.workspaceDefault)
          : resolveCounterpartyPolicy(workspace, knowledgeCheck.db, normalized, knowledgeCheck.workspaceDefault);
      for (const w of resolved.warnings) knowledgeCheck.onWarning?.(w);
      if (!isProviderAllowedByLocality(knowledgeCheck.driver, resolved.locality)) {
        const suffix = resolved.warnings.length > 0 ? ` ${resolved.warnings.join(' ')}` : '';
        throw new PrivacyViolationError(
          `Access denied: "${normalized}" has stricter data locality (${resolved.locality}) than the active model/session.${suffix}`,
        );
      }
      knowledgeCheck.onAccess?.(resolved.locality);
    }
  }
}

function assertTargetMatterWritable(
  ctx: ToolAssemblyContext,
  targetPath: string,
  sourcePaths: string[],
  disallowed: ReadonlySet<string>,
  turnPolicy?: MatterPolicy,
  opts?: { allowStricterTurnWithWarning?: boolean },
): { normalized: string; targetMatterId: string; targetPolicy: MatterPolicy; localityWarning?: string } {
  const { normalized } = ctx.workspace.resolveSafe(targetPath);
  if (isKernelPath(normalized)) {
    throw new PrivacyViolationError(
      'Access denied: kernel/ metadata and ledgers cannot be modified by workspace write tools.',
    );
  }
  if (!isMatterPath(normalized)) {
    throw new Error(`Output must be saved inside matters/: got ${normalized}`);
  }
  const { matterId } = ctx.workspace.classifyPath(normalized);
  if (!matterId) throw new Error(`Cannot determine target matter for ${normalized}`);
  const foldedTarget = foldSegment(matterId);
  if (disallowed.has(foldedTarget)) {
    throw new PrivacyViolationError(`Access denied: matter "${foldedTarget}" is blocked for the active model.`);
  }
  if (ctx.activeMatterId && foldedTarget !== foldSegment(ctx.activeMatterId)) {
    throw new Error(`Write is scoped to active matter "${ctx.activeMatterId}" (got "${foldedTarget}").`);
  }
  const targetPolicy = resolveMatterPolicyLive(ctx.db, ctx.workspace, foldedTarget, ctx.workspaceLocality ?? 'standard');
  if (targetPolicy.interactionMode === 'advisory') {
    throw new PrivacyViolationError(`Matter "${foldedTarget}" is in read-only advisory mode.`);
  }

  // Never allow writing derived output from a stricter-locality source into a weaker-locality matter (H2).
  for (const src of sourcePaths) {
    const srcInfo = ctx.workspace.classifyPath(src);
    if (srcInfo.kind === 'matter' && srcInfo.matterId) {
      const srcPolicy = resolveMatterPolicyLive(
        ctx.db,
        ctx.workspace,
        srcInfo.matterId,
        ctx.workspaceLocality ?? 'standard',
      );
      if (LOCALITY_RANK[targetPolicy.locality] < LOCALITY_RANK[srcPolicy.locality]) {
        throw new PrivacyViolationError(
          `Cannot write output from "${srcInfo.matterId}" (${srcPolicy.locality}) into "${foldedTarget}" (${targetPolicy.locality}).`,
        );
      }
    } else if (srcInfo.kind === 'practice' || srcInfo.kind === 'counterparty') {
      const srcLoc =
        srcInfo.kind === 'practice'
          ? resolvePracticePathLocality(ctx.workspace, src, ctx.workspaceLocality ?? 'standard')
          : resolveCounterpartyLocality(ctx.workspace, ctx.db, src, ctx.workspaceLocality ?? 'standard');
      if (LOCALITY_RANK[targetPolicy.locality] < LOCALITY_RANK[srcLoc]) {
        throw new PrivacyViolationError(
          `Cannot write output from "${src}" (${srcLoc}) into "${foldedTarget}" (${targetPolicy.locality}).`,
        );
      }
    }
  }

  // Never silently write freeform model output from a stricter-locality turn into a weaker-locality matter (H2).
  let localityWarning: string | undefined;
  const effectiveTurn = turnPolicy ?? ctx.policy;
  if (LOCALITY_RANK[targetPolicy.locality] < LOCALITY_RANK[effectiveTurn.locality]) {
    if (!opts?.allowStricterTurnWithWarning) {
      throw new PrivacyViolationError(
        `Cannot write to "${normalized}" in ${targetPolicy.locality} matter "${foldedTarget}" during a ${effectiveTurn.locality} turn: this turn loaded stricter-locality content that could later be read by cloud models in a ${targetPolicy.locality} matter. Mark matter "${foldedTarget}" as ${effectiveTurn.locality} or start a new standard thread.`,
      );
    }
    localityWarning = `Saved Word output to ${targetPolicy.locality} matter "${foldedTarget}" during a ${effectiveTurn.locality} turn. Review wording before sending or opening this matter with cloud models.`;
  }

  return { normalized, targetMatterId: foldedTarget, targetPolicy, ...(localityWarning ? { localityWarning } : {}) };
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

/** Preserves authoritative policy frontmatter keys on `matter.md` so model edits cannot strip `stays_local` (M9). */
function preserveMatterPolicyFrontmatter(
  existingText: string,
  nextText: string,
  authoritative: MatterPolicy,
): string {
  const { frontmatter: nextFm, body } = parseFrontmatter(nextText);
  const existingPolicy = parseDocumentPrivacyPolicy(existingText);
  const merged = withoutPolicyKeys(nextFm, 'stays_local', 'locality', 'interaction_mode');
  const locality = stricterLocality(authoritative.locality, existingPolicy.locality ?? 'standard');
  const interactionMode = stricterMode(authoritative.interactionMode, existingPolicy.interactionMode ?? 'working');
  merged['locality'] = locality;
  merged['interaction_mode'] = interactionMode;
  if (locality === 'local_only') merged['stays_local'] = true;
  const yaml = Bun.YAML.stringify(merged).trimEnd();
  return `---\n${yaml}\n---\n${body.startsWith('\n') ? body : `\n${body}`}`;
}

function isToolPermittedByPolicy(
  tool: PolicyScopedTool,
  policy: MatterPolicy,
  connectors?: ConnectorRegistry,
): boolean {
  if (tool.connectorId && connectors && !connectors.isEnabled(tool.connectorId)) return false;
  if (policy.locality === 'local_only' && tool.locality !== 'local') return false;
  if (policy.locality === 'enterprise_only' && tool.locality !== 'local' && !tool.enterpriseApproved) return false;
  if (policy.interactionMode === 'advisory' && tool.mutating) return false;
  return true;
}

/**
 * Builds the policy-filtered, matter-scoped toolset for a run or MCP session.
 * Every execution dynamically recomputes blocked matters from fresh disk + DB state
 * and re-checks target-matter policy & connector toggles (C1, C2, H1, H2, H7).
 */
export function buildEngineTools(ctx: ToolAssemblyContext): ToolDef[] {
  const wsDefault = ctx.workspaceLocality ?? 'standard';
  let turnLocality: MatterLocality = ctx.policy.locality;
  const tightenTurnLocality = (loc: MatterLocality): void => {
    const next = stricterLocality(turnLocality, loc);
    if (next !== turnLocality) {
      turnLocality = next;
      ctx.onLocalityTightened?.(next);
    }
  };
  // Base policy governs cross-matter isolation (Gate 4 C2): tightening for a Practice read
  // must block cloud tools and lock thread history WITHOUT widening access to local_only matters.
  const basePolicy = (): MatterPolicy =>
    ctx.activeMatterId
      ? resolveMatterPolicyLive(ctx.db, ctx.workspace, ctx.activeMatterId, wsDefault)
      : (ctx.basePolicy ?? ctx.policy);
  const effectiveTurnPolicy = (): MatterPolicy => {
    const base = basePolicy();
    const loc = stricterLocality(base.locality, turnLocality);
    return loc === base.locality ? base : { ...base, locality: loc };
  };
  const freshDisallowed = () => computeDisallowedMatters(ctx.db, ctx.workspace, ctx.driver, wsDefault, basePolicy());
  const freshKnowledgeCheck = (): KnowledgeAccessCheck => ({
    db: ctx.db,
    driver: ctx.driver,
    workspaceDefault: wsDefault,
    onAccess: tightenTurnLocality,
    onWarning: ctx.onWarning,
  });
  const assertReadable = (path: string, disallowed?: ReadonlySet<string>) =>
    assertPathReadableByDriver(ctx.workspace, path, disallowed ?? freshDisallowed(), freshKnowledgeCheck());

  const all: PolicyScopedTool[] = [
    {
      name: 'document_read',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Read and extract text from any supported document (.pdf, .docx, .md, .txt) in the local workspace.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        assertReadable(path);
        const ext = extname(path).slice(1).toLowerCase();
        if (WorkspaceStore.isTextFile(path)) {
          return { path, text: ctx.workspace.readText(path), version: ctx.workspace.version(path) };
        }
        const bytes = ctx.workspace.readBytes(path);
        if (ext === 'pdf') {
          const pdf = await extractPdfForModel(bytes);
          if (pdf.suspiciousContentWarning) ctx.onWarning?.(`${path}: ${pdf.suspiciousContentWarning}`);
          return {
            path,
            text: pdf.text ?? '',
            textStatus: pdf.textStatus,
            notes: pdf.notes,
            ...(pdf.suspiciousContentWarning
              ? { suspiciousContent: { warning: pdf.suspiciousContentWarning, removed: pdf.removed } }
              : {}),
          };
        }
        const extracted = await extractDocument(bytes, ext);
        return {
          path,
          text: extracted.body ?? '',
          textStatus: extracted.textStatus,
          notes: extracted.extraction.notes,
        };
      },
    },
    {
      name: 'workspace_read',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Read a text/markdown file from the local workspace by workspace-relative path (e.g. practice/practice.md).',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        assertReadable(path);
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
        const policy = basePolicy();
        const disallowed = computeDisallowedMatters(ctx.db, ctx.workspace, ctx.driver, wsDefault, policy);
        assertPathReadableByDriver(ctx.workspace, dir, disallowed, {
          db: ctx.db,
          driver: ctx.driver,
          workspaceDefault: wsDefault,
        });
        const dossierLocality = createCounterpartyLocalityResolver(ctx.workspace, ctx.db, wsDefault);
        return ctx.workspace.list(dir).filter(entry => {
          if (isEvalPath(entry.path) || isKernelPath(entry.path)) return false;
          const { kind, matterId } = ctx.workspace.classifyPath(entry.path);
          if (kind === 'matter' && matterId && disallowed.has(foldSegment(matterId))) return false;
          if (kind === 'practice' && entry.kind === 'file') {
            return isPracticePathReadable(ctx.workspace, entry.path, ctx.driver, wsDefault).allowed;
          }
          if (kind === 'counterparty' && foldSegment(entry.path) !== 'counterparties') {
            // A dossier name also identifies a client, so names of blocked dossiers stay out of the list (H2).
            return isProviderAllowedByLocality(ctx.driver, dossierLocality(entry.path));
          }
          return true;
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
        const policy = basePolicy();
        const disallowed = computeDisallowedMatters(ctx.db, ctx.workspace, ctx.driver, wsDefault, policy);
        const disallowedPaths = new Set([
          ...computeDisallowedPracticePaths(ctx.workspace, ctx.driver, wsDefault),
          ...computeDisallowedCounterpartyPaths(ctx.workspace, ctx.db, ctx.driver, wsDefault),
        ]);
        if (matterId && disallowed.has(foldSegment(matterId))) {
          throw new PrivacyViolationError(`Access denied: matter "${matterId}" cannot be searched from this provider.`);
        }
        // Ensure index is populated on first search if files exist on disk (H10).
        if (!ctx.db.hasIndexedDocs()) {
          await ctx.db.indexWorkspace(ctx.workspace);
        }
        const hits = ctx.db.search(query, {
          kind,
          matterId,
          excludeMatterIds: disallowed,
          excludePaths: disallowedPaths,
          limit,
        });
        // Tighten turn locality synchronously before returning snippets from stricter knowledge files (G1/G2, H2).
        // A dossier can be indexed but removed from disk, so check each hit again before it goes to the model.
        const dossierLocality = createCounterpartyLocalityResolver(ctx.workspace, ctx.db, wsDefault);
        return hits.filter(hit => {
          if (hit.kind !== 'practice' && hit.kind !== 'counterparty') return true;
          const hitLoc =
            hit.kind === 'practice'
              ? resolvePracticePathLocality(ctx.workspace, hit.path, wsDefault)
              : dossierLocality(hit.path);
          if (!isProviderAllowedByLocality(ctx.driver, hitLoc)) return false;
          tightenTurnLocality(hitLoc);
          return true;
        });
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
        'Write or update a markdown (.md) note strictly inside a matter (never originals/ or redlines/). ' +
        'Pass expectedVersion from workspace_read when updating an existing file (or null for a new file).',
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        expectedVersion: z.string().nullable().optional(),
      }),
      execute: async ({ path, content, expectedVersion }: { path: string; content: string; expectedVersion?: string | null }) => {
        const disallowed = freshDisallowed();
        const { normalized, targetMatterId } = assertTargetMatterWritable(
          ctx,
          path,
          [],
          disallowed,
          effectiveTurnPolicy(),
        );
        const lower = normalized.toLowerCase();
        if (isProtectedKnowledgePath(normalized)) {
          throw new Error(`matter_write only writes inside matters/. Use propose_update for ${normalized}.`);
        }
        if (extname(lower) !== '.md') {
          throw new Error(`matter_write only allows .md notes (refused: ${normalized}).`);
        }
        const parts = lower.split('/');
        if (parts.includes('originals') || parts.includes('redlines')) {
          throw new Error(`matter_write cannot modify originals/ or redlines/ (${normalized}).`);
        }
        const exists = ctx.workspace.exists(normalized);
        if (exists && expectedVersion === undefined) {
          throw new Error(`expectedVersion is required when overwriting an existing file (${normalized}); read it first.`);
        }
        // Preserve authoritative policy frontmatter keys if editing matter.md (M9).
        let finalContent = content;
        if (parts.length === 3 && parts[2] === 'matter.md') {
          const targetPolicy = resolveMatterPolicyLive(ctx.db, ctx.workspace, targetMatterId, wsDefault);
          const prevText = exists ? ctx.workspace.readText(normalized) : '';
          finalContent = preserveMatterPolicyFrontmatter(prevText, content, targetPolicy);
        }
        const version = ctx.workspace.writeText(normalized, finalContent, {
          expectedVersion: expectedVersion === undefined ? null : expectedVersion,
        });
        await ctx.db.indexFile(ctx.workspace, normalized);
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
        'Always supply expectedVersion from workspace_read (or null if creating a new file). ' +
        'A counterparty file that uses Local Only content must have `stays_local: true` in its frontmatter.',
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
        const liveTurnLoc = effectiveTurnPolicy().locality;
        const proposedPolicy = parseDocumentPrivacyPolicy(content);
        for (const w of proposedPolicy.warnings) ctx.onWarning?.(`${normalized}: ${w}`);
        const proposedDocLoc = proposedPolicy.locality ?? 'standard';
        if (kind === 'counterparty_update') {
          // A dossier outlives the matter and other models read it. Its own frontmatter must carry the
          // strictest source locality: a link to a Local Only matter disappears when that matter does (H2).
          const existingLoc = ctx.workspace.exists(normalized)
            ? resolveCounterpartyLocality(ctx.workspace, ctx.db, normalized, wsDefault)
            : 'standard';
          const sourceLoc = stricterLocality(liveTurnLoc, existingLoc);
          if (isStricterLocality(sourceLoc, stricterLocality(wsDefault, proposedDocLoc))) {
            throw new PrivacyViolationError(
              `Cannot copy ${localityLabel(sourceLoc)} content into "${normalized}", because that file is not marked ${localityLabel(sourceLoc)}. ` +
                `Add \`${sourceLoc === 'local_only' ? 'stays_local: true' : `locality: ${sourceLoc}`}\` to the frontmatter of the proposed content, or remove the matter-specific facts and use a Standard thread.`,
            );
          }
        }
        const isRootPractice = normalized.normalize('NFKC').toLowerCase() === 'practice/practice.md';
        const existingTargetLoc: MatterLocality =
          kind === 'practice_update'
            ? resolvePracticePathLocality(ctx.workspace, normalized, wsDefault)
            : wsDefault;
        const postApprovalLoc: MatterLocality =
          kind === 'practice_update'
            ? isRootPractice
              ? stricterLocality(wsDefault, proposedDocLoc)
              : stricterLocality(
                  resolvePracticePathLocality(ctx.workspace, 'practice/practice.md', wsDefault),
                  proposedDocLoc,
                )
            : wsDefault;
        const stricterSourceLoc = stricterLocality(liveTurnLoc, existingTargetLoc);
        const finalRationale =
          LOCALITY_RANK[stricterSourceLoc] > LOCALITY_RANK[postApprovalLoc]
            ? `[Privacy Notice: Drafted during a ${liveTurnLoc} turn targeting ${postApprovalLoc} file "${normalized}". Verify no confidential ${stricterSourceLoc === 'local_only' ? 'Local Only' : 'Enterprise'} details are exposed before approving.] ${rationale}`
            : rationale;
        const approval = ctx.db.createApproval({
          threadId: ctx.threadId,
          runId: ctx.runId,
          kind,
          targetPath: normalized,
          rationale: finalRationale,
          proposedContent: content,
          expectedVersion,
          ...(ctx.untrackedThread
            ? {
                sourceContext: {
                  matterIds: ctx.activeMatterId ? [ctx.activeMatterId] : [],
                  paths: [],
                  floor: 'local_only' as const,
                },
              }
            : {}),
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
        assertReadable(path);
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
        assertReadable(path);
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
        assertReadable(path);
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
        const disallowed = freshDisallowed();
        assertReadable(ours, disallowed);
        assertReadable(theirs, disallowed);
        if (base) assertReadable(base, disallowed);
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
        const disallowed = freshDisallowed();
        assertReadable(original, disallowed);
        const target = output ?? redlineOutputName(original, new Date());
        const liveTurnPolicy = effectiveTurnPolicy();
        const { normalized, targetMatterId, targetPolicy, localityWarning } = assertTargetMatterWritable(
          ctx,
          target,
          [original],
          disallowed,
          liveTurnPolicy,
          { allowStricterTurnWithWarning: true },
        );

        // Base-lock check: warn cleanly if a newer counterparty return exists in this matter!
        const roundsBefore = analyzeMatterRounds(ctx.workspace, targetMatterId);
        const normalizedOrig = ctx.workspace.resolveSafe(original).normalized;
        let baseWarning: string | undefined;
        if (
          roundsBefore.recommendedBasePath &&
          roundsBefore.recommendedBasePath !== normalizedOrig &&
          roundsBefore.docs.some(d => d.path === roundsBefore.recommendedBasePath && d.role === 'counterparty_return')
        ) {
          baseWarning = `Note: "${roundsBefore.recommendedBasePath}" is a newer counterparty return in this matter than "${normalizedOrig}". Verify you intended to redline "${normalizedOrig}".`;
        }

        const origBytes = ctx.workspace.readBytes(original);
        const pkg = openDocx(origBytes);
        const result = applyRedlines(pkg, items, { track, defaultAuthor: author });
        if (result.applied.length === 0) {
          throw new Error(
            `No redline edits applied (${result.skipped.length} skipped). Verify exact verbatim text before retrying.`,
          );
        }
        const bytes = pkg.save();
        const finalPath = pickUniquePath(ctx.workspace, normalized);
        ctx.workspace.writeBytesExclusive(finalPath, bytes);
        if (track) {
          // Record immutable pre-edit snapshot in .counsel/snapshots/ (non-fatal if snapshot write fails — L4)
          try {
            recordGeneratedRedlineSnapshot(ctx.workspace, finalPath, bytes, {
              matterId: targetMatterId,
              basePath: normalizedOrig,
              ...(ctx.untrackedThread ? {} : { threadId: ctx.threadId }),
            });
          } catch {
            /* redline file is already saved; never report failure due to snapshot write */
          }
        }
        let provenanceWarning: string | undefined;
        const kind: ArtifactKind = track ? 'docx-redline' : 'docx-clean';
        try {
          recordProvenanceReceipt(ctx.workspace, {
            matterId: targetMatterId,
            artifactPath: finalPath,
            artifactKind: kind,
            artifactBytes: bytes,
            sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
            tool: 'docx_apply_redlines',
            providerId: ctx.driver.id,
            modelLocality: ctx.driver.capabilities.locality,
            author,
            matterLocality: targetPolicy.locality,
            gates: {
              appliedEdits: result.applied.length,
              skippedEdits: result.skipped.length,
              ...(localityWarning ? { turnLocality: liveTurnPolicy.locality } : {}),
            },
          });
        } catch (err) {
          provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
        }
        await ctx.db.indexFile(ctx.workspace, finalPath);
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.applied.length,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalPath, kind, summary });
        if (localityWarning) ctx.onWarning?.(localityWarning);
        return {
          output: finalPath,
          kind,
          summary,
          applied: result.applied.length,
          // M3: preserve skipped item details so the model can tell the lawyer which edits did not match!
          skipped: result.skipped,
          skippedCount: result.skipped.length,
          ...(baseWarning ? { baseWarning } : {}),
          ...(localityWarning ? { localityWarning } : {}),
          ...(provenanceWarning ? { provenanceWarning } : {}),
        };
      },
    },
    {
      name: 'docx_scan_brackets',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Deterministically scan a Word .docx or Markdown draft for unresolved [bracketed] placeholders before sending.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        const disallowed = freshDisallowed();
        assertReadable(path, disallowed);
        const { normalized } = ctx.workspace.resolveSafe(path);
        const lower = normalized.toLowerCase();
        const report = lower.endsWith('.docx')
          ? scanDocxBrackets(openDocx(ctx.workspace.readBytes(normalized)), normalized)
          : scanTextBrackets(ctx.workspace.readText(normalized), normalized, lower.endsWith('.md'));
        ctx.onCard?.({
          cardKind: 'brackets',
          title: report.count === 0 ? 'No Open Brackets Found' : `${report.count} Open Bracket${report.count === 1 ? '' : 's'} Remaining`,
          summary:
            report.count === 0
              ? `${normalized.split('/').pop()} has zero unresolved [bracketed] placeholders.`
              : `Found ${report.count} unresolved placeholder${report.count === 1 ? '' : 's'} in ${normalized.split('/').pop()}.`,
          data: {
            path: report.path,
            count: report.count,
            items: report.items.slice(0, 15),
          },
        });
        return report;
      },
    },
    {
      name: 'matter_round_triage',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Analyze all .docx rounds in the active (or specified) matter: identify the locked redline base, detect in-place Word edits, count open brackets, and compute 3-way convergence (Accepted / Reverted / Modified / New).',
      inputSchema: z.object({ matterId: z.string().optional() }),
      execute: async ({ matterId }: { matterId?: string }) => {
        const rawTargetId = matterId ?? ctx.activeMatterId;
        if (!rawTargetId) throw new Error('matter_round_triage requires an active matter or explicit matterId.');
        // C1: Canonicalize to a single safe matter segment BEFORE checking the privacy block list!
        const canonicalId = assertCanonicalMatterId(ctx.workspace, rawTargetId);
        const disallowed = freshDisallowed();
        if (disallowed.has(foldSegment(canonicalId))) {
          throw new PrivacyViolationError(`Access denied: matter "${canonicalId}" cannot be inspected by this provider.`);
        }
        const report = analyzeMatterRounds(ctx.workspace, canonicalId);
        ctx.onCard?.({
          cardKind: 'round_convergence',
          title: report.convergence
            ? `Round Convergence · ${report.convergence.status.charAt(0).toUpperCase() + report.convergence.status.slice(1)}`
            : `Matter Round Timeline (${report.roundCount} Word ${report.roundCount === 1 ? 'file' : 'files'})`,
          summary:
            report.convergence?.headline ??
            (report.recommendedBasePath
              ? `Locked base for next redline: ${report.recommendedBasePath.split('/').pop()}`
              : 'No Word documents uploaded to this matter yet.'),
          data: {
            matterId: report.matterId,
            roundCount: report.roundCount,
            recommendedBasePath: report.recommendedBasePath,
            totalOpenBrackets: report.totalOpenBrackets,
            editedInWordPaths: report.editedInWordPaths,
            docs: report.docs.map(d => ({
              path: d.path,
              name: d.name,
              role: d.role,
              bracketCount: d.bracketCount,
              editedInWord: d.editedInWord,
            })),
            convergence: report.convergence,
          },
        });
        return report;
      },
    },
    {
      name: 'docx_restraint_check',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Check a redline .docx for over-redlining, heavy paragraph rewrites, or cosmetic/unnecessary edits so markups stay surgical and commercial.',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }: { path: string }) => {
        const disallowed = freshDisallowed();
        assertReadable(path, disallowed);
        const { normalized } = ctx.workspace.resolveSafe(path);
        const report = analyzeRedlineRestraint(openDocx(ctx.workspace.readBytes(normalized)), normalized);
        ctx.onCard?.({
          cardKind: 'restraint_check',
          title: `Markup Restraint · ${report.posture.charAt(0).toUpperCase() + report.posture.slice(1)}`,
          summary: report.summary,
          data: {
            path: report.path,
            posture: report.posture,
            touchedParagraphs: report.touchedParagraphs,
            totalParagraphs: report.totalParagraphs,
            editRatio: report.editRatio,
            heavyRewrites: report.heavyRewrites,
            cosmeticCandidates: report.cosmeticCandidates.slice(0, 8),
          },
        });
        return report;
      },
    },
    {
      name: 'learn_from_sent_doc',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
      description:
        'Compare a Counsel OS draft redline (automatic snapshot or explicit aiDraftPath) against the lawyer\'s edited/sent final .docx. Extracts the lawyer\'s real overrides, creates a Review Slip to update Your Practice, and optionally adds a privacy-scoped Golden Benchmark case.',
      inputSchema: z.object({
        lawyerFinalPath: z.string(),
        aiDraftPath: z.string().optional(),
        basePath: z.string().optional(),
        proposePracticeUpdate: z.boolean().default(true),
        saveToBenchmarks: z.boolean().default(false),
      }),
      execute: async ({
        lawyerFinalPath,
        aiDraftPath,
        basePath,
        proposePracticeUpdate,
        saveToBenchmarks,
      }: {
        lawyerFinalPath: string;
        aiDraftPath?: string;
        basePath?: string;
        proposePracticeUpdate: boolean;
        saveToBenchmarks: boolean;
      }) => {
        const disallowed = freshDisallowed();
        assertReadable(lawyerFinalPath, disallowed);
        if (aiDraftPath) assertReadable(aiDraftPath, disallowed);
        if (basePath) assertReadable(basePath, disallowed);

        const { normalized } = ctx.workspace.resolveSafe(lawyerFinalPath);
        const info = ctx.workspace.classifyPath(normalized);
        const matterId = info.matterId ?? ctx.activeMatterId;
        if (!matterId) throw new Error('learn_from_sent_doc requires a file inside matters/<id>/.');

        const report = analyzeSentDocDelta({
          workspace: ctx.workspace,
          db: ctx.db,
          matterId,
          lawyerFinalPath: normalized,
          aiDraftPath,
          basePath: basePath ?? null,
          workspaceLocality: ctx.workspaceLocality ?? 'standard',
        });

        let approvalId: string | null = null;
        // C2: Refuse proposing Practice updates from stricter-locality matters (prevents local_only -> cloud leak!)
        if (proposePracticeUpdate && report.overrideCount > 0 && report.canProposePracticeUpdate) {
          const existingPractice = ctx.workspace.exists('practice/practice.md')
            ? ctx.workspace.readText('practice/practice.md')
            : '# Your Practice\n';
          const expectedVersion = ctx.workspace.version('practice/practice.md');
          const proposedContent = `${existingPractice.trimEnd()}\n\n${report.practiceBulletSuggestion}\n`;
          const approval = ctx.db.createApproval({
            threadId: ctx.threadId,
            runId: ctx.runId,
            kind: 'practice_update',
            targetPath: 'practice/practice.md',
            rationale: `Learn ${report.overrideCount} manual override${report.overrideCount === 1 ? '' : 's'} into Your Practice.`,
            proposedContent,
            expectedVersion,
            sourceContext: sentDocApprovalSourceContext(report),
          });
          approvalId = approval.id;
          ctx.onApprovalRequested?.(approval);
        }

        let benchmarkSaved = false;
        if (saveToBenchmarks && report.goldenEvalCase) {
          await addCustomEvalCase({
            workspace: ctx.workspace,
            db: ctx.db,
            workspaceLocality: ctx.workspaceLocality ?? 'standard',
            evalCase: report.goldenEvalCase,
          });
          benchmarkSaved = true;
        }

        // M2: Do NOT overwrite the snapshot baseline before approval — keep baseline intact if slip is rejected!

        ctx.onCard?.({
          cardKind: 'learned_override',
          title:
            report.overrideCount === 0
              ? 'No Manual Overrides Detected'
              : `Captured ${report.overrideCount} Lawyer Override${report.overrideCount === 1 ? '' : 's'}`,
          summary:
            report.overrideCount === 0
              ? `${normalized.split('/').pop()} matches the AI draft with no manual edits.`
              : `Extracted ${report.overrideCount} edit${report.overrideCount === 1 ? '' : 's'} from ${normalized.split('/').pop()}` +
                (approvalId ? ' · Review Slip created for Your Practice' : '') +
                (report.practiceBlockedReason ? ' · Kept off standard Practice (stricter locality)' : '') +
                (benchmarkSaved ? ' · Added Golden Benchmark case' : '') +
                '.',
          data: {
            matterId: report.matterId,
            locality: report.locality,
            lawyerFinalPath: normalized,
            overrideCount: report.overrideCount,
            overrides: report.overrides.slice(0, 6),
            approvalId,
            benchmarkSaved,
            ...(report.practiceBlockedReason ? { practiceBlockedReason: report.practiceBlockedReason } : {}),
            goldenEvalCase: report.goldenEvalCase,
          },
        });

        return {
          overrideCount: report.overrideCount,
          overrides: report.overrides,
          approvalId,
          benchmarkSaved,
          locality: report.locality,
          benchmarkLocality: report.benchmarkLocality,
          sourceMatterIds: report.sourceMatterIds,
          ...(report.sourcePaths?.length ? { sourcePaths: report.sourcePaths } : {}),
          canProposePracticeUpdate: report.canProposePracticeUpdate,
          ...(report.practiceBlockedReason ? { practiceBlockedReason: report.practiceBlockedReason } : {}),
        };
      },
    },
    {
      name: 'prepare_outbound_kit',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Present ready-to-send client and counterparty messages (Slack to client, Email to client, and optional Forwardable Note for opposing counsel) with attachments in a clean tabbed Outbound Kit card with 1-click Copy and Reveal in Finder.',
      inputSchema: z.object({
        title: z.string().default('Outbound Communication Kit'),
        slackClient: z.string().min(1).optional(),
        emailClient: z
          .object({
            subject: z.string().min(1),
            body: z.string().min(1),
          })
          .optional(),
        forwardCounterparty: z
          .object({
            subject: z.string().min(1),
            body: z.string().min(1),
          })
          .optional(),
        attachments: z.array(z.string()).max(10).optional(),
        openQuestions: z.array(z.string()).max(10).optional(),
      }),
      execute: async (input: {
        title: string;
        slackClient?: string;
        emailClient?: { subject: string; body: string };
        forwardCounterparty?: { subject: string; body: string };
        attachments?: string[];
        openQuestions?: string[];
      }) => {
        if (!input.slackClient && !input.emailClient && !input.forwardCounterparty) {
          throw new Error('Provide at least one message (slackClient, emailClient, or forwardCounterparty).');
        }
        const disallowed = freshDisallowed();
        const ALLOWED_ATTACHMENT_EXTS = new Set(['.docx', '.pdf', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg']);
        const verifiedAttachments: Array<{ path: string; name: string }> = [];
        const seenAttachments = new Set<string>();
        for (const rawPath of input.attachments ?? []) {
          assertReadable(rawPath, disallowed);
          const { abs, normalized } = ctx.workspace.resolveSafe(rawPath);
          if (!ctx.workspace.exists(normalized)) {
            throw new Error(`Attachment does not exist: "${rawPath}". Remove it or verify the file path.`);
          }
          let isFile = false;
          try {
            isFile = statSync(abs).isFile();
          } catch {
            isFile = false;
          }
          if (!isFile) {
            throw new Error(`Attachment "${rawPath}" is a directory, not a file.`);
          }
          const info = ctx.workspace.classifyPath(normalized);
          if (info.kind !== 'matter' || !info.matterId) {
            throw new Error(
              `Attachment "${rawPath}" is outside any matter folder (internal files like Practice notes cannot be attached to outbound kits).`,
            );
          }
          if (ctx.activeMatterId && info.matterId.toLowerCase() !== ctx.activeMatterId.toLowerCase()) {
            throw new Error(
              `Attachment "${rawPath}" belongs to a different matter ("${info.matterId}") than the active matter ("${ctx.activeMatterId}").`,
            );
          }
          const ext = extname(normalized).toLowerCase();
          if (!ALLOWED_ATTACHMENT_EXTS.has(ext) || normalized.toLowerCase().endsWith('/matter.md')) {
            throw new Error(
              `Attachment "${rawPath}" is an internal note or unsupported type (${ext || 'none'}). Only deliverable files (.docx, .pdf, .xlsx, .pptx, images) can be attached.`,
            );
          }
          if (!seenAttachments.has(normalized)) {
            seenAttachments.add(normalized);
            verifiedAttachments.push({ path: normalized, name: normalized.split('/').pop() ?? normalized });
          }
        }
        const channels: string[] = [];
        if (input.slackClient) channels.push('Slack to Client');
        if (input.emailClient) channels.push('Email to Client');
        if (input.forwardCounterparty) channels.push('Forward to Counterparty');

        ctx.onCard?.({
          cardKind: 'outbound_kit',
          title: input.title,
          summary: `Ready to copy: ${channels.join(' · ')}${verifiedAttachments.length > 0 ? ` (${verifiedAttachments.length} attachment${verifiedAttachments.length === 1 ? '' : 's'})` : ''}.`,
          data: {
            slackClient: input.slackClient ?? null,
            emailClient: input.emailClient ?? null,
            forwardCounterparty: input.forwardCounterparty ?? null,
            attachments: verifiedAttachments,
            openQuestions: input.openQuestions ?? [],
          },
        });
        return { presented: true, channels, attachments: verifiedAttachments };
      },
    },
    {
      name: 'prepare_precall_brief',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Present a concise 60-second Pre-Call Brief card summarizing bottom line, what changed since the last round, open client decisions, and 3 concrete talking points.',
      inputSchema: z.object({
        title: z.string().default('60-Second Pre-Call Brief'),
        bottomLine: z.string().min(1),
        whatChanged: z.array(z.string()).max(10).default([]),
        openDecisions: z.array(z.string()).max(10).default([]),
        talkingPoints: z.array(z.string()).max(8).default([]),
      }),
      execute: async (input: {
        title: string;
        bottomLine: string;
        whatChanged: string[];
        openDecisions: string[];
        talkingPoints: string[];
      }) => {
        ctx.onCard?.({
          cardKind: 'precall_brief',
          title: input.title,
          summary: input.bottomLine,
          data: {
            bottomLine: input.bottomLine,
            whatChanged: input.whatChanged,
            openDecisions: input.openDecisions,
            talkingPoints: input.talkingPoints,
          },
        });
        return { presented: true, title: input.title };
      },
    },
    {
      name: 'docx_create_execution_package',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
      description:
        'Generate BOTH a native tracked-changes Redline .docx AND a verified Clean Execution .docx with clean external filenames, plus deterministic Pre-Send Gate checks (open brackets + definitions/cross-ref QA). Refuses to silently accept pre-existing third-party revisions.',
      inputSchema: z.object({
        original: z.string(),
        items: z.array(
          z.object({
            current: z.string(),
            proposed: z.string(),
            comment: z.string().nullable().optional(),
            match: z.record(z.string(), z.unknown()).nullable().optional(),
          }),
        ),
        externalBaseName: z.string().optional(),
        author: z.string().default('Counsel OS'),
      }),
      execute: async ({
        original,
        items,
        externalBaseName,
        author,
      }: {
        original: string;
        items: Array<{ current: string; proposed: string; comment?: string | null; match?: Record<string, unknown> | null }>;
        externalBaseName?: string;
        author: string;
      }) => {
        const disallowed = freshDisallowed();
        assertReadable(original, disallowed);
        const normalizedOrig = ctx.workspace.resolveSafe(original).normalized;
        if (!normalizedOrig.toLowerCase().endsWith('.docx')) {
          throw new Error('docx_create_execution_package requires a .docx file.');
        }
        const origInfo = ctx.workspace.classifyPath(normalizedOrig);
        if (origInfo.kind !== 'matter' || !origInfo.matterId) {
          throw new Error('docx_create_execution_package requires a document inside a matter.');
        }
        // H2: Refuse cross-matter execution package generation!
        if (ctx.activeMatterId && origInfo.matterId.toLowerCase() !== ctx.activeMatterId.toLowerCase()) {
          throw new Error(
            `Cross-matter write refused: "${normalizedOrig}" belongs to matter "${origInfo.matterId}", not the active matter "${ctx.activeMatterId}".`,
          );
        }
        const matterId = ctx.activeMatterId ?? origInfo.matterId;

        const roundsBefore = analyzeMatterRounds(ctx.workspace, matterId);
        let baseWarning: string | undefined;
        if (
          roundsBefore.recommendedBasePath &&
          roundsBefore.recommendedBasePath !== normalizedOrig &&
          roundsBefore.docs.some(d => d.path === roundsBefore.recommendedBasePath && d.role === 'counterparty_return')
        ) {
          baseWarning = `Note: "${roundsBefore.recommendedBasePath}" is a newer counterparty return than "${normalizedOrig}".`;
        }

        const origBytes = ctx.workspace.readBytes(normalizedOrig);
        const pkgResult = buildExecutionPackage(origBytes, items, {
          originalPath: normalizedOrig,
          author,
          externalBaseName,
        });

        // L2: Allocate one shared paired suffix (` (2)`, ` (3)`, ...) so redline and clean copy names always match cleanly!
        const matterDir = `matters/${matterId}`;
        const addPairSuffix = (name: string, n: number): string => {
          if (n <= 1) return name;
          const dot = name.lastIndexOf('.');
          return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
        };
        let suffixNum = 1;
        let finalRedlinePath = '';
        let finalCleanPath = '';
        let execTargetPolicy: MatterPolicy | null = null;
        let execLocalityWarning: string | undefined;
        const liveTurnPolicy = effectiveTurnPolicy();
        while (suffixNum < 200) {
          const candR = `${matterDir}/${addPairSuffix(pkgResult.redlineFileName, suffixNum)}`;
          const candC = `${matterDir}/${addPairSuffix(pkgResult.cleanFileName, suffixNum)}`;
          const checkedR = assertTargetMatterWritable(ctx, candR, [normalizedOrig], disallowed, liveTurnPolicy, {
            allowStricterTurnWithWarning: true,
          });
          const checkedC = assertTargetMatterWritable(ctx, candC, [normalizedOrig], disallowed, liveTurnPolicy, {
            allowStricterTurnWithWarning: true,
          });
          if (!ctx.workspace.exists(checkedR.normalized) && !ctx.workspace.exists(checkedC.normalized)) {
            finalRedlinePath = checkedR.normalized;
            finalCleanPath = checkedC.normalized;
            execTargetPolicy = checkedR.targetPolicy;
            execLocalityWarning = checkedR.localityWarning ?? checkedC.localityWarning;
            break;
          }
          suffixNum += 1;
        }
        if (!finalRedlinePath || !finalCleanPath) {
          throw new Error('Could not allocate unique filenames for execution package.');
        }

        // L3: Atomic paired write — clean up first file if the second write fails!
        ctx.workspace.writeBytesExclusive(finalRedlinePath, pkgResult.redlineBytes);
        try {
          ctx.workspace.writeBytesExclusive(finalCleanPath, pkgResult.cleanBytes);
        } catch (err) {
          try {
            unlinkSync(ctx.workspace.resolveSafe(finalRedlinePath).abs);
          } catch {
            /* ignore cleanup error */
          }
          throw err;
        }

        try {
          recordGeneratedRedlineSnapshot(ctx.workspace, finalRedlinePath, pkgResult.redlineBytes, {
            matterId,
            basePath: normalizedOrig,
            ...(ctx.untrackedThread ? {} : { threadId: ctx.threadId }),
          });
        } catch {
          /* non-fatal */
        }
        let provenanceWarning: string | undefined;
        try {
          const qaErrCount = pkgResult.qa.findings.filter(f => f.severity === 'error').length;
          recordProvenanceReceipt(ctx.workspace, {
            matterId,
            artifactPath: finalRedlinePath,
            artifactKind: 'docx-redline',
            artifactBytes: pkgResult.redlineBytes,
            sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
            tool: 'docx_create_execution_package',
            providerId: ctx.driver.id,
            modelLocality: ctx.driver.capabilities.locality,
            author,
            matterLocality: execTargetPolicy?.locality ?? ctx.policy.locality,
            gates: {
              appliedEdits: pkgResult.applied,
              skippedEdits: pkgResult.skipped.length,
              openBrackets: pkgResult.brackets.count,
              qaErrors: qaErrCount,
              readyToSign: pkgResult.readyToSign,
              ...(execLocalityWarning ? { turnLocality: liveTurnPolicy.locality } : {}),
            },
          });
          recordProvenanceReceipt(ctx.workspace, {
            matterId,
            artifactPath: finalCleanPath,
            artifactKind: 'docx-clean',
            artifactBytes: pkgResult.cleanBytes,
            sourceInputs: [{ path: normalizedOrig, bytes: origBytes }],
            tool: 'docx_create_execution_package',
            providerId: ctx.driver.id,
            modelLocality: ctx.driver.capabilities.locality,
            author,
            matterLocality: execTargetPolicy?.locality ?? ctx.policy.locality,
            gates: {
              appliedEdits: pkgResult.applied,
              skippedEdits: pkgResult.skipped.length,
              openBrackets: pkgResult.brackets.count,
              qaErrors: qaErrCount,
              cleanCommentsStripped: pkgResult.cleanCommentsCount === 0,
              readyToSign: pkgResult.readyToSign,
              ...(execLocalityWarning ? { turnLocality: liveTurnPolicy.locality } : {}),
            },
          });
        } catch (err) {
          provenanceWarning = `Audit receipt not saved: ${err instanceof Error ? err.message : String(err)}`;
        }

        await ctx.db.indexFile(ctx.workspace, finalRedlinePath);
        await ctx.db.indexFile(ctx.workspace, finalCleanPath);

        const redlineSummary: ArtifactSummary = {
          changes: pkgResult.redlineStats.regions,
          comments: pkgResult.redlineCommentsCount,
          applied: pkgResult.applied,
          skipped: pkgResult.skipped.length,
          clauses: pkgResult.redlineStats.paragraphs,
          bytes: pkgResult.redlineBytes.byteLength,
        };
        const cleanSummary: ArtifactSummary = {
          changes: 0,
          comments: pkgResult.cleanCommentsCount,
          applied: pkgResult.applied,
          skipped: pkgResult.skipped.length,
          clauses: pkgResult.redlineStats.paragraphs,
          bytes: pkgResult.cleanBytes.byteLength,
        };

        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalRedlinePath, kind: 'docx-redline', summary: redlineSummary });
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalCleanPath, kind: 'docx-clean', summary: cleanSummary });
        if (execLocalityWarning) ctx.onWarning?.(execLocalityWarning);

        const qaErrors = pkgResult.qa.findings.filter(f => f.severity === 'error');
        const qaWarnings = pkgResult.qa.findings.filter(f => f.severity === 'warning');

        ctx.onCard?.({
          cardKind: 'execution_package',
          title: pkgResult.readyToSign ? 'Execution Package · Ready to Send' : 'Execution Package · Review Before Signing',
          summary:
            `Generated paired Redline + Clean Execution Word files (${pkgResult.applied} edit${pkgResult.applied === 1 ? '' : 's'} applied` +
            (pkgResult.skipped.length > 0 ? `, ${pkgResult.skipped.length} skipped` : '') +
            ')' +
            (pkgResult.brackets.count > 0 ? ` · ${pkgResult.brackets.count} open [bracket${pkgResult.brackets.count === 1 ? '' : 's'}]` : ' · 0 open brackets') +
            (qaErrors.length > 0 ? ` · ${qaErrors.length} QA issue${qaErrors.length === 1 ? '' : 's'}` : ' · QA clean') +
            ' · 0 comments in clean copy.',
          data: {
            redlinePath: finalRedlinePath,
            cleanPath: finalCleanPath,
            redlineName: finalRedlinePath.split('/').pop(),
            cleanName: finalCleanPath.split('/').pop(),
            applied: pkgResult.applied,
            skippedCount: pkgResult.skipped.length,
            skipped: pkgResult.skipped.slice(0, 10),
            redlineCommentsCount: pkgResult.redlineCommentsCount,
            cleanCommentsCount: pkgResult.cleanCommentsCount,
            readyToSign: pkgResult.readyToSign,
            openBracketsCount: pkgResult.brackets.count,
            openBrackets: pkgResult.brackets.items.slice(0, 8),
            qaErrorsCount: qaErrors.length,
            qaWarningsCount: qaWarnings.length,
            ...(baseWarning ? { baseWarning } : {}),
            ...(execLocalityWarning ? { localityWarning: execLocalityWarning } : {}),
            ...(provenanceWarning ? { provenanceWarning } : {}),
          },
        });

        return {
          redlinePath: finalRedlinePath,
          cleanPath: finalCleanPath,
          applied: pkgResult.applied,
          skipped: pkgResult.skipped,
          redlineCommentsCount: pkgResult.redlineCommentsCount,
          cleanCommentsCount: pkgResult.cleanCommentsCount,
          readyToSign: pkgResult.readyToSign,
          openBrackets: pkgResult.brackets.count,
          qaErrors: qaErrors.length,
          ...(baseWarning ? { baseWarning } : {}),
          ...(execLocalityWarning ? { localityWarning: execLocalityWarning } : {}),
          ...(provenanceWarning ? { provenanceWarning } : {}),
        };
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
        const disallowed = freshDisallowed();
        assertReadable(original, disallowed);
        assertReadable(revised, disallowed);
        const target = output ?? compareOutputName(original, new Date());
        const { normalized, targetPolicy, localityWarning } = assertTargetMatterWritable(
          ctx,
          target,
          [original, revised],
          disallowed,
          effectiveTurnPolicy(),
          { allowStricterTurnWithWarning: true },
        );

        const origBytes = ctx.workspace.readBytes(original);
        const revBytes = ctx.workspace.readBytes(revised);
        const pkg = openDocx(origBytes);
        const result = compareDocuments(pkg, openDocx(revBytes), { author });
        const bytes = pkg.save();
        const finalPath = pickUniquePath(ctx.workspace, normalized);
        ctx.workspace.writeBytesExclusive(finalPath, bytes);
        try {
          const cmpMatterId = ctx.workspace.classifyPath(finalPath).matterId;
          if (cmpMatterId) {
            recordProvenanceReceipt(ctx.workspace, {
              matterId: cmpMatterId,
              artifactPath: finalPath,
              artifactKind: 'docx-compare',
              artifactBytes: bytes,
              sourceInputs: [
                { path: ctx.workspace.resolveSafe(original).normalized, bytes: origBytes },
                { path: ctx.workspace.resolveSafe(revised).normalized, bytes: revBytes },
              ],
              tool: 'docx_compare',
              providerId: ctx.driver.id,
              modelLocality: ctx.driver.capabilities.locality,
              author,
              matterLocality: targetPolicy.locality,
            });
          }
        } catch {
          /* non-fatal */
        }
        await ctx.db.indexFile(ctx.workspace, finalPath);
        const summary: ArtifactSummary = {
          changes: result.stats.regions,
          comments: result.stats.comments,
          applied: result.paragraphs.changed + result.paragraphs.inserted + result.paragraphs.deleted,
          skipped: result.skipped.length,
          clauses: result.stats.paragraphs,
          bytes: bytes.byteLength,
        };
        ctx.onArtifactProduced?.({ id: randomUUID(), path: finalPath, kind: 'docx-compare', summary });
        if (localityWarning) ctx.onWarning?.(localityWarning);
        return { output: finalPath, summary, ...(localityWarning ? { localityWarning } : {}) };
      },
    },
    {
      name: 'docket_sweep',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description: 'Sweep permitted matters (both matter.md deadlines and executed contract obligation ledgers) for upcoming, overdue, and malformed deadlines.',
      inputSchema: z.object({ windowDays: z.number().int().min(1).max(365).default(60) }),
      execute: async ({ windowDays }: { windowDays: number }) =>
        sweepDocket(ctx.workspace, { windowDays, excludeMatterIds: freshDisallowed() }),
    },
    {
      name: 'record_executed_contract',
      locality: 'local',
      mutating: true,
      enterpriseApproved: true,
      description:
        'Record or update a signed/executed agreement and its key commercial terms (liability cap, governing law, auto-renewal notice window, status, special commitments, and ongoing obligations) in the active matter ledger so deadlines automatically appear in Deadlines & Docket and portfolio queries. Pass `id` (or matching `executedPath` / `title` + `counterparty`) to safely update an existing record without erasing omitted fields or obligation statuses.',
      inputSchema: z.object({
        id: z.string().optional(),
        title: z.string().min(1).max(200),
        counterparty: z.string().min(1).max(200),
        documentType: ContractDocumentType.optional(),
        status: ContractStatus.optional(),
        executedPath: z.string().optional(),
        effectiveDate: z.string().optional(),
        expirationDate: z.string().optional(),
        autoRenew: z.boolean().optional(),
        renewalNoticeDays: z.number().int().min(0).max(730).optional(),
        renewalNoticeDeadline: z.string().optional(),
        liabilityCap: z.string().max(400).optional(),
        governingLaw: z.string().max(160).optional(),
        indemnitySummary: z.string().max(500).optional(),
        paymentTerms: z.string().max(300).optional(),
        specialCommitments: z.array(z.string().max(300)).max(30).optional(),
        obligations: z
          .array(
            z.object({
              id: z.string().optional(),
              description: z.string().min(1).max(600),
              dueDate: z.string().optional(),
              recurring: z.enum(['one_time', 'monthly', 'quarterly', 'annually']).optional(),
              owner: ObligationOwner.optional(),
              category: ObligationCategory.optional(),
              status: ObligationStatus.optional(),
              clauseRef: z.string().max(120).optional(),
            }),
          )
          .max(100)
          .optional(),
      }),
      execute: async (input: {
        id?: string;
        title: string;
        counterparty: string;
        documentType?: z.infer<typeof ContractDocumentType>;
        status?: z.infer<typeof ContractStatus>;
        executedPath?: string;
        effectiveDate?: string;
        expirationDate?: string;
        autoRenew?: boolean;
        renewalNoticeDays?: number;
        renewalNoticeDeadline?: string;
        liabilityCap?: string;
        governingLaw?: string;
        indemnitySummary?: string;
        paymentTerms?: string;
        specialCommitments?: string[];
        obligations?: Array<{
          id?: string;
          description: string;
          dueDate?: string;
          recurring?: 'one_time' | 'monthly' | 'quarterly' | 'annually';
          owner?: z.infer<typeof ObligationOwner>;
          category?: z.infer<typeof ObligationCategory>;
          status?: z.infer<typeof ObligationStatus>;
          clauseRef?: string;
        }>;
      }) => {
        if (!ctx.activeMatterId) {
          throw new Error('record_executed_contract must be called inside an active matter.');
        }
        const disallowed = freshDisallowed();
        const targetLedgerPath = ledgerPathForMatter(ctx.activeMatterId);
        const sourcePaths: string[] = [];
        if (input.executedPath) {
          assertReadable(input.executedPath, disallowed);
          sourcePaths.push(input.executedPath);
        }
        assertTargetMatterWritable(ctx, targetLedgerPath, sourcePaths, disallowed, effectiveTurnPolicy());

        const { record, path, warnings, updatedExisting } = recordExecutedContract(ctx.workspace, ctx.activeMatterId, input);
        await ctx.db.indexFile(ctx.workspace, path).catch(() => {});
        // M2: Broadcast live ledger update so open Deadlines & Portfolio views refresh immediately!
        ctx.onLedgerUpdated?.({ matterId: ctx.activeMatterId });

        const openObs = record.obligations.filter(o => o.status === 'open');
        ctx.onCard?.({
          cardKind: 'obligation_ledger',
          title: `${updatedExisting ? 'Executed Contract Updated' : 'Executed Contract Logged'} · ${record.title}`,
          summary:
            `${updatedExisting ? 'Updated' : 'Recorded'} ${record.documentType} with ${record.counterparty}` +
            (record.renewalNoticeDeadline ? ` · Renewal notice due ${record.renewalNoticeDeadline}` : '') +
            ` · ${openObs.length} open obligation${openObs.length === 1 ? '' : 's'} synced to Deadlines & Docket.`,
          data: {
            contract: record,
            ledgerPath: path,
            ...(warnings.length > 0 ? { warnings } : {}),
          },
        });
        return { recorded: true, updatedExisting, path, contract: record, warnings };
      },
    },
    {
      name: 'portfolio_query',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Query across all permitted executed contracts and ongoing obligations in the workspace (filter by counterparty, documentType, autoRenew, governingLaw, keyword, obligationStatus, or dueWithinDays). Strictly excludes matters whose privacy policy disallows the active provider.',
      inputSchema: z.object({
        title: z.string().default('Portfolio Query Results'),
        counterparty: z.string().optional(),
        documentType: ContractDocumentType.optional(),
        autoRenew: z.boolean().optional(),
        governingLaw: z.string().optional(),
        keyword: z.string().optional(),
        obligationStatus: ObligationStatus.optional(),
        dueWithinDays: z.number().int().min(0).max(3650).optional(),
      }),
      execute: async (input: {
        title: string;
        counterparty?: string;
        documentType?: z.infer<typeof ContractDocumentType>;
        autoRenew?: boolean;
        governingLaw?: string;
        keyword?: string;
        obligationStatus?: z.infer<typeof ObligationStatus>;
        dueWithinDays?: number;
      }) => {
        const disallowed = freshDisallowed();
        const res = queryPortfolio(ctx.workspace, {
          excludeMatterIds: disallowed,
          counterparty: input.counterparty,
          documentType: input.documentType,
          autoRenew: input.autoRenew,
          governingLaw: input.governingLaw,
          keyword: input.keyword,
          obligationStatus: input.obligationStatus,
          dueWithinDays: input.dueWithinDays,
        });

        ctx.onCard?.({
          cardKind: 'portfolio_summary',
          title: input.title,
          summary:
            `Matched ${res.contracts.length} of ${res.totalPermittedContracts} executed contract${res.totalPermittedContracts === 1 ? '' : 's'}` +
            (res.matchingObligations.length > 0
              ? ` and ${res.matchingObligations.length} obligation${res.matchingObligations.length === 1 ? '' : 's'}`
              : '') +
            (res.excludedMattersCount > 0
              ? ` (${res.excludedMattersCount} stricter-privacy matter${res.excludedMattersCount === 1 ? '' : 's'} omitted)`
              : '') +
            (res.malformedLedgers.length > 0
              ? ` · ${res.malformedLedgers.length} unreadable ledger${res.malformedLedgers.length === 1 ? '' : 's'}`
              : '') +
            '.',
          data: {
            contracts: res.contracts.slice(0, 25),
            totalMatchedContracts: res.contracts.length,
            matchingObligations: res.matchingObligations.slice(0, 25),
            totalMatchedObligations: res.matchingObligations.length,
            totalPermittedContracts: res.totalPermittedContracts,
            excludedMattersCount: res.excludedMattersCount,
            malformedLedgers: res.malformedLedgers,
            driverLocality: ctx.driver.capabilities.locality,
          },
        });
        return res;
      },
    },
    {
      name: 'prepare_client_decision_brief',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Present a 1-click Plain-English Client Decision Brief for business stakeholders (founder, CFO, deal desk) summarizing deal posture, key commercial terms, plain-English risks, recommendations, and next step. Supports 1-click Rich Copy and native PDF export.',
      inputSchema: ClientDecisionBrief,
      execute: async (input: z.infer<typeof ClientDecisionBrief>) => {
        const brief = ClientDecisionBrief.parse(input);
        ctx.onCard?.({
          cardKind: 'client_brief',
          title: brief.title,
          summary: `${brief.recommendation} — ${brief.dealSummary.slice(0, 180)}`,
          data: {
            brief,
            matterId: ctx.activeMatterId ?? null,
          },
        });
        return { presented: true, title: brief.title, recommendation: brief.recommendation };
      },
    },
    {
      name: 'dealset_crosscheck',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Cross-check 2 to 12 documents in the active matter (e.g., MSA + SOW + Order Form + DPA) for cross-document conflicts: governing law mismatches, payment term conflicts, liability cap divergences, confidentiality survival mismatches, party legal entity name inconsistencies, orphaned Exhibit/Schedule references, and open [brackets].',
      inputSchema: z.object({
        paths: z.array(z.string().min(1)).min(2).max(12),
      }),
      execute: async ({ paths }: { paths: string[] }) => {
        const disallowed = freshDisallowed();
        const inputs: Array<{ path: string; bytes: Uint8Array }> = [];
        let commonMatterId: string | null = ctx.activeMatterId;
        const seen = new Set<string>();

        for (const raw of paths) {
          assertReadable(raw, disallowed);
          const { abs, normalized } = ctx.workspace.resolveSafe(raw);
          const info = ctx.workspace.classifyPath(normalized);
          if (info.kind !== 'matter' || !info.matterId) {
            throw new Error(`Deal Set Cross-Check requires documents inside a matter folder ("${raw}" is outside matters/).`);
          }
          if (commonMatterId && info.matterId.normalize('NFKC').toLowerCase() !== commonMatterId.normalize('NFKC').toLowerCase()) {
            throw new Error(
              `Cross-matter Deal Set Cross-Check refused: "${raw}" belongs to "${info.matterId}", not "${commonMatterId}".`,
            );
          }
          commonMatterId = info.matterId;
          if (!ctx.workspace.exists(normalized) || !statSync(abs).isFile()) {
            throw new Error(`Document not found or is a directory: "${raw}".`);
          }
          if (!seen.has(normalized.toLowerCase())) {
            seen.add(normalized.toLowerCase());
            inputs.push({ path: normalized, bytes: ctx.workspace.readBytes(normalized) });
          }
        }
        if (inputs.length < 2) {
          throw new Error('Provide at least 2 distinct documents to cross-check.');
        }

        const report = await analyzeDealSet(inputs);
        ctx.onCard?.({
          cardKind: 'dealset_crosscheck',
          title: `Deal Set Cross-Check · ${report.documentCount} Documents`,
          summary: report.summary,
          data: {
            status: report.status,
            documentCount: report.documentCount,
            conflictCount: report.conflictCount,
            warningCount: report.warningCount,
            alignedCount: report.alignedCount,
            docs: report.docs,
            findings: report.findings,
          },
        });
        return report;
      },
    },
    {
      name: 'verify_provenance',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Inspect and verify SHA-256 Integrity Audit Receipts for work-product artifacts generated in the active matter (showing source contract hash, privacy posture, Pre-Send Gate results, and whether the file has been edited since generation).',
      inputSchema: z.object({
        artifactPath: z.string().optional(),
      }),
      execute: async ({ artifactPath }: { artifactPath?: string }) => {
        if (!ctx.activeMatterId) {
          throw new Error('verify_provenance must be called inside an active matter.');
        }
        const disallowed = freshDisallowed();
        if (disallowed.has(foldSegment(ctx.activeMatterId))) {
          throw new PrivacyViolationError(
            `Matter "${ctx.activeMatterId}" is not permitted for the active provider.`,
          );
        }
        if (artifactPath) {
          assertReadable(artifactPath, disallowed);
          const { normalized } = ctx.workspace.resolveSafe(artifactPath);
          const info = ctx.workspace.classifyPath(normalized);
          if (info.kind !== 'matter' || !info.matterId || foldSegment(info.matterId) !== foldSegment(ctx.activeMatterId)) {
            throw new Error('verify_provenance artifactPath must belong to the active matter.');
          }
        }
        const result = verifyMatterProvenance(ctx.workspace, ctx.activeMatterId, artifactPath);
        const verifiedCount = result.receipts.filter(r => r.artifactIntegrity === 'verified' && !r.receiptTampered).length;
        const modifiedCount = result.receipts.filter(r => r.artifactIntegrity === 'modified_after_generation').length;
        const tamperedCount = result.receipts.filter(r => r.receiptTampered).length;

        const cardTitle = result.parseError
          ? 'Provenance Log Unreadable'
          : result.receipts.length === 0
            ? 'Provenance Audit Trail · No Receipts Yet'
            : `Provenance Receipts · ${verifiedCount}/${result.receipts.length} Verified Intact`;

        ctx.onCard?.({
          cardKind: 'provenance_receipt',
          title: cardTitle,
          summary:
            result.parseError ??
            (result.receipts.length === 0
              ? 'No generated work-product receipts recorded in this matter yet.'
              : `${verifiedCount} artifact${verifiedCount === 1 ? '' : 's'} verified intact via SHA-256` +
                (modifiedCount > 0 ? ` · ${modifiedCount} edited since generation` : '') +
                (tamperedCount > 0 ? ` · ${tamperedCount} tampered receipt${tamperedCount === 1 ? '' : 's'}` : '') +
                '.'),
          data: {
            matterId: ctx.activeMatterId,
            receipts: result.receipts.slice(0, 12),
            totalReceipts: result.receipts.length,
            tamperedCount,
            ...(result.parseError ? { parseError: result.parseError } : {}),
          },
        });
        return result;
      },
    },
    {
      name: 'client_intake_triage',
      locality: 'local',
      mutating: false,
      enterpriseApproved: true,
      description:
        'Run Playbook-Governed Client Intake Triage on a routine agreement in the active matter to classify GREEN (Self-Service Ready), YELLOW (Counsel Review Recommended), or RED (Mandatory Legal Escalation) against Your Practice and standard guardrails.',
      inputSchema: z.object({
        path: z.string().min(1),
        requesterContext: z.string().max(400).optional(),
      }),
      execute: async ({ path, requesterContext }: { path: string; requesterContext?: string }) => {
        const disallowed = freshDisallowed();
        assertReadable(path, disallowed);
        const { abs, normalized } = ctx.workspace.resolveSafe(path);
        const info = ctx.workspace.classifyPath(normalized);
        if (info.kind !== 'matter' || !info.matterId) {
          throw new Error('client_intake_triage requires a document inside a matter.');
        }
        if (ctx.activeMatterId && foldSegment(info.matterId) !== foldSegment(ctx.activeMatterId)) {
          throw new Error(`Cross-matter intake triage refused: "${path}" belongs to "${info.matterId}".`);
        }
        if (!ctx.workspace.exists(normalized) || !statSync(abs).isFile()) {
          throw new Error(`Document not found or is a directory: "${path}".`);
        }

        const practiceCheck = isPracticePathReadable(
          ctx.workspace,
          'practice/practice.md',
          ctx.driver,
          wsDefault,
        );
        let practiceText: string | null = null;
        if (practiceCheck.allowed && ctx.workspace.exists('practice/practice.md')) {
          tightenTurnLocality(practiceCheck.locality);
          practiceText = ctx.workspace.readText('practice/practice.md');
        }
        const report = await evaluateClientIntake({
          path: normalized,
          bytes: ctx.workspace.readBytes(normalized),
          practiceText,
          requesterContext,
        });

        ctx.onCard?.({
          cardKind: 'intake_verdict',
          title: `Governed Intake · ${report.documentName}`,
          summary: `${report.verdict} — ${report.disposition} (${report.redTriggers.length} escalation, ${report.yellowTriggers.length} review item${report.yellowTriggers.length === 1 ? '' : 's'} across ${report.checksEvaluated} checks).`,
          data: { ...report },
        });
        return report;
      },
    },
    {
      name: 'ecfr_lookup',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: true,
      connectorId: 'ecfr',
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
        ctx.onCitation?.({ sourceId: receipt.id, title: receipt.title, url: receipt.url, sourceKind: 'ecfr' });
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
      connectorId: 'uscode',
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
        ctx.onCitation?.({ sourceId: receipt.id, title: receipt.title, url: receipt.url, sourceKind: 'uscode' });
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
      enterpriseApproved: false,
      connectorId: 'courtlistener',
      description: 'Search U.S. federal and state court opinions via Free Law Project / CourtListener.',
      inputSchema: CourtListenerQuery,
      execute: async (input: z.infer<typeof CourtListenerQuery>, execCtx) => {
        const res = await searchCourtListener(input, execCtx.signal, {
          apiToken: ctx.connectors?.getCourtListenerToken(),
          env: ctx.connectors?.getEnv(),
        });
        for (const hit of res.hits.slice(0, 3)) {
          ctx.onCitation?.({ sourceId: `courtlistener:${hit.url}`, title: hit.caseName, url: hit.url, sourceKind: 'courtlistener' });
        }
        return res;
      },
    },
    {
      name: 'edgar_search',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: false,
      connectorId: 'edgar',
      description: 'Search public SEC EDGAR filings and Exhibit 10 material contracts for market precedent.',
      inputSchema: EdgarQuery,
      execute: async (input: z.infer<typeof EdgarQuery>, execCtx) => {
        const res = await searchEdgar(input, execCtx.signal);
        for (const hit of res.hits.slice(0, 3)) {
          ctx.onCitation?.({
            sourceId: `edgar:${hit.accessionNumber}`,
            title: `${hit.entityName} (${hit.form})`,
            url: hit.url,
            sourceKind: 'edgar',
          });
        }
        return res;
      },
    },
    {
      name: 'public_web_fetch',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: false,
      connectorId: 'public_web',
      description: 'Fetch and extract readable text from a public HTTP/HTTPS webpage (SSRF-safe, no cookies/scripts).',
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }: { url: string }, execCtx) => {
        const fetched = await downloadWebPage(url, execCtx.signal);
        const contentType = fetched.headers['content-type'] ?? 'text/html; charset=utf-8';
        const extracted = extractWebHtml(fetched.bytes, fetched.url, contentType);
        ctx.onCitation?.({ sourceId: `web:${fetched.url}`, title: extracted.title, url: fetched.url, sourceKind: 'web' });
        return {
          url: fetched.url,
          title: extracted.title,
          text: extracted.extracted.body,
          links: extracted.links.slice(0, 20),
          notes: extracted.extracted.extraction.notes,
        };
      },
    },
    {
      name: 'web_search',
      locality: 'cloud',
      mutating: false,
      enterpriseApproved: false,
      connectorId: 'web_search',
      description: 'Search the public web for current regulatory guidance or legal developments.',
      inputSchema: WebSearchQuery,
      execute: async (input: z.infer<typeof WebSearchQuery>, execCtx) =>
        runWebSearch(input, execCtx.signal, ctx.connectors?.getWebSearchConfig(), ctx.connectors?.getEnv()),
    },
    ...(ctx.extraTools ?? []),
  ];

  return all
    .filter(t => isToolPermittedByPolicy(t, ctx.policy, ctx.connectors))
    .map(tool => {
      const wrapped: ToolDef = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.rawJsonSchema ? { rawJsonSchema: tool.rawJsonSchema } : {}),
        execute: async (input, execCtx) => {
          if (execCtx.signal.aborted) {
            throw new Error('run cancelled');
          }
          // Re-check policy + connector toggles at execution time, honoring any dynamic turn tightening (H2, H7, M4, G2).
          const livePolicy = effectiveTurnPolicy();
          if (!isToolPermittedByPolicy(tool, livePolicy, ctx.connectors)) {
            throw new PrivacyViolationError(
              `Tool "${tool.name}" is disabled or blocked under current matter policy (${livePolicy.locality} / ${livePolicy.interactionMode}).`,
            );
          }

          // Also check target matter's interactionMode when an MCP/unscoped session targets a matter path (H2).
          let effectiveMode = livePolicy.interactionMode;
          const targetPath =
            input && typeof input === 'object'
              ? (input as { path?: string; output?: string; original?: string }).path ??
                (input as { output?: string }).output ??
                (input as { original?: string }).original
              : undefined;
          if (tool.mutating && typeof targetPath === 'string' && isMatterPath(targetPath)) {
            const targetInfo = ctx.workspace.classifyPath(targetPath);
            if (targetInfo.matterId) {
              const targetPol = resolveMatterPolicyLive(ctx.db, ctx.workspace, targetInfo.matterId, wsDefault);
              if (targetPol.interactionMode === 'advisory') {
                throw new PrivacyViolationError(`Matter "${targetInfo.matterId}" is in read-only advisory mode.`);
              }
              if (targetPol.interactionMode === 'supervised') effectiveMode = 'supervised';
            }
          }

          // Supervised mode OR mutating external MCP tools: require single-use lawyer approval (H6, M4, M12, Gate 4 M3).
          const requiresApproval =
            (effectiveMode === 'supervised' &&
              tool.name !== 'propose_update' &&
              (tool.mutating || tool.locality === 'cloud')) ||
            (tool.external === true && tool.mutating === true);
          if (requiresApproval) {
            const canonicalize = (v: unknown): unknown => {
              if (Array.isArray(v)) return v.map(canonicalize);
              if (v && typeof v === 'object') {
                return Object.fromEntries(
                  Object.keys(v as Record<string, unknown>)
                    .sort()
                    .map(k => [k, canonicalize((v as Record<string, unknown>)[k])]),
                );
              }
              return v;
            };
            const signature = JSON.stringify({ tool: tool.name, input: canonicalize(input) });
            const toolOnlySig = JSON.stringify({ tool: tool.name });
            if (
              !ctx.db.consumeApprovedToolCall(ctx.threadId, signature) &&
              !ctx.db.consumeApprovedToolCall(ctx.threadId, toolOnlySig)
            ) {
              const approval = ctx.db.createApproval({
                threadId: ctx.threadId,
                runId: ctx.runId,
                kind: 'tool_call',
                rationale: `Supervised approval required before running ${tool.name}`,
                proposedContent: signature,
              });
              ctx.onApprovalRequested?.(approval);
              return {
                status: 'approval_required',
                approvalId: approval.id,
                message: `Supervised mode paused "${tool.name}" pending lawyer approval (${approval.id}).`,
              };
            }
          }
          return tool.execute(input, execCtx);
        },
      };
      return wrapped;
    });
}
