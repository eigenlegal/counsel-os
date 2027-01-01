import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { InteractionMode, MatterLocality, MatterPolicy } from '@counsel-os/contracts';
import {
  StateDb,
  WorkspaceStore,
  foldSegment,
  parseDocumentPrivacyPolicy,
  parseFrontmatter,
  stricterLocality,
  stricterMode,
} from '@counsel-os/storage';

/** Strictness order of localities. A higher rank is stricter. */
export const LOCALITY_RANK: Readonly<Record<MatterLocality, number>> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};

export function isStricterLocality(a: MatterLocality, b: MatterLocality): boolean {
  return LOCALITY_RANK[a] > LOCALITY_RANK[b];
}

export function localityLabel(locality: MatterLocality): string {
  return locality === 'local_only' ? 'Local Only' : locality === 'enterprise_only' ? 'Enterprise Cloud Only' : 'Standard';
}

/** Every `matter.md` / `<id>.md` policy file on disk, with its folded matter id. */
function listMatterPolicyFiles(workspace: WorkspaceStore): Array<{ matterId: string; mdPath: string }> {
  const files: Array<{ matterId: string; mdPath: string }> = [];
  if (!workspace.exists('matters')) return files;
  for (const entry of workspace.list('matters')) {
    const matterId = foldSegment(entry.path.slice('matters/'.length).replace(/\.md$/i, ''));
    if (entry.kind === 'dir' && workspace.exists(`${entry.path}/matter.md`)) {
      files.push({ matterId, mdPath: `${entry.path}/matter.md` });
    } else if (entry.kind === 'file' && entry.path.toLowerCase().endsWith('.md')) {
      files.push({ matterId, mdPath: entry.path });
    }
  }
  return files;
}

/**
 * Resolves the effective locality of ANY matter (folder or single-file, DB or disk)
 * using fresh disk + DB state. Unknown matters, unreadable policy files, and policy
 * values that are not valid all fail closed (H1).
 */
export function resolveMatterPolicyLive(
  db: StateDb,
  workspace: WorkspaceStore,
  matterId: string,
  workspaceDefault: MatterLocality = 'standard',
): MatterPolicy {
  const folded = foldSegment(matterId);
  const dbRow = db.getMatter(folded);
  let locality: MatterLocality | null = dbRow ? stricterLocality(dbRow.locality, workspaceDefault) : null;
  let interactionMode: InteractionMode = dbRow?.interactionMode ?? 'working';
  const warnings: string[] = [];

  for (const { matterId: diskId, mdPath } of listMatterPolicyFiles(workspace)) {
    if (diskId !== folded) continue;
    try {
      const disk = parseDocumentPrivacyPolicy(workspace.readText(mdPath));
      const diskLoc = stricterLocality(disk.locality ?? workspaceDefault, workspaceDefault);
      locality = locality === null ? diskLoc : stricterLocality(locality, diskLoc);
      if (disk.interactionMode) interactionMode = stricterMode(interactionMode, disk.interactionMode);
      warnings.push(...disk.warnings.map(w => `${mdPath}: ${w}`));
    } catch {
      // Unreadable policy fails closed to local_only.
      locality = 'local_only';
      warnings.push(`${mdPath}: the file cannot be read. The matter is treated as Local Only.`);
    }
  }

  if (locality === null) {
    // Unknown matter not in DB and without a readable policy file -> fail closed (H1).
    return { locality: 'local_only', interactionMode: 'advisory', source: 'matter', matterId: folded };
  }

  return {
    locality,
    interactionMode,
    source: 'matter',
    matterId: folded,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface ResolvedDocumentPolicy {
  locality: MatterLocality;
  warnings: string[];
}

/** Declared locality of a workspace markdown file, or `null` when it declares none. */
export function parseDocLocalityFromFrontmatter(text: string): MatterLocality | null {
  return parseDocumentPrivacyPolicy(text).locality;
}

/**
 * Resolves the live strictest locality and any policy warnings for any path under `practice/`
 * (`practice/practice.md`, `practice/library/*`, `practice/authorities/*`). Combines:
 * 1. `workspaceDefault`
 * 2. `practice/practice.md` frontmatter (so marking Your Practice Local Only protects all practice files)
 * 3. The specific file's own frontmatter (so individual `practice/library/*.md` files can be Local Only
 *    even when `practice/practice.md` is Standard).
 * Fails closed to `local_only` if an existing file cannot be read cleanly.
 */
export function resolvePracticePathPolicy(
  workspace: WorkspaceStore,
  relPath: string,
  workspaceDefault: MatterLocality = 'standard',
): ResolvedDocumentPolicy {
  let loc: MatterLocality = workspaceDefault;
  const warnings: string[] = [];
  const { normalized, abs } = workspace.resolveSafe(relPath);

  if (workspace.exists('practice/practice.md')) {
    try {
      const parsed = parseDocumentPrivacyPolicy(workspace.readText('practice/practice.md'));
      if (parsed.locality) loc = stricterLocality(loc, parsed.locality);
      warnings.push(...parsed.warnings.map(w => `practice/practice.md: ${w}`));
    } catch {
      return {
        locality: 'local_only',
        warnings: [...warnings, 'practice/practice.md: the file cannot be read. The file is treated as Local Only.'],
      };
    }
  }

  const folded = normalized.normalize('NFKC').toLowerCase();
  if (folded !== 'practice/practice.md' && workspace.exists(normalized)) {
    try {
      if (statSync(abs).isFile() && WorkspaceStore.isTextFile(normalized)) {
        const parsed = parseDocumentPrivacyPolicy(workspace.readText(normalized));
        if (parsed.locality) loc = stricterLocality(loc, parsed.locality);
        warnings.push(...parsed.warnings.map(w => `${normalized}: ${w}`));
      }
    } catch {
      return {
        locality: 'local_only',
        warnings: [...warnings, `${normalized}: the file cannot be read. The file is treated as Local Only.`],
      };
    }
  }

  return { locality: loc, warnings };
}

/** Resolves the live strictest locality for any path under `practice/`. See {@link resolvePracticePathPolicy}. */
export function resolvePracticePathLocality(
  workspace: WorkspaceStore,
  relPath: string,
  workspaceDefault: MatterLocality = 'standard',
): MatterLocality {
  return resolvePracticePathPolicy(workspace, relPath, workspaceDefault).locality;
}

/** Workspace-relative dossier path for a counterparty name. */
export function counterpartyDossierPath(name: string): string {
  return `counterparties/${counterpartySlugs(name)[0]}.md`;
}

/** Every slug a counterparty name can have on disk. The first one is the canonical file name. */
function counterpartySlugs(name: string): string[] {
  const trimmed = name.trim();
  const ascii = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (ascii) return [ascii.slice(0, 64), ascii.slice(0, 48)];
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
  return [`entity-${digest}`, `cp-${digest}`];
}

export type CounterpartyLocalityResolver = (relPath: string, text?: string) => MatterLocality;
export type CounterpartyPolicyResolver = (relPath: string, text?: string) => ResolvedDocumentPolicy;

/**
 * Builds a resolver for the live strictest locality and policy warnings of counterparty dossiers. It combines:
 * 1. `workspaceLocality`
 * 2. Dossier frontmatter (`stays_local: true` / `locality: ...`)
 * 3. Live locality of EVERY matter (on disk or in SQLite) linked to that counterparty (C1).
 * Fails closed to `local_only` when the dossier or a linked matter cannot be read.
 *
 * The matter scan runs one time per resolver, so a directory listing does not read each matter for each
 * dossier. Do not keep a resolver: build a new one for each tool call, so policy edits apply at once.
 */
export function createCounterpartyPolicyResolver(
  workspace: WorkspaceStore,
  db: StateDb | undefined,
  workspaceLocality: MatterLocality = 'standard',
): CounterpartyPolicyResolver {
  let linked: Map<string, MatterLocality> | null = null;

  const scanLinkedMatters = (): Map<string, MatterLocality> => {
    const bySlug = new Map<string, MatterLocality>();
    const link = (name: unknown, locality: MatterLocality) => {
      if (typeof name !== 'string' || !name.trim()) return;
      for (const slug of counterpartySlugs(name)) {
        bySlug.set(slug, stricterLocality(bySlug.get(slug) ?? workspaceLocality, locality));
      }
    };
    if (db) {
      for (const m of db.listMatters()) {
        if (m.counterparty) link(m.counterparty, resolveMatterPolicyLive(db, workspace, m.id, workspaceLocality).locality);
      }
    }
    // Also scan disk: covers new or single-file matters that are not in SQLite yet.
    for (const { matterId, mdPath } of listMatterPolicyFiles(workspace)) {
      try {
        const text = workspace.readText(mdPath);
        const name = parseFrontmatter(text).frontmatter['counterparty'];
        if (typeof name !== 'string' || !name.trim()) continue;
        link(
          name,
          db
            ? resolveMatterPolicyLive(db, workspace, matterId, workspaceLocality).locality
            : (parseDocLocalityFromFrontmatter(text) ?? workspaceLocality),
        );
      } catch {
        // The file cannot be read, so its counterparty is not known. It can be any dossier.
        bySlug.set('*', 'local_only');
      }
    }
    return bySlug;
  };

  return (relPath, textOverride) => {
    let loc = workspaceLocality;
    const warnings: string[] = [];
    const { normalized } = workspace.resolveSafe(relPath);
    const names = normalized
      .split('/')
      .slice(1)
      .map(segment => segment.replace(/\.(?:md|txt)$/i, ''));
    try {
      const text =
        textOverride ??
        (workspace.exists(relPath) && WorkspaceStore.isTextFile(relPath) ? workspace.readText(relPath) : null);
      if (text !== null) {
        const parsed = parseDocumentPrivacyPolicy(text);
        loc = stricterLocality(loc, parsed.locality ?? 'standard');
        warnings.push(...parsed.warnings.map(w => `${normalized}: ${w}`));
        const heading = /^#\s+(.+)$/m.exec(text)?.[1];
        if (heading) names.push(heading);
      }
    } catch {
      return {
        locality: 'local_only',
        warnings: [`${normalized}: the file cannot be read. The file is treated as Local Only.`],
      };
    }
    linked ??= scanLinkedMatters();
    loc = stricterLocality(loc, linked.get('*') ?? 'standard');
    for (const name of names) {
      for (const slug of [foldSegment(name), ...counterpartySlugs(name)]) {
        loc = stricterLocality(loc, linked.get(slug) ?? 'standard');
      }
    }
    return { locality: loc, warnings };
  };
}

/** Builds a locality-only resolver for counterparty dossiers. See {@link createCounterpartyPolicyResolver}. */
export function createCounterpartyLocalityResolver(
  workspace: WorkspaceStore,
  db: StateDb | undefined,
  workspaceLocality: MatterLocality = 'standard',
): CounterpartyLocalityResolver {
  const resolve = createCounterpartyPolicyResolver(workspace, db, workspaceLocality);
  return (relPath, textOverride) => resolve(relPath, textOverride).locality;
}

/** Resolves the live strictest locality and policy warnings of one dossier. See {@link createCounterpartyPolicyResolver}. */
export function resolveCounterpartyPolicy(
  workspace: WorkspaceStore,
  db: StateDb | undefined,
  relPath: string,
  workspaceLocality: MatterLocality = 'standard',
): ResolvedDocumentPolicy {
  return createCounterpartyPolicyResolver(workspace, db, workspaceLocality)(relPath);
}

/** Resolves the live strictest locality of one dossier. See {@link createCounterpartyPolicyResolver}. */
export function resolveCounterpartyLocality(
  workspace: WorkspaceStore,
  db: StateDb | undefined,
  relPath: string,
  workspaceLocality: MatterLocality = 'standard',
): MatterLocality {
  return resolveCounterpartyPolicy(workspace, db, relPath, workspaceLocality).locality;
}

/**
 * Resolves the live locality of one source file referenced by a benchmark case.
 * A deleted or renamed practice/counterparty file, or any path outside known folders,
 * fails closed to `local_only`, just as a deleted matter does.
 */
export function resolveSourcePathLocality(
  workspace: WorkspaceStore,
  db: StateDb,
  path: string,
  wsLocality: MatterLocality,
): MatterLocality {
  try {
    const { normalized } = workspace.resolveSafe(path);
    const { kind, matterId } = workspace.classifyPath(normalized);
    if (kind === 'matter' && matterId) return resolveMatterPolicyLive(db, workspace, matterId, wsLocality).locality;
    if (!workspace.exists(normalized)) return 'local_only';
    if (kind === 'practice') return resolvePracticePathLocality(workspace, normalized, wsLocality);
    if (kind === 'counterparty') return resolveCounterpartyLocality(workspace, db, normalized, wsLocality);
  } catch {
    /* fail closed below */
  }
  return 'local_only';
}
