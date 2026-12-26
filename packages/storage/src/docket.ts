import type { WorkspaceStore } from './workspace';
import { isTopLevelLedgerPath, readLedgerAtPath } from './ledger';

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
  const excludedFolded = new Set<string>();
  for (const ex of opts.excludeMatterIds ?? []) {
    excludedFolded.add(ex.normalize('NFKC').toLowerCase());
  }

  const pushDatedEntry = (entry: {
    matterPath: string;
    matterId: string;
    date: string;
    action: string;
    type: string;
    source?: string;
  }) => {
    const targetDay = parseIsoDay(entry.date);
    if (targetDay === null) {
      malformed.push({ ...entry, status: 'malformed' });
      return;
    }
    const daysUntil = targetDay - todayDay;
    if (daysUntil < 0) {
      overdue.push({ ...entry, status: 'overdue', daysUntil });
    } else if (daysUntil <= windowDays) {
      dueSoon.push({ ...entry, status: 'due_soon', daysUntil });
    } else {
      upcoming.push({ ...entry, status: 'upcoming', daysUntil });
    }
  };

  for (const file of workspace.walkFiles('matters', (p, reason) => skipped.push({ path: p, reason }))) {
    const { matterId } = workspace.classifyPath(file.path);
    const id = matterId ?? file.path;
    if (excludedFolded.has(id.normalize('NFKC').toLowerCase())) continue;

    // 1. Executed Contract & Obligation Ledger (ONLY top-level `matters/<id>/obligations.json` — M6, M7, H1)
    if (isTopLevelLedgerPath(file.path)) {
      const rawMatterId = file.path.split('/')[1]!;
      if (excludedFolded.has(rawMatterId.normalize('NFKC').toLowerCase())) continue;
      const { ledger, parseError } = readLedgerAtPath(workspace, file.path);
      if (parseError) {
        malformed.push({
          matterPath: file.path,
          matterId: rawMatterId,
          date: '',
          action: parseError,
          type: 'ledger',
          status: 'malformed',
        });
        continue;
      }
      for (const contract of ledger.contracts) {
        // H1: Count ALL renewal obligations (open, completed, OR waived) as covered so completing/waiving
        // a renewal obligation never resurrects a duplicate auto-generated alert!
        const coveredRenewalDates = new Set<string>();
        const coveredExpirationDates = new Set<string>();
        for (const ob of contract.obligations) {
          if (ob.dueDate && ob.category === 'renewal') coveredRenewalDates.add(ob.dueDate);
          if (ob.dueDate && contract.expirationDate && ob.dueDate === contract.expirationDate) {
            coveredExpirationDates.add(ob.dueDate);
          }
          if (ob.status !== 'open' || !ob.dueDate) continue;
          pushDatedEntry({
            matterPath: file.path,
            matterId: rawMatterId,
            date: ob.dueDate,
            action: `${contract.title}: ${ob.description}`,
            type: ob.category,
            source: contract.counterparty,
          });
        }
        // H1: Only generate synthetic renewal/expiration alerts while contract is `active`!
        if (contract.status !== 'active') continue;
        if (
          contract.autoRenew &&
          contract.renewalNoticeDeadline &&
          !coveredRenewalDates.has(contract.renewalNoticeDeadline)
        ) {
          pushDatedEntry({
            matterPath: file.path,
            matterId: rawMatterId,
            date: contract.renewalNoticeDeadline,
            action: `${contract.title}: Auto-renewal opt-out notice deadline (${contract.renewalNoticeDays ?? 'notice'} days before expiration)`,
            type: 'renewal',
            source: contract.counterparty,
          });
        }
        if (contract.expirationDate && !coveredExpirationDates.has(contract.expirationDate)) {
          pushDatedEntry({
            matterPath: file.path,
            matterId: rawMatterId,
            date: contract.expirationDate,
            action: `${contract.title}: Agreement expiration date${contract.autoRenew ? ' (auto-renews)' : ''}`,
            type: 'expiration',
            source: contract.counterparty,
          });
        }
      }
      continue;
    }

    // 2. Markdown frontmatter deadlines (`matters/<id>/matter.md` etc.)
    if (!file.path.endsWith('.md')) continue;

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
      pushDatedEntry({ matterPath: file.path, matterId: id, ...item });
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
