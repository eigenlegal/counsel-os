import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Download,
  ExternalLink as ExternalLinkIcon,
  FileSpreadsheet,
  FileText,
  Flag,
  FolderPlus,
  Loader2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import {
  TABULAR_REVIEW_PRESETS,
  TABULAR_SUPPORTED_EXTENSIONS,
  type MatterLocality,
  type TabularCell,
  type TabularColumn,
  type TabularColumnFormat,
  type TabularReviewStatus,
  type TabularReviewTable,
  type TabularTableSummary,
} from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { Badge, Button, Card, ConfirmDialog } from './ui/primitives';
import {
  cellMatchesTabularFilter,
  computeTabularCounts,
  filterTabularRows,
  reorderTabularColumns,
  type TabularStatusFilter,
} from './tabularView';

export interface MatterFileOption {
  path: string;
  kind: 'file' | 'dir';
}

export interface TabularReviewPanelProps {
  client: CounselClient;
  matterId: string;
  matterTitle: string;
  matterLocality: MatterLocality;
  matterFiles: readonly MatterFileOption[];
  selectedProviderId: string | null;
  matterBlockedByNoAllowedModel: boolean;
  onJumpToPassage: (docPath: string, quote?: string | null, location?: string) => void;
  onUploadClick?: () => void;
  onOpenModelSettings?: () => void;
}

const COLUMN_FORMAT_OPTIONS: Array<{ value: TabularColumnFormat; label: string }> = [
  { value: 'short_text', label: 'Short Text' },
  { value: 'yes_no', label: 'Yes / No + Note' },
  { value: 'date', label: 'Date / Deadline' },
  { value: 'currency', label: 'Amount / Cap' },
  { value: 'list', label: 'List' },
];

function fileExtension(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx === -1 ? '' : path.slice(idx + 1).toLowerCase();
}

function fileBasename(path: string): string {
  return path.split('/').pop() ?? path;
}

function verificationBadgeProps(status: TabularCell['verificationStatus']): {
  tone: 'local' | 'warning' | 'danger' | 'neutral';
  label: string;
} {
  switch (status) {
    case 'green':
      return { tone: 'local', label: 'Grounded' };
    case 'needs_review':
      return { tone: 'warning', label: 'Needs Review' };
    case 'error':
      return { tone: 'danger', label: 'Error' };
    case 'not_found':
      return { tone: 'neutral', label: 'Not Found' };
    case 'running':
      return { tone: 'neutral', label: 'Extracting…' };
    case 'pending':
    default:
      return { tone: 'neutral', label: 'Pending' };
  }
}

export function TabularReviewPanel({
  client,
  matterId,
  matterTitle,
  matterLocality,
  matterFiles,
  selectedProviderId,
  matterBlockedByNoAllowedModel,
  onJumpToPassage,
  onUploadClick,
  onOpenModelSettings,
}: TabularReviewPanelProps) {
  const [summaries, setSummaries] = useState<TabularTableSummary[]>([]);
  const [activeTableId, setActiveTableId] = useState<string | null>(null);
  const [table, setTable] = useState<TabularReviewTable | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Active extraction run state
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runProgress, setRunProgress] = useState<{ completed: number; total: number } | null>(null);

  // Filters & cell selection
  const [statusFilter, setStatusFilter] = useState<TabularStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCellKey, setSelectedCellKey] = useState<{ docPath: string; columnId: string } | null>(null);
  const [reviewNoteDraft, setReviewNoteDraft] = useState('');
  const [savingReview, setSavingReview] = useState(false);

  // Create-table panel state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newPresetId, setNewPresetId] = useState<string>(TABULAR_REVIEW_PRESETS[0]!.id);
  const [selectedCreateDocs, setSelectedCreateDocs] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  // Add / edit column panel state
  const [showAddColumn, setShowAddColumn] = useState(false);
  const [editingColumnId, setEditingColumnId] = useState<string | null>(null);
  const [colLabelDraft, setColLabelDraft] = useState('');
  const [colPromptDraft, setColPromptDraft] = useState('');
  const [colFormatDraft, setColFormatDraft] = useState<TabularColumnFormat>('short_text');

  // Manage rows (documents) panel state
  const [showManageDocs, setShowManageDocs] = useState(false);
  const [manageDocsSelection, setManageDocsSelection] = useState<string[]>([]);

  // Delete confirmation & export busy state
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'xlsx' | null>(null);

  const activeTableIdRef = useRef<string | null>(null);
  activeTableIdRef.current = activeTableId;
  const matterIdRef = useRef(matterId);
  matterIdRef.current = matterId;

  const eligibleMatterDocs = useMemo(() => {
    return matterFiles
      .filter(f => {
        if (f.kind !== 'file') return false;
        const lower = f.path.toLowerCase();
        if (
          lower.endsWith('/matter.md') ||
          lower.endsWith('/obligations.json') ||
          lower.endsWith('/provenance.json') ||
          lower.includes('/tables/') ||
          lower.includes('/kernel/')
        ) {
          return false;
        }
        return TABULAR_SUPPORTED_EXTENSIONS.has(fileExtension(f.path));
      })
      .map(f => ({
        path: f.path,
        label: fileBasename(f.path),
        ext: fileExtension(f.path),
      }));
  }, [matterFiles]);

  const loadTable = useCallback(
    async (targetMatterId: string, targetTableId: string) => {
      try {
        const res = await client.call<{
          table: TabularReviewTable;
          activeRun?: { runId: string; completed: number; total: number } | null;
        }>('tables.get', {
          matterId: targetMatterId,
          tableId: targetTableId,
        });
        if (matterIdRef.current !== targetMatterId) return;
        setTable(res.table);
        setActiveTableId(res.table.id);
        if (res.activeRun?.runId) {
          setActiveRunId(res.activeRun.runId);
          setRunProgress({
            completed: res.activeRun.completed,
            total: res.activeRun.total,
          });
        } else {
          setActiveRunId(null);
          setRunProgress(null);
        }
      } catch (err) {
        if (matterIdRef.current !== targetMatterId) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [client],
  );

  const refreshTables = useCallback(
    async (targetMatterId: string, preferredTableId?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const res = await client.call<{ tables: TabularTableSummary[] }>('tables.list', {
          matterId: targetMatterId,
        });
        if (matterIdRef.current !== targetMatterId) return;
        setSummaries(res.tables);
        const nextId =
          preferredTableId && res.tables.some(t => t.id === preferredTableId)
            ? preferredTableId
            : activeTableIdRef.current && res.tables.some(t => t.id === activeTableIdRef.current)
              ? activeTableIdRef.current
              : res.tables[0]?.id ?? null;

        if (nextId) {
          await loadTable(targetMatterId, nextId);
          setShowCreateForm(false);
        } else {
          setActiveTableId(null);
          setTable(null);
        }
      } catch (err) {
        if (matterIdRef.current !== targetMatterId) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (matterIdRef.current === targetMatterId) setLoading(false);
      }
    },
    [client, loadTable],
  );

  useEffect(() => {
    setSelectedCellKey(null);
    setActiveRunId(null);
    setRunProgress(null);
    setNotice(null);
    setShowManageDocs(false);
    setShowAddColumn(false);
    setEditingColumnId(null);
    void refreshTables(matterId, null);
  }, [matterId, refreshTables]);

  // Keep selected create docs defaulted to all eligible docs when opening the create form
  useEffect(() => {
    if (showCreateForm && selectedCreateDocs.length === 0 && eligibleMatterDocs.length > 0) {
      setSelectedCreateDocs(eligibleMatterDocs.map(d => d.path));
    }
  }, [showCreateForm, eligibleMatterDocs, selectedCreateDocs.length]);

  // Live WebSocket updates for tabular extraction runs
  useEffect(() => {
    return client.onNotification(notif => {
      const payload = notif.payload as Record<string, unknown> | undefined;
      if (!payload || payload['matterId'] !== matterId) return;

      if (notif.event === 'table.started') {
        if (payload['tableId'] === activeTableIdRef.current) {
          setActiveRunId(String(payload['runId'] ?? ''));
          setRunProgress({ completed: 0, total: Number(payload['total'] ?? 0) });
        }
        return;
      }

      if (notif.event === 'table.progress') {
        const tid = String(payload['tableId'] ?? '');
        const summary = payload['summary'] as TabularTableSummary | undefined;
        if (summary) {
          setSummaries(prev => prev.map(s => (s.id === summary.id ? summary : s)));
        }
        if (tid === activeTableIdRef.current) {
          const runId = typeof payload['runId'] === 'string' ? payload['runId'] : '';
          const docPath = String(payload['docPath'] ?? '');
          const columnId = String(payload['columnId'] ?? '');
          const cell = payload['cell'] as TabularCell | undefined;
          if (runId) {
            setActiveRunId(prev => prev ?? runId);
          }
          setRunProgress({
            completed: Number(payload['completed'] ?? 0),
            total: Number(payload['total'] ?? 0),
          });
          if (cell && docPath && columnId) {
            setTable(prev => {
              if (!prev || prev.id !== tid) return prev;
              return {
                ...prev,
                rows: prev.rows.map(r =>
                  r.docPath === docPath
                    ? { ...r, cells: { ...r.cells, [columnId]: cell } }
                    : r,
                ),
              };
            });
          }
        }
        return;
      }

      if (notif.event === 'table.finished') {
        const tid = String(payload['tableId'] ?? '');
        const finishedTable = payload['table'] as TabularReviewTable | undefined;
        const summary = payload['summary'] as TabularTableSummary | undefined;
        if (summary) {
          setSummaries(prev => prev.map(s => (s.id === summary.id ? summary : s)));
        }
        if (tid === activeTableIdRef.current) {
          setActiveRunId(null);
          setRunProgress(null);
          if (finishedTable) {
            setTable(finishedTable);
          } else {
            void loadTable(matterId, tid);
          }
          if (payload['status'] === 'failed' && typeof payload['error'] === 'string') {
            setError(payload['error']);
          } else if (payload['status'] === 'cancelled') {
            setNotice('Tabular review extraction cancelled.');
          } else {
            setNotice(
              `Completed extraction for ${Number(payload['completed'] ?? 0)} cell${Number(payload['completed'] ?? 0) === 1 ? '' : 's'}.`,
            );
          }
        }
        return;
      }

      if (notif.event === 'table.updated') {
        const summary = payload['summary'] as TabularTableSummary | undefined;
        if (summary) {
          setSummaries(prev => {
            const exists = prev.some(s => s.id === summary.id);
            return exists
              ? prev.map(s => (s.id === summary.id ? summary : s))
              : [summary, ...prev];
          });
        }
        return;
      }

      if (notif.event === 'table.deleted') {
        const tid = String(payload['tableId'] ?? '');
        setSummaries(prev => prev.filter(s => s.id !== tid));
        if (tid === activeTableIdRef.current) {
          setTable(null);
          setActiveTableId(null);
        }
      }
    });
  }, [client, matterId, loadTable]);

  const counts = useMemo(() => computeTabularCounts(table), [table]);
  const visibleRows = useMemo(
    () => (table ? filterTabularRows(table.rows, table.columns, statusFilter, searchQuery) : []),
    [table, statusFilter, searchQuery],
  );

  const selectedContext = useMemo(() => {
    if (!table || !selectedCellKey) return null;
    const row = table.rows.find(r => r.docPath === selectedCellKey.docPath);
    const column = table.columns.find(c => c.id === selectedCellKey.columnId);
    if (!row || !column) return null;
    const cell = row.cells[column.id];
    if (!cell) return null;
    return { row, column, cell };
  }, [table, selectedCellKey]);

  useEffect(() => {
    setReviewNoteDraft(selectedContext?.cell.reviewNote ?? '');
  }, [selectedContext?.row.docPath, selectedContext?.column.id, selectedContext?.cell.reviewNote]);

  async function handleCreateTable(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const preset = TABULAR_REVIEW_PRESETS.find(p => p.id === newPresetId);
    const title = newTitle.trim() || `${preset?.name ?? 'Contract Review'} — ${matterTitle}`;
    setCreating(true);
    try {
      const res = await client.call<{ table: TabularReviewTable; summary: TabularTableSummary }>(
        'tables.create',
        {
          matterId,
          title,
          ...(preset ? { presetId: preset.id } : {}),
          ...(!preset
            ? {
                columns: [
                  {
                    label: 'Governing Law',
                    prompt: 'Identify the governing law and venue/forum.',
                    outputFormat: 'short_text',
                  },
                  {
                    label: 'Liability Cap',
                    prompt: 'State any limitation of liability cap and uncapped carve-outs.',
                    outputFormat: 'currency',
                  },
                  {
                    label: 'Termination / Auto-Renewal',
                    prompt: 'Summarize termination rights, auto-renewal, and notice deadlines.',
                    outputFormat: 'short_text',
                  },
                ],
              }
            : {}),
          docPaths: selectedCreateDocs,
        },
      );
      setTable(res.table);
      setActiveTableId(res.table.id);
      setSummaries(prev => [res.summary, ...prev.filter(s => s.id !== res.summary.id)]);
      setShowCreateForm(false);
      setNewTitle('');
      setNotice(`Created "${res.table.title}" with ${res.table.rows.length} document(s) and ${res.table.columns.length} column(s).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleRun(
    mode: 'all' | 'failed' | 'pending' | 'cells',
    cells?: Array<{ docPath: string; columnId: string }>,
  ) {
    if (!table) return;
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ runId: string; total: number }>('tables.run', {
        matterId,
        tableId: table.id,
        mode,
        ...(cells ? { cells } : {}),
        ...(selectedProviderId ? { providerId: selectedProviderId } : {}),
      });
      if (res.total === 0) {
        setNotice(
          mode === 'failed'
            ? 'No failed or needs-review cells to re-run.'
            : 'No cells matched this run mode.',
        );
        return;
      }
      setActiveRunId(res.runId);
      setRunProgress({ completed: 0, total: res.total });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancelRun() {
    if (!activeRunId) return;
    try {
      await client.call('tables.cancel', { runId: activeRunId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveColumn(e: React.FormEvent) {
    e.preventDefault();
    if (!table) return;
    const label = colLabelDraft.trim();
    const prompt = colPromptDraft.trim();
    if (!label || !prompt) return;
    setError(null);
    try {
      const nextColumns = editingColumnId
        ? table.columns.map(c =>
            c.id === editingColumnId
              ? { ...c, label, prompt, outputFormat: colFormatDraft }
              : c,
          )
        : [
            ...table.columns,
            { label, prompt, outputFormat: colFormatDraft },
          ];
      const res = await client.call<{ table: TabularReviewTable }>('tables.update', {
        matterId,
        tableId: table.id,
        columns: nextColumns,
      });
      setTable(res.table);
      setShowAddColumn(false);
      setEditingColumnId(null);
      setColLabelDraft('');
      setColPromptDraft('');
      setColFormatDraft('short_text');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRemoveColumn(columnId: string) {
    if (!table) return;
    if (table.columns.length <= 1) {
      setError('A review table must keep at least one column.');
      return;
    }
    setError(null);
    try {
      const nextColumns = table.columns.filter(c => c.id !== columnId);
      const res = await client.call<{ table: TabularReviewTable }>('tables.update', {
        matterId,
        tableId: table.id,
        columns: nextColumns,
      });
      setTable(res.table);
      if (selectedCellKey?.columnId === columnId) setSelectedCellKey(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReorderColumn(index: number, delta: -1 | 1) {
    if (!table) return;
    const reordered = reorderTabularColumns(table.columns, index, delta);
    setError(null);
    try {
      const res = await client.call<{ table: TabularReviewTable }>('tables.update', {
        matterId,
        tableId: table.id,
        columns: reordered,
      });
      setTable(res.table);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveManagedDocs() {
    if (!table) return;
    setError(null);
    try {
      const res = await client.call<{ table: TabularReviewTable }>('tables.update', {
        matterId,
        tableId: table.id,
        docPaths: manageDocsSelection,
      });
      setTable(res.table);
      setShowManageDocs(false);
      if (selectedCellKey && !manageDocsSelection.includes(selectedCellKey.docPath)) {
        setSelectedCellKey(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReviewCell(
    docPath: string,
    columnId: string,
    reviewStatus: TabularReviewStatus,
  ) {
    if (!table) return;
    setSavingReview(true);
    setError(null);
    try {
      const res = await client.call<{ table: TabularReviewTable }>('tables.reviewCell', {
        matterId,
        tableId: table.id,
        docPath,
        columnId,
        reviewStatus,
        reviewNote: reviewNoteDraft,
      });
      setTable(res.table);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingReview(false);
    }
  }

  async function handleReviewRow(docPath: string, reviewStatus: TabularReviewStatus) {
    if (!table) return;
    setError(null);
    try {
      const res = await client.call<{ table: TabularReviewTable }>('tables.reviewRow', {
        matterId,
        tableId: table.id,
        docPath,
        reviewStatus,
        applyToCells: true,
      });
      setTable(res.table);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleExport(format: 'csv' | 'xlsx') {
    if (!table) return;
    setExportingFormat(format);
    setError(null);
    try {
      const { blob, fileName } = await client.exportTableFile(matterId, table.id, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`Exported ${fileName}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingFormat(null);
    }
  }

  async function handleDeleteTable() {
    if (!table) return;
    setError(null);
    try {
      await client.call('tables.delete', { matterId, tableId: table.id });
      const remaining = summaries.filter(s => s.id !== table.id);
      setSummaries(remaining);
      setSelectedCellKey(null);
      if (remaining[0]) {
        await loadTable(matterId, remaining[0].id);
      } else {
        setTable(null);
        setActiveTableId(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function openEditColumn(col: TabularColumn) {
    setEditingColumnId(col.id);
    setColLabelDraft(col.label);
    setColPromptDraft(col.prompt);
    setColFormatDraft(col.outputFormat);
    setShowAddColumn(true);
  }

  const isRunning = Boolean(activeRunId);

  return (
    <div className="tabular-shell">
      {/* Top Toolbar */}
      <div className="tabular-toolbar">
        <div className="tabular-toolbar-left">
          <Table2 size={16} className="tabular-icon-accent" />
          {summaries.length > 0 ? (
            <select
              aria-label="Active review table"
              className="ui-select tabular-table-select"
              value={activeTableId ?? ''}
              onChange={e => {
                const nextId = e.target.value;
                if (nextId) {
                  setSelectedCellKey(null);
                  setShowCreateForm(false);
                  void loadTable(matterId, nextId);
                }
              }}
            >
              {summaries.map(s => (
                <option key={s.id} value={s.id}>
                  {s.title} ({s.rowCount} doc{s.rowCount === 1 ? '' : 's'} × {s.columnCount} col{s.columnCount === 1 ? '' : 's'})
                </option>
              ))}
            </select>
          ) : (
            <span className="tabular-empty-heading">Tabular Review Grid</span>
          )}
          <Button
            size="sm"
            variant={showCreateForm ? 'primary' : 'secondary'}
            onClick={() => {
              setShowCreateForm(v => !v);
              setSelectedCreateDocs(eligibleMatterDocs.map(d => d.path));
            }}
          >
            <Plus size={13} /> New Table
          </Button>
        </div>

        {table && !showCreateForm && (
          <div className="tabular-toolbar-actions">
            {isRunning ? (
              <Button size="sm" variant="danger" onClick={() => void handleCancelRun()}>
                <Square size={12} />
                Stop ({runProgress?.completed ?? 0}/{runProgress?.total ?? 0})
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={matterBlockedByNoAllowedModel || table.rows.length === 0 || table.columns.length === 0}
                  onClick={() => void handleRun('all')}
                >
                  <Play size={12} /> Run All
                </Button>
                {(counts.needsReview > 0 || counts.pending > 0 || counts.running > 0) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={matterBlockedByNoAllowedModel || table.rows.length === 0}
                    onClick={() => void handleRun('failed')}
                    title="Re-run pending, failed, and needs-review cells only"
                  >
                    <RefreshCw size={12} /> Re-run Unverified
                  </Button>
                )}
              </>
            )}

            <Button
              size="sm"
              variant="secondary"
              disabled={isRunning}
              title={isRunning ? 'Wait for the active run to finish or stop it before editing columns' : 'Add custom column'}
              onClick={() => {
                setEditingColumnId(null);
                setColLabelDraft('');
                setColPromptDraft('');
                setColFormatDraft('short_text');
                setShowAddColumn(v => !v);
              }}
            >
              <Plus size={12} /> Column
            </Button>

            <Button
              size="sm"
              variant="secondary"
              disabled={isRunning}
              title={isRunning ? 'Wait for the active run to finish or stop it before changing documents' : 'Manage documents in table'}
              onClick={() => {
                setManageDocsSelection(table.rows.map(r => r.docPath));
                setShowManageDocs(v => !v);
              }}
            >
              <FolderPlus size={12} /> Docs ({table.rows.length})
            </Button>

            <Button
              size="sm"
              variant="secondary"
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('csv')}
              title="Export table with values, quotes, and Kernel verification status as CSV"
            >
              <Download size={12} /> {exportingFormat === 'csv' ? 'Exporting…' : 'CSV'}
            </Button>

            <Button
              size="sm"
              variant="secondary"
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('xlsx')}
              title="Export 2-sheet Excel workbook (Summary Grid + Citations & Audit)"
            >
              <FileSpreadsheet size={12} /> {exportingFormat === 'xlsx' ? 'Exporting…' : 'XLSX'}
            </Button>

            <Button
              size="sm"
              variant="ghost"
              disabled={isRunning}
              title={isRunning ? 'Stop the active run before deleting this table' : 'Delete table'}
              aria-label="Delete table"
              onClick={() => setConfirmDeleteOpen(true)}
            >
              <Trash2 size={13} />
            </Button>
          </div>
        )}
      </div>

      {/* Privacy Gate Banner */}
      {matterBlockedByNoAllowedModel && (
        <div className="tabular-banner-wrap">
          <Card tone="warm" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <Lock size={14} />
              <span>
                <strong>
                  {matterLocality === 'local_only' ? 'Local Only privacy active:' : 'Enterprise Cloud Only active:'}
                </strong>{' '}
                Cloud models are blocked across all tabular cells. Connect a{' '}
                {matterLocality === 'local_only' ? 'local Ollama / LM Studio model' : 'local or Enterprise Cloud model'} to run extractions.
              </span>
            </div>
            {onOpenModelSettings && (
              <Button size="sm" variant="primary" onClick={onOpenModelSettings}>
                Configure Model
              </Button>
            )}
          </Card>
        </div>
      )}

      {error && (
        <div className="tabular-banner-wrap">
          <div className="banner banner-danger" role="alert">
            <span>{error}</span>
            <Button size="sm" variant="ghost" onClick={() => setError(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {notice && (
        <div className="tabular-banner-wrap">
          <div className="tabular-notice-bar">
            <span>{notice}</span>
            <button type="button" className="ui-icon-btn" onClick={() => setNotice(null)} aria-label="Dismiss notice">
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Create Table Form */}
      {(showCreateForm || (!loading && !table)) && (
        <div className="tabular-form-wrap">
          <Card className="tabular-create-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>Create Kernel-Backed Tabular Review</h3>
                <div className="muted" style={{ marginTop: 3 }}>
                  Extract structured clauses across multiple documents in parallel. Every cell is deterministically verified against verbatim document text.
                </div>
              </div>
              {table && (
                <button type="button" className="ui-icon-btn" onClick={() => setShowCreateForm(false)} aria-label="Close">
                  <X size={15} />
                </button>
              )}
            </div>

            <form className="tabular-create-form" onSubmit={handleCreateTable}>
              <div className="tabular-form-row">
                <label className="ui-field" style={{ flex: 1 }}>
                  <span className="ui-label">Table Name</span>
                  <input
                    className="ui-input"
                    placeholder={`e.g. ${matterTitle} — NDA Review Matrix`}
                    value={newTitle}
                    onChange={e => setNewTitle(e.target.value)}
                  />
                </label>

                <label className="ui-field" style={{ minWidth: 240 }}>
                  <span className="ui-label">Column Preset</span>
                  <select
                    aria-label="Column preset"
                    className="ui-select"
                    value={newPresetId}
                    onChange={e => setNewPresetId(e.target.value)}
                  >
                    {TABULAR_REVIEW_PRESETS.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.columns.length} cols)
                      </option>
                    ))}
                    <option value="custom">Custom Starter (3 cols)</option>
                  </select>
                </label>
              </div>

              {(() => {
                const preset = TABULAR_REVIEW_PRESETS.find(p => p.id === newPresetId);
                return preset ? (
                  <div className="tabular-preset-preview">
                    <span className="muted">{preset.description}</span>
                    <div className="tabular-preset-chips">
                      {preset.columns.map(c => (
                        <Badge key={c.id} tone="neutral">{c.label}</Badge>
                      ))}
                    </div>
                  </div>
                ) : null;
              })()}

              <div className="ui-field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="ui-label">
                    Documents to Review ({selectedCreateDocs.length} of {eligibleMatterDocs.length} selected)
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {eligibleMatterDocs.length > 0 && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setSelectedCreateDocs(eligibleMatterDocs.map(d => d.path))}
                        >
                          Select All
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setSelectedCreateDocs([])}
                        >
                          Clear
                        </Button>
                      </>
                    )}
                    {onUploadClick && (
                      <Button size="sm" variant="secondary" onClick={onUploadClick}>
                        Upload Files
                      </Button>
                    )}
                  </div>
                </div>

                {eligibleMatterDocs.length === 0 ? (
                  <div className="tabular-empty-docs">
                    No supported files (`.docx`, `.pdf`, `.md`, `.txt`) in this matter yet. Upload contracts first or create the table and add documents later.
                  </div>
                ) : (
                  <div className="tabular-doc-checklist">
                    {eligibleMatterDocs.map(doc => {
                      const checked = selectedCreateDocs.includes(doc.path);
                      return (
                        <label key={doc.path} className={`tabular-doc-check-item ${checked ? 'checked' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={e => {
                              setSelectedCreateDocs(prev =>
                                e.target.checked
                                  ? [...prev, doc.path]
                                  : prev.filter(p => p !== doc.path),
                              );
                            }}
                          />
                          <FileText size={13} />
                          <span className="tabular-doc-check-name" title={doc.path}>{doc.label}</span>
                          <Badge tone="neutral">.{doc.ext}</Badge>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                {table && (
                  <Button size="sm" variant="secondary" onClick={() => setShowCreateForm(false)}>
                    Cancel
                  </Button>
                )}
                <Button size="sm" variant="primary" type="submit" disabled={creating}>
                  {creating ? 'Creating…' : 'Create Review Table'}
                </Button>
              </div>
            </form>
          </Card>
        </div>
      )}

      {/* Add / Edit Column Inline Drawer */}
      {table && showAddColumn && (
        <div className="tabular-inline-drawer">
          <form className="tabular-col-form" onSubmit={handleSaveColumn}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 13 }}>
                {editingColumnId ? 'Edit Column Prompt' : 'Add Custom Extraction Column'}
              </strong>
              <button
                type="button"
                className="ui-icon-btn"
                onClick={() => {
                  setShowAddColumn(false);
                  setEditingColumnId(null);
                }}
              >
                <X size={14} />
              </button>
            </div>
            <div className="tabular-form-row">
              <label className="ui-field" style={{ flex: 1 }}>
                <span className="ui-label">Column Label</span>
                <input
                  className="ui-input"
                  required
                  placeholder="e.g. Change of Control"
                  value={colLabelDraft}
                  onChange={e => setColLabelDraft(e.target.value)}
                />
              </label>
              <label className="ui-field" style={{ minWidth: 180 }}>
                <span className="ui-label">Expected Format</span>
                <select
                  aria-label="Expected format"
                  className="ui-select"
                  value={colFormatDraft}
                  onChange={e => setColFormatDraft(e.target.value as TabularColumnFormat)}
                >
                  {COLUMN_FORMAT_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="ui-field">
              <span className="ui-label">Extraction Prompt</span>
              <textarea
                className="ui-textarea"
                rows={2}
                required
                placeholder="Describe precisely what legal term, obligation, cap, or exception to extract from each document..."
                value={colPromptDraft}
                onChange={e => setColPromptDraft(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setShowAddColumn(false);
                  setEditingColumnId(null);
                }}
              >
                Cancel
              </Button>
              <Button size="sm" variant="primary" type="submit">
                {editingColumnId ? 'Update Column' : 'Add Column'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Manage Documents Drawer */}
      {table && showManageDocs && (
        <div className="tabular-inline-drawer">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>Manage Documents in "{table.title}"</strong>
            <button type="button" className="ui-icon-btn" onClick={() => setShowManageDocs(false)}>
              <X size={14} />
            </button>
          </div>
          {eligibleMatterDocs.length === 0 ? (
            <div className="muted">No `.docx`, `.pdf`, `.md`, or `.txt` files found in this matter.</div>
          ) : (
            <div className="tabular-doc-checklist">
              {eligibleMatterDocs.map(doc => {
                const checked = manageDocsSelection.includes(doc.path);
                return (
                  <label key={doc.path} className={`tabular-doc-check-item ${checked ? 'checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={e => {
                        setManageDocsSelection(prev =>
                          e.target.checked ? [...prev, doc.path] : prev.filter(p => p !== doc.path),
                        );
                      }}
                    />
                    <FileText size={13} />
                    <span className="tabular-doc-check-name">{doc.label}</span>
                    <Badge tone="neutral">.{doc.ext}</Badge>
                  </label>
                );
              })}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <Button size="sm" variant="secondary" onClick={() => setShowManageDocs(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={() => void handleSaveManagedDocs()}>
              Save Documents
            </Button>
          </div>
        </div>
      )}

      {/* Filter & Summary Bar */}
      {table && !showCreateForm && (
        <div className="tabular-filter-bar">
          <div className="tabular-filter-pills" role="tablist" aria-label="Filter by verification or review status">
            {(
              [
                { id: 'all', label: 'All', count: counts.totalCells },
                { id: 'grounded', label: 'Grounded', count: counts.grounded },
                { id: 'needs_review', label: 'Needs Review', count: counts.needsReview },
                { id: 'flagged', label: 'Flagged', count: counts.flagged },
                { id: 'not_found', label: 'Not Found', count: counts.notFound },
                { id: 'reviewed', label: 'Reviewed', count: counts.reviewed },
              ] as const
            ).map(pill => (
              <button
                key={pill.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === pill.id}
                className={`tabular-filter-pill ${statusFilter === pill.id ? 'active' : ''}`}
                onClick={() => setStatusFilter(pill.id)}
              >
                <span>{pill.label}</span>
                <span className="tabular-pill-count">{pill.count}</span>
              </button>
            ))}
          </div>

          <div className="tabular-search-box">
            <Search size={13} className="muted" />
            <input
              aria-label="Search grid values and quotes"
              className="tabular-search-input"
              placeholder="Filter rows, values, or quotes…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button type="button" className="ui-icon-btn" onClick={() => setSearchQuery('')} aria-label="Clear search">
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Dense Spreadsheet Grid */}
      {table && !showCreateForm && (
        <div className="tabular-grid-scroll">
          {table.rows.length === 0 ? (
            <div className="tabular-empty-grid">
              <p className="muted">No documents selected for this table yet.</p>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setManageDocsSelection(eligibleMatterDocs.map(d => d.path));
                  setShowManageDocs(true);
                }}
              >
                <FolderPlus size={13} /> Select Matter Documents
              </Button>
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="tabular-empty-grid">
              <p className="muted">No rows match the active filter.</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setStatusFilter('all');
                  setSearchQuery('');
                }}
              >
                Reset Filters
              </Button>
            </div>
          ) : (
            <table className="tabular-grid">
              <thead>
                <tr>
                  <th className="tabular-th tabular-sticky-col">
                    <div className="tabular-col-head">
                      <span>Document ({visibleRows.length})</span>
                    </div>
                  </th>
                  {table.columns.map((col, colIdx) => (
                    <th key={col.id} className="tabular-th">
                      <div className="tabular-col-head">
                        <button
                          type="button"
                          className="tabular-col-title-btn"
                          disabled={isRunning}
                          title={`Edit prompt: ${col.prompt}`}
                          onClick={() => openEditColumn(col)}
                        >
                          {col.label}
                        </button>
                        <div className="tabular-col-actions">
                          <button
                            type="button"
                            className="tabular-tiny-btn"
                            title="Move column left"
                            aria-label={`Move ${col.label} left`}
                            disabled={isRunning || colIdx === 0}
                            onClick={() => void handleReorderColumn(colIdx, -1)}
                          >
                            <ArrowLeft size={11} />
                          </button>
                          <button
                            type="button"
                            className="tabular-tiny-btn"
                            title="Move column right"
                            aria-label={`Move ${col.label} right`}
                            disabled={isRunning || colIdx === table.columns.length - 1}
                            onClick={() => void handleReorderColumn(colIdx, 1)}
                          >
                            <ArrowRight size={11} />
                          </button>
                          <button
                            type="button"
                            className="tabular-tiny-btn"
                            title="Remove column"
                            aria-label={`Remove ${col.label}`}
                            disabled={isRunning}
                            onClick={() => void handleRemoveColumn(col.id)}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      </div>
                      <div className="tabular-col-prompt" title={col.prompt}>
                        {col.prompt}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map(row => {
                  const rowReviewed = row.rowReviewStatus === 'reviewed';
                  const rowHasReviewableCell = table.columns.some(col => {
                    const st = row.cells[col.id]?.verificationStatus;
                    return st === 'green' || st === 'needs_review' || st === 'not_found';
                  });
                  const rowHasRunningCell = table.columns.some(
                    col => row.cells[col.id]?.verificationStatus === 'running',
                  );
                  return (
                    <tr key={row.docPath} className={rowReviewed ? 'tabular-row-reviewed' : ''}>
                      <td className="tabular-td tabular-sticky-col tabular-doc-cell">
                        <div className="tabular-doc-cell-top">
                          <button
                            type="button"
                            className="tabular-doc-link"
                            title={`Open ${row.docPath} in Document Studio`}
                            onClick={() => onJumpToPassage(row.docPath)}
                          >
                            <FileText size={13} />
                            <span>{row.docLabel}</span>
                          </button>
                        </div>
                        <div className="tabular-doc-cell-meta">
                          <Badge tone="neutral">.{row.docExt || 'doc'}</Badge>
                          {(row.textStatus === 'partial' || row.textStatus === 'unavailable') && (
                            <span
                              title={row.extractionNotes.join(' ') || `Document text status: ${row.textStatus}`}
                            >
                              <Badge tone={row.textStatus === 'unavailable' ? 'danger' : 'warning'}>
                                {row.textStatus === 'unavailable' ? 'No text' : 'Partial text'}
                              </Badge>
                            </span>
                          )}
                          <button
                            type="button"
                            className={`tabular-row-review-btn ${rowReviewed ? 'is-reviewed' : ''}`}
                            disabled={isRunning || rowHasRunningCell || (!rowReviewed && !rowHasReviewableCell)}
                            title={
                              isRunning || rowHasRunningCell
                                ? 'Wait for extraction to finish before reviewing this row'
                                : !rowReviewed && !rowHasReviewableCell
                                  ? 'Run extraction before marking this row reviewed'
                                  : rowReviewed
                                    ? 'Mark row unreviewed'
                                    : 'Mark extracted cells in row reviewed (records L2 ledger judgments)'
                            }
                            onClick={() =>
                              void handleReviewRow(
                                row.docPath,
                                rowReviewed ? 'unreviewed' : 'reviewed',
                              )
                            }
                          >
                            <Check size={11} />
                            {rowReviewed ? 'Reviewed' : 'Review row'}
                          </button>
                        </div>
                      </td>

                      {table.columns.map(col => {
                        const cell = row.cells[col.id];
                        const vStatus = cell?.verificationStatus ?? 'pending';
                        const rStatus = cell?.reviewStatus ?? 'unreviewed';
                        const isSelected =
                          selectedCellKey?.docPath === row.docPath &&
                          selectedCellKey?.columnId === col.id;
                        const matchesFilter = cellMatchesTabularFilter(cell, statusFilter);
                        const vBadge = verificationBadgeProps(vStatus);

                        return (
                          <td
                            key={col.id}
                            className={[
                              'tabular-td',
                              'tabular-data-cell',
                              `tabular-v-${vStatus}`,
                              rStatus === 'flagged' ? 'tabular-r-flagged' : '',
                              isSelected ? 'tabular-cell-selected' : '',
                              !matchesFilter ? 'tabular-cell-dimmed' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() =>
                              setSelectedCellKey({ docPath: row.docPath, columnId: col.id })
                            }
                          >
                            <div className="tabular-cell-inner">
                              <div className="tabular-cell-status-row">
                                <span className={`tabular-status-dot dot-${vStatus}`} />
                                <span className="tabular-status-label">{vBadge.label}</span>
                                {vStatus === 'running' && (
                                  <Loader2 size={11} className="tabular-spin" />
                                )}
                                <span className="tabular-cell-flags">
                                  {rStatus === 'reviewed' && (
                                    <span className="tabular-flag-reviewed" title="Lawyer reviewed (L2)">
                                      <CheckCircle2 size={12} />
                                    </span>
                                  )}
                                  {rStatus === 'flagged' && (
                                    <span className="tabular-flag-flagged" title="Flagged for follow-up">
                                      <Flag size={12} />
                                    </span>
                                  )}
                                  {rStatus === 'unreviewed' && cell?.priorReview && (
                                    <span
                                      className="tabular-flag-stale"
                                      title={cell.priorReview.reason}
                                    >
                                      <AlertTriangle size={12} />
                                    </span>
                                  )}
                                </span>
                              </div>

                              <div className="tabular-cell-value">
                                {cell?.value
                                  ? cell.value
                                  : vStatus === 'not_found'
                                    ? 'Not found in document'
                                    : vStatus === 'error'
                                      ? cell?.error ?? 'Extraction failed'
                                      : vStatus === 'running'
                                        ? 'Extracting and verifying…'
                                        : '—'}
                              </div>

                              {cell && cell.citations.length > 0 && (
                                <div className="tabular-cell-quote-preview">
                                  “{cell.citations[0]!.quote}”
                                </div>
                              )}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Cell Verification & Verbatim Quote Inspector */}
      {selectedContext && !showCreateForm && (
        <div className="tabular-inspector">
          <div className="tabular-inspector-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13.5 }}>{selectedContext.row.docLabel}</strong>
              <span className="muted">→</span>
              <strong style={{ fontSize: 13.5 }}>{selectedContext.column.label}</strong>
              <Badge tone={verificationBadgeProps(selectedContext.cell.verificationStatus).tone} dot>
                {verificationBadgeProps(selectedContext.cell.verificationStatus).label}
              </Badge>
              {selectedContext.cell.reviewStatus === 'reviewed' && (
                <Badge tone="local">Reviewed (L2)</Badge>
              )}
              {selectedContext.cell.reviewStatus === 'flagged' && (
                <Badge tone="danger">Flagged</Badge>
              )}
              {selectedContext.cell.reviewStatus === 'unreviewed' && selectedContext.cell.priorReview && (
                <Badge tone="warning">
                  Earlier {selectedContext.cell.priorReview.reviewStatus === 'flagged' ? 'flag' : 'review'} out of date
                </Badge>
              )}
              {selectedContext.cell.policyLocality && (
                <Badge
                  tone={
                    selectedContext.cell.policyLocality === 'local_only'
                      ? 'local'
                      : selectedContext.cell.policyLocality === 'enterprise_only'
                        ? 'enterprise'
                        : 'neutral'
                  }
                >
                  {selectedContext.cell.policyLocality === 'local_only'
                    ? 'Local Only'
                    : selectedContext.cell.policyLocality === 'enterprise_only'
                      ? 'Enterprise'
                      : 'Standard'}
                </Badge>
              )}
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <Button
                size="sm"
                variant="secondary"
                disabled={isRunning || matterBlockedByNoAllowedModel}
                onClick={() =>
                  void handleRun('cells', [
                    {
                      docPath: selectedContext.row.docPath,
                      columnId: selectedContext.column.id,
                    },
                  ])
                }
              >
                <RefreshCw size={12} /> Re-run Cell
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  onJumpToPassage(
                    selectedContext.row.docPath,
                    selectedContext.cell.citations[0]?.quote ?? null,
                    selectedContext.cell.citations[0]?.location,
                  )
                }
              >
                <ExternalLinkIcon size={12} /> Jump to Document Studio
              </Button>
              <button
                type="button"
                className="ui-icon-btn"
                aria-label="Close cell inspector"
                onClick={() => setSelectedCellKey(null)}
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="tabular-inspector-body">
            <div className="tabular-inspector-main">
              <div className="tabular-inspector-label">Extracted Value</div>
              <div className="tabular-inspector-value">
                {selectedContext.cell.value ??
                  (selectedContext.cell.verificationStatus === 'not_found'
                    ? 'Not found in document.'
                    : selectedContext.cell.error ?? 'Not yet extracted.')}
              </div>

              {selectedContext.cell.grounding && (
                <div className="tabular-grounding-note">
                  {selectedContext.cell.verificationStatus === 'green' ? (
                    <CheckCircle2 size={13} style={{ color: 'var(--forest)', flexShrink: 0 }} />
                  ) : (
                    <AlertTriangle size={13} style={{ color: 'var(--brass)', flexShrink: 0 }} />
                  )}
                  <span>
                    Kernel verification: {selectedContext.cell.grounding.groundedCount}/
                    {selectedContext.cell.grounding.checkedCount} quote
                    {selectedContext.cell.grounding.checkedCount === 1 ? '' : 's'} verbatim-matched.
                    {selectedContext.cell.grounding.reason
                      ? ` ${selectedContext.cell.grounding.reason}`
                      : ''}
                  </span>
                </div>
              )}

              {(selectedContext.row.textStatus === 'partial' ||
                selectedContext.row.textStatus === 'unavailable' ||
                selectedContext.row.extractionNotes.some(n => !n.startsWith('Text extraction only.'))) && (
                <div className="tabular-coverage-note">
                  <AlertTriangle size={13} style={{ color: 'var(--brass)', flexShrink: 0 }} />
                  <div>
                    <strong>
                      Document coverage ({selectedContext.row.textStatus ?? 'notes'}):
                    </strong>{' '}
                    {selectedContext.row.extractionNotes
                      .filter(n => !n.startsWith('Text extraction only.'))
                      .join(' ') ||
                      selectedContext.row.extractionNotes.join(' ') ||
                      'Document text extraction was incomplete.'}
                  </div>
                </div>
              )}

              {selectedContext.cell.reviewStatus === 'unreviewed' && selectedContext.cell.priorReview && (
                <div className="tabular-stale-review-note">
                  <AlertTriangle size={13} style={{ color: 'var(--danger)', flexShrink: 0 }} />
                  <div>
                    <strong>
                      Earlier {selectedContext.cell.priorReview.reviewStatus === 'flagged' ? 'flag' : 'review'} is out of date:
                    </strong>{' '}
                    {selectedContext.cell.priorReview.reason}
                    {selectedContext.cell.priorReview.previousValue
                      ? ` Previous value: "${selectedContext.cell.priorReview.previousValue}".`
                      : ''}
                    {selectedContext.cell.priorReview.reviewNote
                      ? ` Prior note: "${selectedContext.cell.priorReview.reviewNote}".`
                      : ''}
                  </div>
                </div>
              )}

              <div className="tabular-inspector-label" style={{ marginTop: 10 }}>
                Verbatim Source Quote{selectedContext.cell.citations.length === 1 ? '' : 's'}
              </div>
              {selectedContext.cell.citations.length === 0 ? (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  No verbatim citations recorded for this cell.
                </div>
              ) : (
                <div className="tabular-citation-list">
                  {selectedContext.cell.citations.map((cit, idx) => (
                    <div
                      key={idx}
                      className={`tabular-citation-card ${cit.matched ? 'is-matched' : 'is-unmatched'}`}
                    >
                      <blockquote className="tabular-citation-quote">“{cit.quote}”</blockquote>
                      <div className="tabular-citation-footer">
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <Badge tone={cit.matched ? 'local' : 'warning'}>
                            {cit.matched
                              ? cit.matchMode === 'normalized_whitespace'
                                ? 'Verified (whitespace-normalized)'
                                : 'Verified exact match'
                              : 'Not matched verbatim'}
                          </Badge>
                          {cit.location && <span className="muted">{cit.location}</span>}
                          {cit.reason && <span className="muted">· {cit.reason}</span>}
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            onJumpToPassage(selectedContext.row.docPath, cit.quote, cit.location)
                          }
                        >
                          <ExternalLinkIcon size={11} /> Locate in Studio
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="tabular-inspector-side">
              <div className="tabular-inspector-label">Lawyer L2 Sign-Off</div>
              <textarea
                className="ui-textarea"
                rows={3}
                placeholder="Optional review note or follow-up comment…"
                value={reviewNoteDraft}
                onChange={e => setReviewNoteDraft(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    savingReview ||
                    selectedContext.cell.verificationStatus === 'running' ||
                    selectedContext.cell.verificationStatus === 'pending' ||
                    selectedContext.cell.verificationStatus === 'error'
                  }
                  onClick={() =>
                    void handleReviewCell(
                      selectedContext.row.docPath,
                      selectedContext.column.id,
                      'reviewed',
                    )
                  }
                >
                  <CheckCircle2 size={12} /> Mark Reviewed
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={savingReview || (isRunning && selectedContext.cell.verificationStatus === 'running')}
                  onClick={() =>
                    void handleReviewCell(
                      selectedContext.row.docPath,
                      selectedContext.column.id,
                      'flagged',
                    )
                  }
                >
                  <Flag size={12} /> Flag
                </Button>
                {selectedContext.cell.reviewStatus !== 'unreviewed' && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingReview || (isRunning && selectedContext.cell.verificationStatus === 'running')}
                    onClick={() =>
                      void handleReviewCell(
                        selectedContext.row.docPath,
                        selectedContext.column.id,
                        'unreviewed',
                      )
                    }
                  >
                    Clear
                  </Button>
                )}
              </div>
              {selectedContext.cell.providerId && (
                <div className="muted" style={{ fontSize: 11.5, marginTop: 10 }}>
                  Model: {selectedContext.cell.providerId}
                  {selectedContext.cell.confidence ? ` · Confidence: ${selectedContext.cell.confidence}` : ''}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={`Delete "${table?.title ?? 'review table'}"?`}
        description="This removes the saved tabular review JSON file from the matter folder. Your source documents are not modified."
        confirmLabel="Delete Table"
        confirmVariant="danger"
        onConfirm={handleDeleteTable}
      />
    </div>
  );
}
