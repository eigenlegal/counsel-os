import { InteractionMode, MatterLocality } from '@counsel-os/contracts';
import {
  foldSegment,
  parseFrontmatter,
  stricterLocality,
  stricterMode,
  type StateDb,
  type WorkspaceStore,
} from '@counsel-os/storage';
import { KernelMatterId, MatterKernelPolicy, type Actor } from './primitives';

function parseStringList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return [...new Set(val.map(v => String(v ?? '').trim()).filter(Boolean))];
  }
  if (typeof val === 'string' && val.trim()) {
    return [...new Set(val.split(',').map(v => v.trim()).filter(Boolean))];
  }
  return [];
}

function parseBooleanFlag(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return false;
}

function findMatterMarkdownPath(workspace: WorkspaceStore, matterId: string): string | null {
  const folded = foldSegment(matterId);
  for (const entry of workspace.list('matters')) {
    const entryId = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
    if (entryId !== folded) continue;
    if (entry.kind === 'dir' && workspace.exists(`${entry.path}/matter.md`)) {
      return `${entry.path}/matter.md`;
    }
    if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
      return entry.path;
    }
  }
  return null;
}

function deriveTitle(mdPath: string, body: string, fallback: string): string {
  const m = /^#\s+(.+)$/m.exec(body);
  if (m?.[1]?.trim()) return m[1].trim().slice(0, 240);
  const base = mdPath.split('/').pop() ?? fallback;
  return base.replace(/\.md$/i, '') || fallback;
}

/**
 * Primitive 7 — Matter Policy Bridge.
 *
 * Reads live `matters/<id>/matter.md` (or single-file `matters/<id>.md`) frontmatter
 * and optionally reconciles against `StateDb` + workspace locality floor.
 * Stricter locality and interactionMode ALWAYS win; unknown matters fail closed
 * unless `allowMissing` is explicitly enabled.
 */
export function readMatterPolicyBridge(opts: {
  workspace: WorkspaceStore;
  matterId: string;
  db?: StateDb;
  workspaceLocality?: MatterLocality;
  allowMissing?: boolean;
}): MatterKernelPolicy {
  const matterId = KernelMatterId.parse(opts.matterId);
  const floor = opts.workspaceLocality ?? 'standard';
  const dbRecord = opts.db?.getMatter(matterId) ?? null;
  const mdPath = findMatterMarkdownPath(opts.workspace, matterId);

  if (!mdPath && !dbRecord) {
    if (!opts.allowMissing) {
      throw new Error(`Unknown matter "${matterId}": no matter.md or database record found.`);
    }
    return MatterKernelPolicy.parse({
      matterId,
      title: matterId,
      stage: 'working',
      locality: floor,
      interactionMode: 'working',
      counterparty: null,
      privilegeTags: [],
      conflictWalls: [],
      legalHold: false,
      source: 'workspace_default',
    });
  }

  let locality: MatterLocality = floor;
  let interactionMode: InteractionMode = 'working';
  let stage: 'intake' | 'working' | 'closed' = 'working';
  let title = matterId;
  let counterparty: string | null = null;
  let privilegeTags: string[] = [];
  let conflictWalls: string[] = [];
  let legalHold = false;

  if (dbRecord) {
    locality = stricterLocality(locality, dbRecord.locality);
    interactionMode = stricterMode(interactionMode, dbRecord.interactionMode);
    stage = dbRecord.stage;
    title = dbRecord.title;
    counterparty = dbRecord.counterparty;
  }

  if (mdPath) {
    const { frontmatter, body } = parseFrontmatter(opts.workspace.readText(mdPath));
    const parsedLoc = MatterLocality.safeParse(frontmatter['locality']);
    const staysLocal = parseBooleanFlag(frontmatter['stays_local'] ?? frontmatter['staysLocal']);
    if (staysLocal) {
      locality = 'local_only';
    } else if (parsedLoc.success) {
      locality = stricterLocality(locality, parsedLoc.data);
    }

    const parsedMode = InteractionMode.safeParse(frontmatter['interaction_mode'] ?? frontmatter['interactionMode']);
    if (parsedMode.success) {
      interactionMode = stricterMode(interactionMode, parsedMode.data);
    }

    const rawStage = String(frontmatter['stage'] ?? stage);
    if (rawStage === 'intake' || rawStage === 'working' || rawStage === 'closed') {
      stage = rawStage;
    }

    if (typeof frontmatter['title'] === 'string' && frontmatter['title'].trim()) {
      title = frontmatter['title'].trim();
    } else if (!dbRecord) {
      title = deriveTitle(mdPath, body, matterId);
    }

    if (typeof frontmatter['counterparty'] === 'string' && frontmatter['counterparty'].trim()) {
      counterparty = frontmatter['counterparty'].trim();
    }

    privilegeTags = parseStringList(
      frontmatter['privilege_tags'] ?? frontmatter['privilegeTags'] ?? frontmatter['privilege'],
    );
    conflictWalls = parseStringList(
      frontmatter['conflict_walls'] ?? frontmatter['conflictWalls'] ?? frontmatter['ethical_walls'],
    );
    legalHold = parseBooleanFlag(frontmatter['legal_hold'] ?? frontmatter['legalHold']);
  }

  const source: MatterKernelPolicy['source'] =
    mdPath && dbRecord ? 'merged' : mdPath ? 'matter_md' : 'db';

  return MatterKernelPolicy.parse({
    matterId: dbRecord?.id ?? matterId,
    title,
    stage,
    locality,
    interactionMode,
    counterparty,
    privilegeTags,
    conflictWalls,
    legalHold,
    source,
    ...(mdPath ? { matterPath: mdPath } : {}),
  });
}

/**
 * Checks whether an Actor is screened from accessing a Matter due to an ethical / conflict wall.
 * Matches case-insensitively (NFKC-folded) against both the matterId and any declared wall tags.
 */
export function isActorWalledFromMatter(actor: Pick<Actor, 'conflictWalls'>, policy: MatterKernelPolicy): boolean {
  if (actor.conflictWalls.length === 0) return false;
  const matterTokens = new Set<string>([
    foldSegment(policy.matterId),
    ...policy.conflictWalls.map(foldSegment),
  ]);
  for (const wall of actor.conflictWalls) {
    if (matterTokens.has(foldSegment(wall))) return true;
  }
  return false;
}

/** Throws if an Actor is conflict-walled from the target Matter. */
export function assertActorCanAccessMatter(actor: Pick<Actor, 'id' | 'name' | 'conflictWalls'>, policy: MatterKernelPolicy): void {
  if (isActorWalledFromMatter(actor, policy)) {
    throw new Error(
      `Conflict wall violation: actor "${actor.name}" (${actor.id}) is screened from matter "${policy.matterId}".`,
    );
  }
}

/** Lists live MatterKernelPolicy bridges for every matter present in the workspace (and optional DB). */
export function listMatterPolicies(opts: {
  workspace: WorkspaceStore;
  db?: StateDb;
  workspaceLocality?: MatterLocality;
}): MatterKernelPolicy[] {
  const ids = new Map<string, string>();
  if (opts.db) {
    for (const m of opts.db.listMatters()) {
      ids.set(foldSegment(m.id), m.id);
    }
  }
  if (opts.workspace.exists('matters')) {
    for (const entry of opts.workspace.list('matters')) {
      if (entry.kind === 'dir' && opts.workspace.exists(`${entry.path}/matter.md`)) {
        const raw = entry.path.slice('matters/'.length);
        const key = foldSegment(raw);
        if (!ids.has(key)) ids.set(key, raw);
      } else if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
        const raw = entry.path.slice('matters/'.length).replace(/\.md$/i, '');
        const key = foldSegment(raw);
        if (!ids.has(key)) ids.set(key, raw);
      }
    }
  }
  const out: MatterKernelPolicy[] = [];
  for (const matterId of ids.values()) {
    try {
      out.push(
        readMatterPolicyBridge({
          workspace: opts.workspace,
          matterId,
          db: opts.db,
          workspaceLocality: opts.workspaceLocality,
        }),
      );
    } catch {
      /* skip malformed matter id */
    }
  }
  return out.sort((a, b) => a.matterId.localeCompare(b.matterId));
}
