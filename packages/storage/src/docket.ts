import type { WorkspaceStore } from './workspace';

export interface DocketEntry {
  matterPath: string;
  matterId: string;
  date: string;
  action: string;
  type: string;
  source?: string;
  status: 'overdue' | 'due_soon' | 'upcoming' | 'malformed';
  daysUntil?: number;
}

export interface DocketReport {
  asOf: string;
  windowDays: number;
  overdue: DocketEntry[];
  dueSoon: DocketEntry[];
  upcoming: DocketEntry[];
  malformed: DocketEntry[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDay(raw: string): number | null {
  if (!ISO_DATE_RE.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return Math.floor(dt.getTime() / 86_400_000);
}

/** Local calendar date (`YYYY-MM-DD`) so evening deadlines aren't shifted by UTC. */
export function localIsoDate(now: Date = new Date()): string {
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeDateField(val: unknown): string {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  return typeof val === 'string' ? val.trim() : String(val ?? '').trim();
}

/**
 * Extracts `deadlines:` from YAML frontmatter using Bun's YAML parser so
 * unindented lists, inline arrays, and quoted dates all parse accurately.
 * Unreadable `deadlines` frontmatter surfaces a malformed marker rather than
 * silently dropping entries.
 */
export function extractDeadlinesFromFrontmatter(text: string): {
  entries: Array<{ date: string; action: string; type: string; source?: string }>;
  parseError?: string;
} {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { entries: [] };
  const close = normalized.indexOf('\n---\n', 4);
  const closeEof = close === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : -1;
  const end = close !== -1 ? close : closeEof;
  if (end === -1) return { entries: [] };
  const rawYaml = normalized.slice(4, end);

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(rawYaml);
  } catch (err) {
    if (/\bdeadlines\s*:/i.test(rawYaml)) {
      return { entries: [], parseError: `Malformed YAML frontmatter: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { entries: [] };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { entries: [] };
  const fm = parsed as Record<string, unknown>;
  if (!Object.hasOwn(fm, 'deadlines') || fm['deadlines'] === null || fm['deadlines'] === undefined) {
    return { entries: [] };
  }
  const rawDeadlines = fm['deadlines'];
  if (!Array.isArray(rawDeadlines)) {
    return { entries: [], parseError: 'deadlines frontmatter must be a list' };
  }

  const entries: Array<{ date: string; action: string; type: string; source?: string }> = [];
  for (const item of rawDeadlines) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      entries.push({ date: String(item ?? ''), action: 'Malformed deadline entry', type: 'general' });
      continue;
    }
    const rec = item as Record<string, unknown>;
    entries.push({
      date: normalizeDateField(rec['date']),
      action: String(rec['action'] ?? 'Deadline').trim() || 'Deadline',
      type: String(rec['type'] ?? 'general').trim() || 'general',
      ...(rec['source'] ? { source: String(rec['source']).trim() } : {}),
    });
  }
  return { entries };
}

/**
 * Pure-TS read-only sweep of every matter markdown file for `deadlines:` frontmatter.
 * Respects `excludeMatterIds` so cloud runs never read `local_only` matters.
 */
export function sweepDocket(
  workspace: WorkspaceStore,
  opts: { asOf?: Date; asOfDate?: string; windowDays?: number; excludeMatterIds?: ReadonlySet<string> } = {},
): DocketReport {
  const asOf = opts.asOfDate ?? localIsoDate(opts.asOf ?? new Date());
  const todayDay = parseIsoDay(asOf);
  if (todayDay === null) throw new Error(`invalid asOfDate: ${asOf}`);
  const windowDays = opts.windowDays ?? 60;

  const overdue: DocketEntry[] = [];
  const dueSoon: DocketEntry[] = [];
  const upcoming: DocketEntry[] = [];
  const malformed: DocketEntry[] = [];

  const skipped: Array<{ path: string; reason: string }> = [];
  for (const file of workspace.walkFiles('matters', (p, reason) => skipped.push({ path: p, reason }))) {
    if (!file.path.endsWith('.md')) continue;
    const { matterId } = workspace.classifyPath(file.path);
    const id = matterId ?? file.path;
    if (opts.excludeMatterIds?.has(id.normalize('NFKC').toLowerCase())) continue;

    let content: string;
    try {
      content = workspace.readText(file.path);
    } catch {
      continue;
    }

    const { entries, parseError } = extractDeadlinesFromFrontmatter(content);
    if (parseError) {
      malformed.push({
        matterPath: file.path,
        matterId: id,
        date: '',
        action: parseError,
        type: 'frontmatter',
        status: 'malformed',
      });
      continue;
    }

    for (const item of entries) {
      const targetDay = parseIsoDay(item.date);
      if (targetDay === null) {
        malformed.push({
          matterPath: file.path,
          matterId: id,
          ...item,
          status: 'malformed',
        });
        continue;
      }
      const daysUntil = targetDay - todayDay;
      if (daysUntil < 0) {
        overdue.push({ matterPath: file.path, matterId: id, ...item, status: 'overdue', daysUntil });
      } else if (daysUntil <= windowDays) {
        dueSoon.push({ matterPath: file.path, matterId: id, ...item, status: 'due_soon', daysUntil });
      } else {
        upcoming.push({ matterPath: file.path, matterId: id, ...item, status: 'upcoming', daysUntil });
      }
    }
  }

  for (const s of skipped) {
    malformed.push({
      matterPath: s.path,
      matterId: s.path,
      date: '',
      action: `Skipped unreadable path: ${s.reason}`,
      type: 'path',
      status: 'malformed',
    });
  }

  const byDays = (a: DocketEntry, b: DocketEntry) => (a.daysUntil ?? 0) - (b.daysUntil ?? 0);
  overdue.sort(byDays);
  dueSoon.sort(byDays);
  upcoming.sort(byDays);

  return { asOf, windowDays, overdue, dueSoon, upcoming, malformed };
}
