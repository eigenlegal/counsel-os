import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  ExternalLink,
  FileCheck2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { VaultKind, VaultManifest } from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import {
  useProcessPreflight,
  useProcessRunner,
  type DisengagementRateView,
  type ProcessRunSnapshot,
  type ProcessRunViewResponse,
  type ProcessSummaryView,
} from '../useProcessRunner';
import type { ItemDecisionInput } from './DecisionControls';
import { DISENGAGEMENT_CATEGORY_OPTIONS } from './disengagementCategories';
import { ProcessClocks } from './ProcessClocks';
import { ProcessFindingCard } from './ProcessFindingCard';
import { ProcessModelCheck } from './ProcessModelCheck';
import { canRunWithPreflight, clockDateState, countFindings, didNotRun } from './processView';
import { Badge, Button, Card, SelectField, Separator, Switch } from './ui/primitives';

export interface ProcessMatterOption {
  id: string;
  title: string;
  locality: string;
  counterparty?: string | null;
}

const STAGE_LABELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'ingest_facts', label: 'Ingest Facts' },
  { id: 'bind_norms', label: 'Bind Norms' },
  { id: 'run_verifiers', label: 'Verifiers' },
  { id: 'emit_proof_gap_matrix', label: 'Proof Matrix' },
  { id: 'draft_remediations', label: 'Remediations' },
  { id: 'gate_or_execute', label: 'Gate / Execute' },
];

const TEXT_EDITABLE_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml']);

export function isTextEditableArtifact(path?: string | null): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  for (const ext of TEXT_EDITABLE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

export function isProcessSupportedForVault(
  process: ProcessSummaryView | null | undefined,
  vaultKind?: VaultKind | null,
): boolean {
  if (!process) return false;
  if (!vaultKind) return true;
  const supported = process.supportedVaultKinds ?? ['company', 'client', 'personal'];
  return supported.includes(vaultKind);
}

export function sortProcessesForVault(
  processes: readonly ProcessSummaryView[],
  vaultKind?: VaultKind | null,
): ProcessSummaryView[] {
  const kind = vaultKind ?? 'personal';
  const score = (p: ProcessSummaryView): number => {
    const supported = p.supportedVaultKinds ?? ['company', 'client', 'personal'];
    const isSynthetic = p.processId.startsWith('synthetic.');
    const matchesVault = supported.includes(kind);
    const exactVault = matchesVault && supported.length <= 2;
    if (exactVault && !isSynthetic) return 0;
    if (matchesVault && !isSynthetic) return 1;
    if (!isSynthetic) return 2;
    return 3;
  };
  return [...processes].sort((a, b) => score(a) - score(b) || a.processId.localeCompare(b.processId));
}

export function formatGatePauseReason(reason?: string): string {
  switch (reason) {
    case 'autonomy_ceiling_below_L3':
      return 'Vault autonomy ceiling is below L3 (Safety Driver sign-off required)';
    case 'process_requires_human_review':
      return 'Process policy requires L2 Safety Driver review before execution';
    case 'verifier_policy_failed':
      return 'Deterministic verifier policy flagged open gaps or warnings';
    case 'matter_interaction_mode':
      return 'Matter interaction mode is supervised or advisory';
    case 'evidence_drifted':
      return 'Matter source files changed after ingestion (explicit drift acknowledgement required)';
    case 'incomplete_evidence':
      return 'Incomplete or unresolved source evidence detected during ingestion';
    case 'draft_integrity_failed':
      return 'Drafted artifact failed provenance receipt verification';
    case 'draft_dates_changed':
      return 'A deadline changed after the run drafted its documents';
    case 'forced_gate':
      return 'Manual L2 safety-driver gate requested for this run';
    default:
      return 'Paused at L2 Safety Driver approval gate';
  }
}

/** Judged runs, not judgments: many decisions on one run do not show more autonomy. */
export function computeAutonomyReadiness(stats: DisengagementRateView | null): {
  label: string;
  tone: 'local' | 'warning' | 'neutral' | 'danger';
  detail: string;
} {
  if (!stats || stats.totalJudgments === 0) {
    return {
      label: 'Collecting L2 Miles',
      tone: 'neutral',
      detail: 'Run compiled processes and decide L2 gates to measure Disengagements per 100 runs.',
    };
  }
  if (stats.judgedRuns >= 5 && stats.per100Runs <= 5 && (stats.verifierPassRate ?? 1) >= 0.95) {
    return {
      label: 'L3 Graduation Candidate',
      tone: 'local',
      detail: `${stats.per100Runs.toFixed(1)} disengagements / 100 runs across ${stats.judgedRuns} judged runs.`,
    };
  }
  if (stats.per100Runs <= 25) {
    return {
      label: 'L2 Supervised Autopilot',
      tone: 'warning',
      detail: `${stats.per100Runs.toFixed(1)} disengagements / 100 runs (${stats.acceptedAsIs} accepted as-is, ${stats.edited} edited, ${stats.rejected} rejected).`,
    };
  }
  return {
    label: 'High Intervention Rate',
    tone: 'danger',
    detail: `${stats.per100Runs.toFixed(1)} disengagements / 100 runs — review top disengagement categories to tighten playbooks.`,
  };
}

function runStatusBadgeTone(status: ProcessRunSnapshot['status']): 'local' | 'warning' | 'danger' | 'neutral' {
  if (status === 'completed') return 'local';
  if (status === 'awaiting_approval') return 'warning';
  if (status === 'failed' || status === 'rejected') return 'danger';
  return 'neutral';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Shows the stage message and the elapsed time of a run in progress. */
function RunProgress({ startedAt, message }: { startedAt: string; message: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  return (
    <div className="process-progress" role="status" data-testid="run-progress">
      <RefreshCw size={13} className="spin" aria-hidden="true" />
      <span>{message}</span>
      <span className="muted">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </span>
    </div>
  );
}

export function ProcessProofPanel({
  client,
  vault,
  matters,
  initialMatterId,
  onOpenArtifact,
  onOpenModelSettings,
  preferredProviderId,
  onPendingCountChange,
}: {
  client: CounselClient;
  vault: VaultManifest | null;
  matters: readonly ProcessMatterOption[];
  initialMatterId: string | null;
  onOpenArtifact: (relPath: string) => void;
  onOpenModelSettings: () => void;
  /** The active model in the page header. */
  preferredProviderId: string | null;
  onPendingCountChange?: (pendingCount: number) => void;
}) {
  const [selectedMatterId, setSelectedMatterId] = useState<string>(
    initialMatterId ?? matters[0]?.id ?? '',
  );
  const [selectedProcessId, setSelectedProcessId] = useState<string>('');
  const [forceGate, setForceGate] = useState<boolean>(false);
  const [findingFilter, setFindingFilter] = useState<'all' | 'issues' | 'not_run'>('all');
  const [providerId, setProviderId] = useState<string | null>(null);
  const [driftFound, setDriftFound] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  // Per-act L2 gate decision state
  const [editingActId, setEditingActId] = useState<string | null>(null);
  const [editDraftByAct, setEditDraftByAct] = useState<Record<string, string>>({});
  const [artifactPreviewByPath, setArtifactPreviewByPath] = useState<Record<string, string>>({});
  const [categoryByAct, setCategoryByAct] = useState<Record<string, string>>({});
  const [rationaleByAct, setRationaleByAct] = useState<Record<string, string>>({});
  const [acknowledgeDrift, setAcknowledgeDrift] = useState<boolean>(false);
  const [decidingKey, setDecidingKey] = useState<string | null>(null);
  const loadedPreviewPathsRef = useRef<Set<string>>(new Set());

  const runner = useProcessRunner(client);
  const {
    processes,
    runs,
    activeRun,
    disengagementStats,
    loading,
    error: runnerError,
    refresh,
    runProcess,
    fetchRunStatus,
    approveGate,
    decideItem,
  } = runner;

  const selectedMatter = matters.find(m => m.id === selectedMatterId);
  const {
    preflight,
    error: preflightError,
    checking: checkingModel,
    check: checkModel,
  } = useProcessPreflight(client, {
    matterId: selectedMatterId,
    providerId,
    preferredProviderId,
    policyKey: `${vault?.id ?? ''}:${vault?.defaultLocality ?? ''}:${selectedMatter?.locality ?? ''}`,
  });

  // Sync selected matter when jumping from a specific matter header
  useEffect(() => {
    if (initialMatterId && matters.some(m => m.id === initialMatterId)) {
      setSelectedMatterId(initialMatterId);
    }
  }, [initialMatterId, matters]);

  // Keep selected matter valid when matters list loads or vault switches
  useEffect(() => {
    if ((!selectedMatterId || !matters.some(m => m.id === selectedMatterId)) && matters.length > 0) {
      setSelectedMatterId(initialMatterId && matters.some(m => m.id === initialMatterId) ? initialMatterId : matters[0]!.id);
    }
  }, [initialMatterId, matters, selectedMatterId]);

  const sortedProcesses = useMemo(
    () => sortProcessesForVault(processes, vault?.kind),
    [processes, vault?.kind],
  );

  // Pick the best default process for the active vault kind whenever vault switches or processes load
  useEffect(() => {
    if (sortedProcesses.length === 0) return;
    setSelectedProcessId(sortedProcesses[0]!.processId);
  }, [vault?.id, vault?.kind, sortedProcesses.length]);

  // Refresh process runs and disengagement stats whenever vault switches
  useEffect(() => {
    loadedPreviewPathsRef.current.clear();
    setArtifactPreviewByPath({});
    void refresh();
  }, [vault?.id, refresh]);

  // Notify parent rail badge of runs paused at L2 gate
  useEffect(() => {
    if (!onPendingCountChange) return;
    const pending = runs.filter(r => r.status === 'awaiting_approval').length;
    onPendingCountChange(pending);
  }, [runs, onPendingCountChange]);

  // Auto-select latest run when runs load and no activeRun is chosen
  useEffect(() => {
    if (activeRun || runs.length === 0) return;
    const preferred =
      (selectedMatterId ? runs.find(r => r.matterId === selectedMatterId) : null) ?? runs[0];
    if (preferred) {
      fetchRunStatus(preferred.runId, preferred.matterId).catch(err => setLocalError(errorText(err)));
    }
  }, [activeRun, runs, selectedMatterId, fetchRunStatus]);

  // Reset per-run L2 editing/drift toggles only when switching runs
  useEffect(() => {
    setAcknowledgeDrift(false);
    setDriftFound(false);
    setEditingActId(null);
  }, [activeRun?.run.runId]);

  // A model that one matter permits can be blocked on the next matter.
  useEffect(() => {
    setProviderId(null);
  }, [selectedMatterId, vault?.id]);

  // Load text previews for pending acts without disturbing active editing state
  useEffect(() => {
    if (!activeRun) return;
    const textPaths: string[] = [];
    for (const act of activeRun.acts) {
      const firstPath = act.artifactPaths[0];
      if (firstPath && isTextEditableArtifact(firstPath) && !loadedPreviewPathsRef.current.has(firstPath)) {
        loadedPreviewPathsRef.current.add(firstPath);
        textPaths.push(firstPath);
      }
    }
    if (textPaths.length === 0) return;
    // A refresh of the run must not drop these texts: each path is unique and is requested one time.
    void Promise.all(
      textPaths.map(async relPath => {
        try {
          const blob = await client.downloadFile(relPath);
          const text = await blob.text();
          return [relPath, text] as const;
        } catch {
          loadedPreviewPathsRef.current.delete(relPath);
          return null;
        }
      }),
    ).then(entries => {
      const loaded: Record<string, string> = {};
      for (const entry of entries) {
        if (entry) loaded[entry[0]] = entry[1];
      }
      if (Object.keys(loaded).length > 0) {
        setArtifactPreviewByPath(prev => ({ ...prev, ...loaded }));
      }
    });
  }, [activeRun, client]);

  const selectedProcess = useMemo(
    () => sortedProcesses.find(p => p.processId === selectedProcessId) ?? null,
    [sortedProcesses, selectedProcessId],
  );

  const selectedProcessSupported = useMemo(
    () => isProcessSupportedForVault(selectedProcess, vault?.kind),
    [selectedProcess, vault?.kind],
  );

  const readiness = useMemo(
    () => computeAutonomyReadiness(disengagementStats),
    [disengagementStats],
  );

  const filteredFindings = useMemo(() => {
    const all = activeRun?.run.matrix?.findings ?? [];
    if (findingFilter === 'issues') {
      return all.filter(f => (f.status === 'fail' || f.status === 'warn') && !didNotRun(f));
    }
    if (findingFilter === 'not_run') {
      return all.filter(didNotRun);
    }
    return all;
  }, [activeRun, findingFilter]);

  const pendingActs = useMemo(() => {
    if (!activeRun || !activeRun.run.gate) return [];
    const pendingSet = new Set(activeRun.run.gate.pendingActIds);
    return activeRun.acts.filter(a => pendingSet.has(a.id));
  }, [activeRun]);

  async function handleRunProcess() {
    if (!selectedMatterId || !selectedProcessId || !selectedProcessSupported) return;
    setNotice(null);
    setLocalError(null);
    try {
      const view = await runProcess({
        processId: selectedProcessId,
        matterId: selectedMatterId,
        forceGate,
        // Send the model that the screen shows, so the run cannot use a different one.
        ...(preflight?.selected ? { providerId: preflight.selected.id } : {}),
      });
      setNotice(
        view.run.status === 'awaiting_approval'
          ? 'The Proof & Gap Matrix is ready. Review each item, then decide the L2 gate.'
          : `The run stopped with status "${view.run.status.replaceAll('_', ' ')}".`,
      );
    } catch (err) {
      setLocalError(errorText(err));
      void checkModel();
    }
  }

  function decisionErrorText(err: unknown): string {
    const message = errorText(err);
    if (!/drifted since ingestion/i.test(message)) return message;
    setDriftFound(true);
    return 'The source files changed after this run. Run the process again, or confirm above the gate that you reviewed the changes.';
  }

  async function handleItemDecision(
    targetKind: 'finding' | 'clock',
    targetId: string,
    subject: string,
    input: ItemDecisionInput,
  ): Promise<string | null> {
    if (!activeRun) return 'No run is selected.';
    setDecidingKey(`${targetKind}:${targetId}`);
    setNotice(null);
    setLocalError(null);
    try {
      await decideItem({
        runId: activeRun.run.runId,
        matterId: activeRun.run.matterId,
        targetKind,
        targetId,
        decision: input.decision,
        ...(input.decision === 'edit'
          ? targetKind === 'clock'
            ? { correctedDeadline: input.value }
            : { editedSummary: input.value }
          : {}),
        ...(input.disengagementCategory ? { disengagementCategory: input.disengagementCategory } : {}),
        ...(input.rationale ? { rationale: input.rationale } : {}),
        ...(acknowledgeDrift ? { acknowledgeDrift: true } : {}),
      });
      setNotice(
        input.decision === 'approve'
          ? `Recorded: ${subject}.`
          : `Recorded a Disengagement (${input.decision === 'edit' ? 'edited' : 'rejected'}): ${subject}.`,
      );
      return null;
    } catch (err) {
      return decisionErrorText(err);
    } finally {
      setDecidingKey(null);
    }
  }

  async function handleGateDecision(opts: {
    run: ProcessRunViewResponse['run'];
    decision: 'approve' | 'edit' | 'reject';
    actId?: string;
    editedContent?: string;
  }) {
    const key = `${opts.run.runId}:${opts.actId ?? '__gate__'}:${opts.decision}`;
    setDecidingKey(key);
    setNotice(null);
    setLocalError(null);
    try {
      const actKey = opts.actId ?? '__gate__';
      // The same default that the category list shows.
      const category = categoryByAct[actKey] ?? 'substantive_law';
      const rationale = rationaleByAct[actKey]?.trim() || undefined;
      const res = await approveGate({
        runId: opts.run.runId,
        matterId: opts.run.matterId,
        decision: opts.decision,
        ...(opts.actId ? { actId: opts.actId } : {}),
        ...(opts.editedContent !== undefined ? { editedContent: opts.editedContent } : {}),
        ...(opts.decision !== 'approve' ? { disengagementCategory: category } : {}),
        ...(rationale ? { rationale } : {}),
        ...(acknowledgeDrift ? { acknowledgeDrift: true } : {}),
      });
      setEditingActId(null);
      setNotice(
        `Recorded L2 decision "${res.outcome}" (${res.judgments.length} judgment${res.judgments.length === 1 ? '' : 's'}) -> run status: ${res.run.status}.`,
      );
    } catch (err) {
      setLocalError(decisionErrorText(err));
    } finally {
      setDecidingKey(null);
    }
  }

  const combinedError = localError || runnerError;
  // The user can be far below the message when a gate decision fails.
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (combinedError) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [combinedError]);
  const isRunning = activeRun?.run.status === 'running';
  const itemDecisions = activeRun?.run.itemDecisions ?? [];
  const extraction = activeRun?.run.semanticExtraction;
  const counts = countFindings(activeRun?.run.matrix?.findings ?? []);
  const unconfirmedClocks = (activeRun?.clocks ?? []).filter(c => clockDateState(c) === 'unconfirmed').length;
  const canRun =
    !loading &&
    Boolean(selectedMatterId && selectedProcessId) &&
    selectedProcessSupported &&
    canRunWithPreflight(preflight);
  const matterTitleById = useMemo(
    () => new Map(matters.map(m => [m.id, m.title])),
    [matters],
  );

  return (
    <div className="page-scroll process-panel">
      <div className="process-header-row">
        <div>
          <h2 className="page-title">Compiled Processes &amp; Proof Matrix</h2>
          <p className="muted" style={{ marginTop: 4 }}>
            Run headless LawPack audits and deal pipelines, inspect cryptographically cited Proof &amp; Gap Matrices, and
            decide L2 Safety Driver gates with automatic Disengagement tracking.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {vault && (
            <Badge tone={vault.autonomyCeiling === 'L3' ? 'local' : 'enterprise'}>
              {vault.kind.toUpperCase()} Vault · {vault.autonomyCeiling}
            </Badge>
          )}
          <Button size="sm" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            Refresh
          </Button>
        </div>
      </div>

      {combinedError && (
        <div ref={errorRef}>
          <Card tone="danger" className="process-alert-card" role="alert">
            <AlertTriangle size={15} />
            <span>{combinedError}</span>
          </Card>
        </div>
      )}
      {notice && (
        <Card tone="forest" className="process-alert-card" role="status">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
        </Card>
      )}

      {/* ── Disengagements-per-100-runs Autonomy Telemetry Widget ───────── */}
      <Card className="disengagement-widget" data-testid="disengagements-widget">
        <div className="disengagement-widget-header">
          <div>
            <div className="process-section-kicker">Autonomy Telemetry · Disengagement Ledger</div>
            <div className="disengagement-headline">
              <span className="disengagement-big-num">
                {disengagementStats ? disengagementStats.per100Runs.toFixed(1) : '0.0'}
              </span>
              <span className="disengagement-unit">disengagements / 100 runs</span>
              <Badge tone={readiness.tone}>{readiness.label}</Badge>
            </div>
            <div className="muted" style={{ marginTop: 3, fontSize: 12.5 }}>
              {readiness.detail}
            </div>
          </div>
          <div className="disengagement-kpi-grid">
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Judged Runs</span>
              <span className="disengagement-kpi-val">{disengagementStats?.judgedRuns ?? 0}</span>
            </div>
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Decisions</span>
              <span className="disengagement-kpi-val">{disengagementStats?.totalJudgments ?? 0}</span>
            </div>
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Accepted As-Is</span>
              <span className="disengagement-kpi-val">{disengagementStats?.acceptedAsIs ?? 0}</span>
            </div>
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Edited</span>
              <span className="disengagement-kpi-val">{disengagementStats?.edited ?? 0}</span>
            </div>
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Rejected</span>
              <span className="disengagement-kpi-val">{disengagementStats?.rejected ?? 0}</span>
            </div>
            <div className="disengagement-kpi">
              <span className="disengagement-kpi-label">Verifier Pass</span>
              <span className="disengagement-kpi-val">
                {disengagementStats?.verifierPassRate != null
                  ? `${Math.round(disengagementStats.verifierPassRate * 100)}%`
                  : '—'}
              </span>
            </div>
          </div>
        </div>

        {disengagementStats && disengagementStats.byTaskClass.length > 0 && (
          <div className="disengagement-breakdown">
            <table className="process-compact-table">
              <thead>
                <tr>
                  <th>Task Class</th>
                  <th>Runs</th>
                  <th>Decisions</th>
                  <th>Accepted</th>
                  <th>Edited</th>
                  <th>Rejected</th>
                  <th>Disengagements / 100</th>
                </tr>
              </thead>
              <tbody>
                {disengagementStats.byTaskClass.map(row => (
                  <tr key={row.taskClass}>
                    <td>
                      <code>{row.taskClass}</code>
                    </td>
                    <td>{row.judgedRuns}</td>
                    <td>{row.totalJudgments}</td>
                    <td>{row.acceptedAsIs}</td>
                    <td>{row.edited}</td>
                    <td>{row.rejected}</td>
                    <td>
                      <strong>{row.per100Runs.toFixed(1)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ── Compiled Process Launcher ───────────────────────────────────── */}
      <Card className="process-launcher-card">
        <div className="process-section-kicker">Run a Compiled Process</div>
        <div className="process-launcher-grid">
          <div className="process-field">
            <label className="process-label">Target Matter</label>
            {matters.length > 0 ? (
              <SelectField
                aria-label="Target matter for process"
                value={selectedMatterId}
                onValueChange={setSelectedMatterId}
                options={matters.map(m => ({
                  value: m.id,
                  label: `${m.title}${m.locality === 'local_only' ? ' (Local Only)' : ''}`,
                }))}
              />
            ) : (
              <div className="muted">Create a matter with documents first.</div>
            )}
          </div>

          <div className="process-field">
            <label className="process-label">Compiled Process (LawPack)</label>
            {sortedProcesses.length > 0 ? (
              <SelectField
                aria-label="Compiled process"
                value={selectedProcessId}
                onValueChange={setSelectedProcessId}
                options={sortedProcesses.map(p => {
                  const kinds = p.supportedVaultKinds ?? ['company', 'client', 'personal'];
                  const matchesVault = vault ? kinds.includes(vault.kind) : true;
                  return {
                    value: p.processId,
                    label: `${p.processId} — ${p.name}${matchesVault ? '' : ` (${kinds.join('/')})`}`,
                  };
                })}
              />
            ) : (
              <div className="muted">Loading registered LawPacks…</div>
            )}
          </div>

          <div className="process-launcher-actions">
            <label className="process-toggle-label" title="Pause at L2 Safety Driver gate even in L3 vaults">
              <Switch checked={forceGate} onCheckedChange={setForceGate} aria-label="Force L2 gate" />
              <span>Force L2 Gate</span>
            </label>
            <Button
              variant="primary"
              disabled={!canRun}
              title={
                !selectedProcessSupported && selectedProcess && vault
                  ? `${selectedProcess.processId} requires a ${(selectedProcess.supportedVaultKinds ?? []).join(' or ')} vault (current vault is ${vault.kind})`
                  : undefined
              }
              onClick={() => void handleRunProcess()}
            >
              <Play size={13} />
              {isRunning ? 'Running…' : canRunWithPreflight(preflight) && !preflight?.selected ? 'Run Without a Model' : 'Run Process'}
            </Button>
          </div>
        </div>

        {selectedMatterId && (
          <ProcessModelCheck
            preflight={preflight}
            checking={checkingModel}
            error={preflightError}
            providerId={providerId}
            onProviderChange={setProviderId}
            onCheckAgain={() => void checkModel()}
            onOpenModelSettings={onOpenModelSettings}
          />
        )}

        {selectedProcess && !selectedProcessSupported && vault && (
          <div className="muted" style={{ marginTop: 8, fontSize: 12.5, color: 'var(--warn-fg, #b45309)' }}>
            <code>{selectedProcess.processId}</code> is restricted to{' '}
            <strong>{(selectedProcess.supportedVaultKinds ?? []).join(' / ')}</strong> vault(s) and cannot run in this{' '}
            <strong>{vault.kind}</strong> vault.
          </div>
        )}

        {selectedProcess && (
          <div className="process-selected-meta">
            <span>{selectedProcess.description}</span>
            <div className="process-meta-pills">
              <Badge tone="neutral">
                {selectedProcess.lawPackId}@{selectedProcess.lawPackVersion}
              </Badge>
              <Badge tone="neutral">{selectedProcess.verifierCount} verifiers</Badge>
              <Badge tone="neutral">{selectedProcess.clockRuleCount} clock rules</Badge>
              <Badge tone="neutral">{selectedProcess.artifactGeneratorCount} generators</Badge>
              {selectedProcess.supportedVaultKinds && (
                <Badge
                  tone={
                    vault && selectedProcess.supportedVaultKinds.includes(vault.kind) ? 'local' : 'warning'
                  }
                >
                  Vaults: {selectedProcess.supportedVaultKinds.join(', ')}
                </Badge>
              )}
            </div>
          </div>
        )}
      </Card>

      {/* ── Run Selector Strip ──────────────────────────────────────────── */}
      {runs.length > 0 && (
        <div className="process-runs-strip">
          <div className="process-section-kicker" style={{ marginBottom: 6 }}>
            Recent Process Runs ({runs.length})
          </div>
          <div className="process-runs-list">
            {runs.slice(0, 12).map(r => {
              const isSelected = activeRun?.run.runId === r.runId;
              return (
                <button
                  key={r.runId}
                  type="button"
                  className={`process-run-pill ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => {
                    setNotice(null);
                    setLocalError(null);
                    fetchRunStatus(r.runId, r.matterId).catch(err => setLocalError(errorText(err)));
                  }}
                >
                  <div className="process-run-pill-top">
                    <strong>{r.processId}</strong>
                    <Badge tone={runStatusBadgeTone(r.status)}>{r.status.replaceAll('_', ' ')}</Badge>
                  </div>
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    {matterTitleById.get(r.matterId) ?? r.matterId} · {r.runId.slice(0, 14)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Active Run: Pipeline + L2 Gate + Proof & Gap Matrix ─────────── */}
      {activeRun ? (
        <div className="process-active-stack">
          {/* 6-Stage State Machine Strip */}
          <Card tone="subtle" className="process-stage-card">
            <div className="process-stage-header">
              <div>
                <strong>{activeRun.run.processId}</strong>{' '}
                <span className="muted">
                  · Run <code>{activeRun.run.runId}</code> · Matter{' '}
                  <strong>{matterTitleById.get(activeRun.run.matterId) ?? activeRun.run.matterId}</strong>
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Badge tone={runStatusBadgeTone(activeRun.run.status)}>
                  {activeRun.run.status.replaceAll('_', ' ')}
                </Badge>
                <Badge tone="neutral">{activeRun.run.factIds?.length ?? 0} facts</Badge>
                <Badge tone="neutral">{activeRun.run.normIds?.length ?? 0} norms</Badge>
                <Badge tone="neutral">{activeRun.run.clockIds?.length ?? 0} clocks</Badge>
              </div>
            </div>
            <div className="process-stage-bar">
              {STAGE_LABELS.map(stage => {
                const done = activeRun.run.completedStages.includes(stage.id);
                const current = activeRun.run.currentStage === stage.id && !done;
                return (
                  <div
                    key={stage.id}
                    className={`process-stage-step ${done ? 'is-done' : current ? 'is-current' : ''}`}
                  >
                    <span className="process-stage-dot" />
                    <span>{stage.label}</span>
                  </div>
                );
              })}
            </div>
            {isRunning && (
              <RunProgress
                startedAt={activeRun.run.createdAt}
                message={
                  activeRun.run.currentStage === 'ingest_facts'
                    ? activeRun.run.requestedProviderId
                      ? `${activeRun.run.requestedProviderId} reads the documents. A large matter or a local model can take some minutes.`
                      : 'The run reads the documents.'
                    : 'The run checks the extracted facts.'
                }
              />
            )}
            {activeRun.run.status === 'failed' && activeRun.run.error && (
              <div className="process-model-check is-warning" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <div>
                  <strong>The run failed</strong>
                  <div className="muted">{activeRun.run.error}</div>
                </div>
              </div>
            )}
            {extraction?.status === 'ok' && (
              <div className="muted" style={{ fontSize: 12.5 }}>
                Read by <strong>{extraction.providerId ?? 'the configured model'}</strong>
                {extraction.modelLocality && ` (${extraction.modelLocality})`}.
                {extraction.groundingIssueCount > 0 &&
                  ` ${extraction.groundingIssueCount} model claim(s) did not match the source text and need review.`}
              </div>
            )}
            {extraction && extraction.status !== 'ok' && (
              <div className="process-model-check is-warning" data-testid="extraction-not-run" role="status">
                <AlertTriangle size={15} aria-hidden="true" />
                <div className="process-grow">
                  <strong>
                    {extraction.status === 'error'
                      ? 'The model gave no usable result'
                      : 'No model read the documents in this run'}
                  </strong>
                  <div className="muted">
                    {extraction.reason} The legal checks show “Not Run”. They are not passes. Correct the model setup,
                    then run the process again.
                  </div>
                </div>
                <Button size="sm" variant="primary" onClick={onOpenModelSettings}>
                  Set Up a Model
                </Button>
              </div>
            )}
          </Card>

          {(driftFound || activeRun.run.gate?.reason === 'evidence_drifted') && (
            <Card tone="warm" className="process-alert-card">
              <label className="process-drift-check">
                <input
                  type="checkbox"
                  checked={acknowledgeDrift}
                  onChange={e => setAcknowledgeDrift(e.target.checked)}
                />
                <span>
                  The source files changed after this run. I reviewed the changes, and I want to decide on this run.
                </span>
              </label>
            </Card>
          )}

          {/* ── 1-Click L2 Safety Driver Gate Controls ─────────────────── */}
          {activeRun.run.status === 'awaiting_approval' && activeRun.run.gate && (
            <Card tone="warm" className="process-gate-card" data-testid="l2-gate-panel">
              <div className="process-gate-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ShieldAlert size={18} />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 15 }}>
                      L2 Safety Driver Approval Gate
                    </div>
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      {activeRun.run.gate.rationale || formatGatePauseReason(activeRun.run.gate.reason)}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Badge tone="warning">Ceiling: {activeRun.run.gate.vaultAutonomyCeiling}</Badge>
                  <Badge tone={activeRun.run.gate.verifierPolicyPassed ? 'local' : 'danger'}>
                    {activeRun.run.gate.verifierPolicyPassed ? 'Verifiers Clear' : 'Open Findings'}
                  </Badge>
                </div>
              </div>

              {unconfirmedClocks > 0 && (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {unconfirmedClocks} deadline date(s) still need confirmation below. This gate does not confirm them.
                </div>
              )}

              <Separator />

              {pendingActs.length === 0 ? (
                <div className="process-act-row">
                  <div>
                    <div style={{ fontWeight: 600 }}>Process Clearance Decision (Zero Drafted Remediation Acts)</div>
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      Approve as-is to complete this run at L2, or reject to record a structured Disengagement.
                    </div>
                  </div>
                  <div className="process-gate-controls-row">
                    <SelectField
                      aria-label="Disengagement category"
                      value={categoryByAct['__gate__'] ?? 'substantive_law'}
                      onValueChange={v => setCategoryByAct(prev => ({ ...prev, __gate__: v }))}
                      options={DISENGAGEMENT_CATEGORY_OPTIONS}
                    />
                    <input
                      className="ui-input"
                      placeholder="Optional rationale for audit log…"
                      value={rationaleByAct['__gate__'] ?? ''}
                      onChange={e => setRationaleByAct(prev => ({ ...prev, __gate__: e.target.value }))}
                      style={{ flex: 1, minWidth: 180 }}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={Boolean(decidingKey)}
                      onClick={() =>
                        void handleGateDecision({
                          run: activeRun.run,
                          decision: 'approve',
                        })
                      }
                    >
                      <CheckCircle2 size={13} />
                      Approve
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={Boolean(decidingKey)}
                      onClick={() =>
                        void handleGateDecision({
                          run: activeRun.run,
                          decision: 'reject',
                        })
                      }
                    >
                      <XCircle size={13} />
                      Reject
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="process-acts-list">
                  {pendingActs.map(act => {
                    const primaryArtifact = act.artifactPaths[0] ?? null;
                    const editable = isTextEditableArtifact(primaryArtifact);
                    const isEditing = editingActId === act.id;
                    const previewText = primaryArtifact ? artifactPreviewByPath[primaryArtifact] ?? '' : '';
                    const draftText = editDraftByAct[act.id] ?? previewText;
                    const category = categoryByAct[act.id] ?? 'substantive_law';
                    const rationale = rationaleByAct[act.id] ?? '';
                    const staleDates = activeRun.staleDrafts.filter(s => s.actId === act.id);

                    return (
                      <Card key={act.id} className="process-act-card">
                        <div className="process-act-top">
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 14 }}>
                              {act.title ?? act.kind}
                            </div>
                            <div className="muted" style={{ fontSize: 12 }}>
                              <code>{act.id}</code> · Kind: <code>{act.kind}</code>
                              {act.receiptHash ? (
                                <>
                                  {' '}
                                  · Receipt <code>{act.receiptHash.slice(0, 12)}</code>
                                </>
                              ) : null}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {primaryArtifact && (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onOpenArtifact(primaryArtifact)}
                              >
                                <ExternalLink size={12} />
                                {primaryArtifact.endsWith('.docx') ? 'Open Redline (.docx)' : 'Open Draft'}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={Boolean(decidingKey) || staleDates.length > 0}
                              aria-label={`Approve: ${act.title ?? act.id}`}
                              onClick={() =>
                                void handleGateDecision({
                                  run: activeRun.run,
                                  decision: 'approve',
                                  actId: act.id,
                                })
                              }
                            >
                              <CheckCircle2 size={13} />
                              Approve
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={`${isEditing ? 'Cancel edit' : 'Edit'}: ${act.title ?? act.id}`}
                              // Without the draft text, an edit would replace the draft with an empty document.
                              disabled={!editable || !previewText || Boolean(decidingKey)}
                              title={
                                !editable
                                  ? 'Binary Word (.docx) acts should be opened and edited in Word'
                                  : previewText
                                    ? 'Edit remediation text and log a structured Disengagement'
                                    : 'The draft text is not loaded. Select the run above to try again.'
                              }
                              onClick={() => {
                                if (isEditing) {
                                  setEditingActId(null);
                                } else {
                                  setEditDraftByAct(prev => ({
                                    ...prev,
                                    [act.id]: prev[act.id] ?? previewText,
                                  }));
                                  setEditingActId(act.id);
                                }
                              }}
                            >
                              <Edit3 size={13} />
                              {isEditing ? 'Cancel Edit' : 'Edit'}
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={Boolean(decidingKey)}
                              aria-label={`Reject: ${act.title ?? act.id}`}
                              onClick={() =>
                                void handleGateDecision({
                                  run: activeRun.run,
                                  decision: 'reject',
                                  actId: act.id,
                                })
                              }
                            >
                              <XCircle size={13} />
                              Reject
                            </Button>
                          </div>
                        </div>

                        {staleDates.length > 0 && (
                          <div className="process-model-check is-warning" role="alert" data-testid="stale-draft">
                            <AlertTriangle size={15} aria-hidden="true" />
                            <div className="process-grow">
                              <strong>This draft has an old deadline</strong>
                              {staleDates.map(s => (
                                <div key={s.clockId}>
                                  {s.triggerEvent}: the draft has <strong>{s.draftedDeadline}</strong>,{' '}
                                  {s.currentDeadline ? (
                                    <>
                                      but the date is now <strong>{s.currentDeadline}</strong>.
                                    </>
                                  ) : (
                                    'but that date was rejected or replaced.'
                                  )}
                                </div>
                              ))}
                              <div className="muted">
                                Run the process again for a new draft. You can also edit this draft to remove the old
                                date, or reject it.
                              </div>
                            </div>
                          </div>
                        )}

                        {!editable && primaryArtifact && (
                          <div className="muted" style={{ fontSize: 12.5 }}>
                            To edit this file, open it in its own application. Then reject this draft or approve it.
                          </div>
                        )}

                        {previewText && !isEditing && (
                          <pre className="process-artifact-preview">
                            {previewText.slice(0, 1400)}
                            {previewText.length > 1400 ? '\n…' : ''}
                          </pre>
                        )}

                        {isEditing ? (
                          <div className="process-edit-box">
                            <textarea
                              aria-label={`Edit content for ${act.title ?? act.id}`}
                              className="ui-textarea"
                              rows={10}
                              value={draftText}
                              onChange={e =>
                                setEditDraftByAct(prev => ({ ...prev, [act.id]: e.target.value }))
                              }
                            />
                            <div className="process-gate-controls-row">
                              <SelectField
                                aria-label="Disengagement category"
                                value={category}
                                onValueChange={v => setCategoryByAct(prev => ({ ...prev, [act.id]: v }))}
                                options={DISENGAGEMENT_CATEGORY_OPTIONS}
                              />
                              <input
                                className="ui-input"
                                placeholder="Why did you override this draft? (recorded in Disengagement Ledger)"
                                value={rationale}
                                onChange={e =>
                                  setRationaleByAct(prev => ({ ...prev, [act.id]: e.target.value }))
                                }
                                style={{ flex: 1 }}
                              />
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={Boolean(decidingKey) || !draftText.trim()}
                                onClick={() =>
                                  void handleGateDecision({
                                    run: activeRun.run,
                                    decision: 'edit',
                                    actId: act.id,
                                    editedContent: draftText,
                                  })
                                }
                              >
                                Save Edit &amp; Log Disengagement
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="process-gate-controls-row" style={{ marginTop: 8 }}>
                            <SelectField
                              aria-label="Disengagement category if rejecting"
                              value={category}
                              onValueChange={v => setCategoryByAct(prev => ({ ...prev, [act.id]: v }))}
                              options={DISENGAGEMENT_CATEGORY_OPTIONS}
                            />
                            <input
                              className="ui-input"
                              placeholder="Optional note / rejection rationale…"
                              value={rationale}
                              onChange={e =>
                                setRationaleByAct(prev => ({ ...prev, [act.id]: e.target.value }))
                              }
                              style={{ flex: 1 }}
                            />
                          </div>
                        )}
                      </Card>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          {activeRun.clocks.length > 0 && (
            <ProcessClocks
              clocks={activeRun.clocks}
              findings={activeRun.run.matrix?.findings ?? []}
              decisions={itemDecisions}
              disabled={Boolean(decidingKey) || isRunning}
              onDecide={(clock, input) =>
                handleItemDecision('clock', clock.id, `${clock.triggerEvent} (${clock.computedDeadline})`, input)
              }
              onOpenSource={onOpenArtifact}
            />
          )}

          {/* ── Cited Proof & Gap Matrix ───────────────────────────────── */}
          {activeRun.run.matrix && (
            <Card className="process-matrix-card" data-testid="proof-gap-matrix">
              <div className="process-matrix-header">
                <div>
                  <div className="process-section-kicker">Cited Proof &amp; Gap Matrix</div>
                  <div className="process-matrix-stats">
                    <Badge tone={counts.passed > 0 ? 'local' : 'neutral'}>{counts.passed} passed</Badge>
                    <Badge tone={counts.gaps > 0 ? 'danger' : 'neutral'}>{counts.gaps} {counts.gaps === 1 ? 'gap' : 'gaps'}</Badge>
                    <Badge tone={counts.needsReview > 0 ? 'warning' : 'neutral'}>
                      {counts.needsReview} need review
                    </Badge>
                    <Badge tone={counts.notRun > 0 ? 'warning' : 'neutral'}>{counts.notRun} not run</Badge>
                    {activeRun.run.matrix.summary.blockingFailures > 0 && (
                      <Badge tone="danger">
                        {activeRun.run.matrix.summary.blockingFailures} blocking
                      </Badge>
                    )}
                    <span className="muted" style={{ fontSize: 12 }}>
                      Receipt: <code>{activeRun.run.matrix.matrixReceiptHash.slice(0, 14)}</code>
                    </span>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <div className="process-filter-pills">
                    <Button
                      size="sm"
                      variant={findingFilter === 'all' ? 'primary' : 'ghost'}
                      onClick={() => setFindingFilter('all')}
                    >
                      All ({activeRun.run.matrix.findings.length})
                    </Button>
                    <Button
                      size="sm"
                      variant={findingFilter === 'issues' ? 'primary' : 'ghost'}
                      onClick={() => setFindingFilter('issues')}
                    >
                      Gaps &amp; Review ({counts.gaps + counts.needsReview})
                    </Button>
                    <Button
                      size="sm"
                      variant={findingFilter === 'not_run' ? 'primary' : 'ghost'}
                      onClick={() => setFindingFilter('not_run')}
                    >
                      Not Run ({counts.notRun})
                    </Button>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => onOpenArtifact(activeRun.run.matrix!.matrixMarkdownPath)}
                  >
                    <FileCheck2 size={13} />
                    Open Matrix (.md)
                  </Button>
                </div>
              </div>

              {activeRun.run.matrix.ingestionIssues && activeRun.run.matrix.ingestionIssues.length > 0 && (
                <Card tone="warm" style={{ marginTop: 12, padding: '10px 12px' }}>
                  <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
                    Incomplete / Unresolved Source Evidence ({activeRun.run.matrix.ingestionIssues.length})
                  </div>
                  {activeRun.run.matrix.ingestionIssues.map((iss, idx) => (
                    <div key={`${iss.path}:${idx}`} style={{ fontSize: 12.5 }}>
                      <code>{iss.path}</code> — <strong>{iss.kind}</strong>: {iss.message}
                    </div>
                  ))}
                </Card>
              )}

              <div className="process-findings-list">
                {filteredFindings.length === 0 ? (
                  <div className="muted" style={{ padding: '14px 4px' }}>
                    No findings match this filter.
                  </div>
                ) : (
                  filteredFindings.map(finding => (
                    <ProcessFindingCard
                      key={finding.id}
                      finding={finding}
                      decision={
                        itemDecisions.find(d => d.targetKind === 'finding' && d.targetId === finding.id) ?? null
                      }
                      disabled={Boolean(decidingKey) || activeRun.run.status === 'running'}
                      onDecide={input => handleItemDecision('finding', finding.id, finding.title, input)}
                      onOpenSource={onOpenArtifact}
                    />
                  ))
                )}
              </div>
            </Card>
          )}

          {/* ── Recorded Judgments for This Run ────────────────────────── */}
          {activeRun.judgments.length > 0 && (
            <Card tone="subtle" className="process-judgments-card">
              <div className="process-section-kicker" style={{ marginBottom: 8 }}>
                <ShieldCheck size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                Recorded Actor Judgments ({activeRun.judgments.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {activeRun.judgments.map(j => (
                  <div key={j.id} className="process-judgment-row">
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <Badge
                        tone={
                          j.outcome === 'accepted_as_is'
                            ? 'local'
                            : j.outcome === 'edited'
                              ? 'warning'
                              : 'danger'
                        }
                      >
                        {j.outcome}
                      </Badge>
                      <Badge tone="neutral">{j.autonomyLevel}</Badge>
                      {j.disengagementCategory && (
                        <Badge tone="warning">{j.disengagementCategory}</Badge>
                      )}
                      <span style={{ fontSize: 12.5 }}>
                        Actor <code>{j.decidedByActorId}</code>
                      </span>
                    </div>
                    {j.diffSummary && (
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        {j.diffSummary}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      ) : (
        <Card tone="subtle" style={{ padding: 20 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>No process run selected yet</div>
          <div className="muted">
            Select a matter and a compiled process (<code>audit.company</code>, <code>deal.commercial</code>, or{' '}
            <code>audit.personal</code>) above to generate a cited Proof &amp; Gap Matrix and track L2/L3 autonomy.
          </div>
        </Card>
      )}
    </div>
  );
}
