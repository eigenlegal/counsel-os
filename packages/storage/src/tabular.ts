import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename, extname } from 'node:path';
import {
  findTabularPreset,
  TABULAR_SUPPORTED_EXTENSIONS,
  TabularCell,
  TabularColumn,
  TabularId,
  TabularReviewTable,
  TabularRow,
  type TabularTableSummary,
} from '@counsel-os/contracts';
import { foldSegment, type WorkspaceStore } from './workspace';

const TABLES_SUBDIR = 'tables';

/** Per-table FIFO async mutex keyed by workspace root + matterId + tableId. */
const tabularTableLocks = new Map<string, Promise<unknown>>();

function assertSafeMatterId(matterId: string): string {
  const parsed = TabularId.parse(matterId);
  return parsed;
}

function assertSafeTableId(tableId: string): string {
  const parsed = TabularId.parse(tableId);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(parsed)) {
    throw new Error(`Invalid table id: "${tableId}"`);
  }
  return parsed;
}

/**
 * Serializes all read-modify-write and delete operations for a single tabular review table
 * so concurrent extraction workers, review sign-offs, schema updates, and deletes never clobber
 * each other.
 */
export async function withTabularTableLock<T>(
  workspace: WorkspaceStore,
  matterId: string,
  tableId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = `${workspace.root}::${foldSegment(assertSafeMatterId(matterId))}::${foldSegment(assertSafeTableId(tableId))}`;
  const prev = tabularTableLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = prev.then(
    () => current,
    () => current,
  );
  tabularTableLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (tabularTableLocks.get(key) === tail) {
      tabularTableLocks.delete(key);
    }
  }
}

function slugifyId(raw: string, fallbackPrefix: string): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
}

export function tabularDirForMatter(matterId: string): string {
  return `matters/${assertSafeMatterId(matterId)}/${TABLES_SUBDIR}`;
}

export function tabularPathForTable(matterId: string, tableId: string): string {
  return `${tabularDirForMatter(matterId)}/${assertSafeTableId(tableId)}.json`;
}

/** True when `relPath` is an internal tabular review table JSON file (`matters/<id>/tables/<id>.json`). */
export function isTabularReviewFilePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const parts = normalized.split('/');
  return parts[0] === 'matters' && parts.length === 4 && parts[2] === TABLES_SUBDIR && parts[3]!.endsWith('.json');
}

/**
 * Validates that a selected document path belongs strictly to `matterId`, exists on disk,
 * is not an internal metadata file (`matter.md`, `obligations.json`, `provenance.json`, `tables/*`, `kernel/*`),
 * and has a supported extension (`.docx`, `.pdf`, `.md`, `.txt`).
 */
export function validateMatterDocumentPath(
  workspace: WorkspaceStore,
  matterId: string,
  rawDocPath: string,
): { normalized: string; docLabel: string; docExt: string } {
  const safeMatter = assertSafeMatterId(matterId);
  const { normalized } = workspace.resolveSafe(rawDocPath);
  const classified = workspace.classifyPath(normalized);
  if (classified.kind !== 'matter' || classified.matterId !== foldSegment(safeMatter)) {
    throw new Error(`Document "${rawDocPath}" does not belong to matter "${safeMatter}".`);
  }
  const lower = normalized.toLowerCase();
  if (
    lower.endsWith('/matter.md') ||
    lower.endsWith('/obligations.json') ||
    lower.endsWith('/provenance.json') ||
    lower.includes('/tables/') ||
    lower.includes('/kernel/')
  ) {
    throw new Error(`Internal metadata file cannot be added as a review row: "${normalized}".`);
  }
  const ext = extname(normalized).slice(1).toLowerCase();
  if (!TABULAR_SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported document format ".${ext || '(none)'}" for "${normalized}". Supported: .docx, .pdf, .md, .txt.`,
    );
  }
  if (!workspace.exists(normalized)) {
    throw new Error(`Document not found in matter: "${normalized}".`);
  }
  return {
    normalized,
    docLabel: basename(normalized),
    docExt: ext,
  };
}

function normalizeColumns(columns: readonly Partial<TabularColumn>[]): TabularColumn[] {
  const seen = new Set<string>();
  const out: TabularColumn[] = [];
  for (const col of columns) {
    const label = (col.label ?? '').trim();
    const prompt = (col.prompt ?? '').trim();
    if (!label || !prompt) continue;
    let id = col.id?.trim() ? col.id.trim() : slugifyId(label, 'col');
    let suffix = 2;
    while (seen.has(id)) {
      id = `${slugifyId(label, 'col')}-${suffix++}`;
    }
    seen.add(id);
    out.push(
      TabularColumn.parse({
        id,
        label,
        prompt,
        outputFormat: col.outputFormat ?? 'short_text',
        ...(col.presetKey ? { presetKey: col.presetKey } : {}),
      }),
    );
  }
  return out;
}

function buildPendingCells(
  columns: readonly TabularColumn[],
  existing?: Record<string, TabularCell>,
): Record<string, TabularCell> {
  const cells: Record<string, TabularCell> = {};
  for (const col of columns) {
    const prev = existing?.[col.id];
    if (prev) {
      cells[col.id] = prev;
    } else {
      cells[col.id] = TabularCell.parse({
        columnId: col.id,
        value: null,
        verificationStatus: 'pending',
        confidence: null,
        citations: [],
        reviewStatus: 'unreviewed',
      });
    }
  }
  return cells;
}

function computeSummary(table: TabularReviewTable): TabularTableSummary {
  let greenCount = 0;
  let needsReviewCount = 0;
  let notFoundCount = 0;
  let flaggedCount = 0;
  let reviewedCount = 0;
  const colIds = new Set(table.columns.map(c => c.id));
  for (const row of table.rows) {
    for (const [colId, cell] of Object.entries(row.cells)) {
      if (!colIds.has(colId)) continue;
      if (cell.verificationStatus === 'green') greenCount += 1;
      else if (cell.verificationStatus === 'needs_review' || cell.verificationStatus === 'error') {
        needsReviewCount += 1;
      } else if (cell.verificationStatus === 'not_found') {
        notFoundCount += 1;
      }
      if (cell.reviewStatus === 'flagged') flaggedCount += 1;
      else if (cell.reviewStatus === 'reviewed') reviewedCount += 1;
    }
  }
  return {
    id: table.id,
    matterId: table.matterId,
    title: table.title,
    ...(table.presetId ? { presetId: table.presetId } : {}),
    rowCount: table.rows.length,
    columnCount: table.columns.length,
    greenCount,
    needsReviewCount,
    notFoundCount,
    flaggedCount,
    reviewedCount,
    updatedAt: table.updatedAt,
    ...(table.lastRunAt ? { lastRunAt: table.lastRunAt } : {}),
  };
}

/** Reads and parses a single persisted tabular review table from `matters/<matterId>/tables/<tableId>.json`. */
export function readMatterTable(
  workspace: WorkspaceStore,
  matterId: string,
  tableId: string,
): TabularReviewTable | null {
  const path = tabularPathForTable(matterId, tableId);
  if (!workspace.exists(path)) return null;
  const raw = workspace.readText(path);
  const parsed = TabularReviewTable.parse(JSON.parse(raw));
  return parsed;
}

/** Lists all valid persisted tabular review tables for a matter, sorted newest-updated first. */
export function listMatterTables(workspace: WorkspaceStore, matterId: string): TabularTableSummary[] {
  const dir = tabularDirForMatter(matterId);
  if (!workspace.exists(dir)) return [];
  const entries = workspace.list(dir);
  const summaries: TabularTableSummary[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.path.toLowerCase().endsWith('.json')) continue;
    try {
      const parsed = TabularReviewTable.parse(JSON.parse(workspace.readText(entry.path)));
      summaries.push(computeSummary(parsed));
    } catch {
      /* skip corrupt/non-table json files cleanly */
    }
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Persists a tabular review table atomically to `matters/<matterId>/tables/<tableId>.json`. */
export function saveMatterTable(
  workspace: WorkspaceStore,
  table: TabularReviewTable,
): { table: TabularReviewTable; path: string } {
  const validated = TabularReviewTable.parse({
    ...table,
    updatedAt: new Date().toISOString(),
  });
  const path = tabularPathForTable(validated.matterId, validated.id);
  workspace.writeText(path, `${JSON.stringify(validated, null, 2)}\n`);
  return { table: validated, path };
}

/** Deletes a persisted tabular review table file from disk. Returns true if deleted. */
export function deleteMatterTable(
  workspace: WorkspaceStore,
  matterId: string,
  tableId: string,
): boolean {
  const path = tabularPathForTable(matterId, tableId);
  if (!workspace.exists(path)) return false;
  const { abs } = workspace.resolveSafe(path);
  rmSync(abs, { force: true });
  return true;
}

export interface CreateMatterTableInput {
  matterId: string;
  title: string;
  presetId?: string;
  columns?: Array<{
    id?: string;
    label: string;
    prompt: string;
    outputFormat?: TabularColumn['outputFormat'];
    presetKey?: string;
  }>;
  docPaths: string[];
}

/** Creates and persists a new matter-scoped tabular review table. */
export function createMatterTable(
  workspace: WorkspaceStore,
  input: CreateMatterTableInput,
): { table: TabularReviewTable; path: string } {
  const matterId = assertSafeMatterId(input.matterId);
  const preset = findTabularPreset(input.presetId);
  const rawColumns =
    input.columns && input.columns.length > 0
      ? input.columns
      : preset
        ? preset.columns
        : [];
  const columns = normalizeColumns(rawColumns);
  if (columns.length === 0) {
    throw new Error('At least one column (or valid preset) is required to create a review table.');
  }

  const seenDocs = new Set<string>();
  const rows: TabularRow[] = [];
  for (const rawPath of input.docPaths) {
    const info = validateMatterDocumentPath(workspace, matterId, rawPath);
    if (seenDocs.has(info.normalized)) continue;
    seenDocs.add(info.normalized);
    rows.push(
      TabularRow.parse({
        docPath: info.normalized,
        docLabel: info.docLabel,
        docExt: info.docExt,
        rowReviewStatus: 'unreviewed',
        extractionNotes: [],
        cells: buildPendingCells(columns),
      }),
    );
  }

  const now = new Date().toISOString();
  const baseSlug = slugifyId(input.title, 'table');
  let tableId = baseSlug;
  if (workspace.exists(tabularPathForTable(matterId, tableId))) {
    tableId = `${baseSlug}-${randomUUID().slice(0, 6)}`;
  }

  const table = TabularReviewTable.parse({
    schemaVersion: 1,
    id: tableId,
    matterId,
    title: input.title.trim(),
    ...(preset ? { presetId: preset.id } : {}),
    createdAt: now,
    updatedAt: now,
    columns,
    rows,
  });

  return saveMatterTable(workspace, table);
}

export interface UpdateMatterTablePatch {
  title?: string;
  columns?: Array<{
    id?: string;
    label: string;
    prompt: string;
    outputFormat?: TabularColumn['outputFormat'];
    presetKey?: string;
  }>;
  docPaths?: string[];
}

/**
 * Updates a table's title, columns (add/remove/reorder/edit), and/or selected document rows.
 * Preserves existing extracted cells for unchanged `(docPath, columnId)` pairs; if a column's
 * prompt text changed, marks that column's cells back to `pending` so the user knows to re-run it.
 */
export function updateMatterTable(
  workspace: WorkspaceStore,
  matterId: string,
  tableId: string,
  patch: UpdateMatterTablePatch,
): { table: TabularReviewTable; path: string } {
  const existing = readMatterTable(workspace, matterId, tableId);
  if (!existing) {
    throw new Error(`Tabular review table not found: "${tableId}"`);
  }

  const prevColsById = new Map(existing.columns.map(c => [c.id, c]));
  const nextColumns = patch.columns ? normalizeColumns(patch.columns) : existing.columns;
  const changedPromptColIds = new Set<string>();
  const addedColIds = new Set<string>();
  for (const col of nextColumns) {
    const prev = prevColsById.get(col.id);
    if (!prev) {
      addedColIds.add(col.id);
    } else if (prev.prompt !== col.prompt || prev.outputFormat !== col.outputFormat) {
      changedPromptColIds.add(col.id);
    }
  }
  const shouldInvalidateRowReview = changedPromptColIds.size > 0 || addedColIds.size > 0;

  const prevRowsByPath = new Map(existing.rows.map(r => [r.docPath, r]));
  let nextRows: TabularRow[];

  if (patch.docPaths) {
    const seen = new Set<string>();
    nextRows = [];
    for (const rawPath of patch.docPaths) {
      const info = validateMatterDocumentPath(workspace, matterId, rawPath);
      if (seen.has(info.normalized)) continue;
      seen.add(info.normalized);
      const prevRow = prevRowsByPath.get(info.normalized);
      const cells = buildPendingCells(nextColumns, prevRow?.cells);
      for (const colId of changedPromptColIds) {
        cells[colId] = TabularCell.parse({
          columnId: colId,
          value: null,
          verificationStatus: 'pending',
          confidence: null,
          citations: [],
          reviewStatus: 'unreviewed',
        });
      }
      nextRows.push(
        TabularRow.parse({
          ...(prevRow ?? {
            docPath: info.normalized,
            docLabel: info.docLabel,
            docExt: info.docExt,
            rowReviewStatus: 'unreviewed',
            extractionNotes: [],
          }),
          docPath: info.normalized,
          docLabel: info.docLabel,
          docExt: info.docExt,
          ...(shouldInvalidateRowReview
            ? { rowReviewStatus: 'unreviewed' as const, rowReviewedAt: undefined }
            : {}),
          cells,
        }),
      );
    }
  } else {
    nextRows = existing.rows.map(row => {
      const cells = buildPendingCells(nextColumns, row.cells);
      for (const colId of changedPromptColIds) {
        cells[colId] = TabularCell.parse({
          columnId: colId,
          value: null,
          verificationStatus: 'pending',
          confidence: null,
          citations: [],
          reviewStatus: 'unreviewed',
        });
      }
      return TabularRow.parse({
        ...row,
        ...(shouldInvalidateRowReview
          ? { rowReviewStatus: 'unreviewed' as const, rowReviewedAt: undefined }
          : {}),
        cells,
      });
    });
  }

  const updated = TabularReviewTable.parse({
    ...existing,
    ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
    columns: nextColumns,
    rows: nextRows,
    updatedAt: new Date().toISOString(),
  });
  return saveMatterTable(workspace, updated);
}
