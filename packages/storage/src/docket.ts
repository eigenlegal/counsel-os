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

/**
 * Extracts `deadlines:` list entries from YAML frontmatter of a matter file.
 * Supports multi-line block lists:
 * ```yaml
 * deadlines:
 *   - date: 2026-10-01
 *     action: Renewal notice cutoff
 *     type: renewal
 * ```
 */
export function extractDeadlinesFromFrontmatter(text: string): Array<{ date: string; action: string; type: string; source?: string }> {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return [];
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return [];
  const fm = normalized.slice(4, end).split('\n');
  const results: Array<{ date: string; action: string; type: string; source?: string }> = [];
  let inDeadlines = false;
  let current: Record<string, string> | null = null;

  const flush = () => {
    if (current && (current['date'] || current['action'])) {
      results.push({
        date: (current['date'] ?? '').trim(),
        action: (current['action'] ?? 'Deadline').trim(),
        type: (current['type'] ?? 'general').trim(),
        ...(current['source'] ? { source: current['source'].trim() } : {}),
      });
    }
    current = null;
  };

  for (const line of fm) {
    if (/^deadlines:\s*$/.test(line)) {
      inDeadlines = true;
      continue;
    }
    if (!inDeadlines) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      flush();
      inDeadlines = false;
      continue;
    }
    const itemMatch = /^\s+-\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (itemMatch) {
      flush();
      current = { [itemMatch[1]!]: itemMatch[2]!.trim().replace(/^["']|["']$/g, '') };
      continue;
    }
    const propMatch = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (propMatch && current) {
      current[propMatch[1]!] = propMatch[2]!.trim().replace(/^["']|["']$/g, '');
    }
  }
  flush();
  return results;
}

/**
 * Pure-TS read-only sweep of every matter markdown file for `deadlines:` frontmatter.
 * Malformed dates are surfaced loudly rather than dropped.
 */
export function sweepDocket(
  workspace: WorkspaceStore,
  opts: { asOf?: Date; windowDays?: number } = {},
): DocketReport {
  const now = opts.asOf ?? new Date();
  const asOf = now.toISOString().slice(0, 10);
  const todayDay = parseIsoDay(asOf)!;
  const windowDays = opts.windowDays ?? 60;

  const overdue: DocketEntry[] = [];
  const dueSoon: DocketEntry[] = [];
  const upcoming: DocketEntry[] = [];
  const malformed: DocketEntry[] = [];

  for (const file of workspace.walkFiles('matters')) {
    if (!file.path.endsWith('.md')) continue;
    const content = workspace.readText(file.path);
    const { matterId } = workspace.classifyPath(file.path);
    const items = extractDeadlinesFromFrontmatter(content);
    for (const item of items) {
      const targetDay = parseIsoDay(item.date);
      if (targetDay === null) {
        malformed.push({
          matterPath: file.path,
          matterId: matterId ?? file.path,
          ...item,
          status: 'malformed',
        });
        continue;
      }
      const daysUntil = targetDay - todayDay;
      if (daysUntil < 0) {
        overdue.push({ matterPath: file.path, matterId: matterId ?? file.path, ...item, status: 'overdue', daysUntil });
      } else if (daysUntil <= windowDays) {
        dueSoon.push({ matterPath: file.path, matterId: matterId ?? file.path, ...item, status: 'due_soon', daysUntil });
      } else {
        upcoming.push({ matterPath: file.path, matterId: matterId ?? file.path, ...item, status: 'upcoming', daysUntil });
      }
    }
  }

  const byDays = (a: DocketEntry, b: DocketEntry) => (a.daysUntil ?? 0) - (b.daysUntil ?? 0);
  overdue.sort(byDays);
  dueSoon.sort(byDays);
  upcoming.sort(byDays);

  return { asOf, windowDays, overdue, dueSoon, upcoming, malformed };
}
