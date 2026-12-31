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

function findMatterMarkdownPaths(workspace: WorkspaceStore, matterId: string): string[] {
  const folded = foldSegment(matterId);
  const paths: string[] = [];
  for (const entry of workspace.list('matters')) {
    const entryId = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
    if (entryId !== folded) continue;
    if (entry.kind === 'dir' && workspace.exists(`${entry.path}/matter.md`)) {
      paths.push(`${entry.path}/matter.md`);
    } else if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
      paths.push(entry.path);
    }
  }
  return paths;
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
 * Reads ALL matching live policy files (`matters/<id>/matter.md` AND single-file
 * `matters/<id>.md`) and optionally reconciles against `StateDb` + workspace locality floor.
 * Stricter locality and interactionMode ALWAYS win across all sources; unreadable files
 * fail closed to `local_only`/`advisory`; unknown matters fail closed unless `allowMissing`
 * is explicitly enabled.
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
  const mdPaths = findMatterMarkdownPaths(opts.workspace, matterId);

  if (mdPaths.length === 0 && !dbRecord) {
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
  let hasExplicitTitle = false;
  let counterparty: string | null = null;
  const privilegeTagSet = new Set<string>();
  const conflictWallSet = new Set<string>();
  let legalHold = false;

  if (dbRecord) {
    locality = stricterLocality(locality, dbRecord.locality);
    interactionMode = stricterMode(interactionMode, dbRecord.interactionMode);
    stage = dbRecord.stage;
    title = dbRecord.title;
    counterparty = dbRecord.counterparty;
  }

  for (const mdPath of mdPaths) {
    let text: string;
    try {
      text = opts.workspace.readText(mdPath);
    } catch {
      // Unreadable policy file fails closed to strictest locality and advisory mode.
      locality = 'local_only';
      interactionMode = 'advisory';
      continue;
    }

    const { frontmatter, body } = parseFrontmatter(text);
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
      if (!hasExplicitTitle) {
        title = frontmatter['title'].trim();
        hasExplicitTitle = true;
      }
    } else if (!dbRecord && !hasExplicitTitle) {
      title = deriveTitle(mdPath, body, matterId);
    }

    if (typeof frontmatter['counterparty'] === 'string' && frontmatter['counterparty'].trim() && !counterparty) {
      counterparty = frontmatter['counterparty'].trim();
    }

    for (const tag of parseStringList(
      frontmatter['privilege_tags'] ?? frontmatter['privilegeTags'] ?? frontmatter['privilege'],
    )) {
      privilegeTagSet.add(tag);
    }
    for (const wall of parseStringList(
      frontmatter['conflict_walls'] ?? frontmatter['conflictWalls'] ?? frontmatter['ethical_walls'],
    )) {
      conflictWallSet.add(wall);
    }
    if (parseBooleanFlag(frontmatter['legal_hold'] ?? frontmatter['legalHold'])) {
      legalHold = true;
    }
  }

  const primaryMdPath = mdPaths[0];
  const source: MatterKernelPolicy['source'] =
    mdPaths.length > 0 && dbRecord ? 'merged' : mdPaths.length > 0 ? 'matter_md' : 'db';

  return MatterKernelPolicy.parse({
    matterId: dbRecord?.id ?? matterId,
    title,
    stage,
    locality,
    interactionMode,
    counterparty,
    privilegeTags: [...privilegeTagSet],
    conflictWalls: [...conflictWallSet],
    legalHold,
    source,
    ...(primaryMdPath ? { matterPath: primaryMdPath } : {}),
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
