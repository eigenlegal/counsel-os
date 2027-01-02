import type {
  TabularCell,
  TabularColumn,
  TabularReviewTable,
  TabularRow,
} from '@counsel-os/contracts';

export type TabularStatusFilter =
  | 'all'
  | 'grounded'
  | 'needs_review'
  | 'flagged'
  | 'not_found'
  | 'reviewed';

export interface TabularCounts {
  totalCells: number;
  grounded: number;
  needsReview: number;
  flagged: number;
  notFound: number;
  reviewed: number;
  pending: number;
  running: number;
}

/** Computes live aggregate status counts across all visible columns and rows of a table. */
export function computeTabularCounts(table: TabularReviewTable | null): TabularCounts {
  const counts: TabularCounts = {
    totalCells: 0,
    grounded: 0,
    needsReview: 0,
    flagged: 0,
    notFound: 0,
    reviewed: 0,
    pending: 0,
    running: 0,
  };
  if (!table) return counts;
  for (const row of table.rows) {
    for (const col of table.columns) {
      counts.totalCells += 1;
      const cell = row.cells[col.id];
      const v = cell?.verificationStatus ?? 'pending';
      if (v === 'green') counts.grounded += 1;
      else if (v === 'needs_review' || v === 'error') counts.needsReview += 1;
      else if (v === 'not_found') counts.notFound += 1;
      else if (v === 'running') counts.running += 1;
      else counts.pending += 1;

      if (cell?.reviewStatus === 'flagged') counts.flagged += 1;
      else if (cell?.reviewStatus === 'reviewed') counts.reviewed += 1;
    }
  }
  return counts;
}

/** True when `cell` matches the active status filter. */
export function cellMatchesTabularFilter(
  cell: TabularCell | undefined,
  filter: TabularStatusFilter,
): boolean {
  if (filter === 'all') return true;
  const v = cell?.verificationStatus ?? 'pending';
  const r = cell?.reviewStatus ?? 'unreviewed';
  switch (filter) {
    case 'grounded':
      return v === 'green';
    case 'needs_review':
      return v === 'needs_review' || v === 'error';
    case 'flagged':
      return r === 'flagged';
    case 'not_found':
      return v === 'not_found';
    case 'reviewed':
      return r === 'reviewed';
    default:
      return true;
  }
}

/** Filters rows to those containing at least one cell matching `filter` (and optional search query). */
export function filterTabularRows(
  rows: readonly TabularRow[],
  columns: readonly TabularColumn[],
  filter: TabularStatusFilter,
  searchQuery = '',
): TabularRow[] {
  const q = searchQuery.trim().toLowerCase();
  return rows.filter(row => {
    if (q) {
      const labelMatch =
        row.docLabel.toLowerCase().includes(q) || row.docPath.toLowerCase().includes(q);
      const cellMatch = columns.some(col => {
        const cell = row.cells[col.id];
        if (!cell) return false;
        if (cell.value && cell.value.toLowerCase().includes(q)) return true;
        return cell.citations.some(c => c.quote.toLowerCase().includes(q));
      });
      if (!labelMatch && !cellMatch) return false;
    }
    if (filter === 'all') return true;
    return columns.some(col => cellMatchesTabularFilter(row.cells[col.id], filter));
  });
}

/** Pure immutable column reorder helper (swaps column at `index` with `index + delta`). */
export function reorderTabularColumns(
  columns: readonly TabularColumn[],
  index: number,
  delta: -1 | 1,
): TabularColumn[] {
  const target = index + delta;
  if (index < 0 || index >= columns.length || target < 0 || target >= columns.length) {
    return [...columns];
  }
  const next = [...columns];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return next;
}
