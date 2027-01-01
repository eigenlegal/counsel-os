import { useCallback, useEffect, useRef, useState } from 'react';
import type { MatterLocality, VaultKind } from '@counsel-os/contracts';
import type { CounselClient } from './client';

export interface ProcessSummaryView {
  processId: string;
  name: string;
  description: string;
  taskClass: string;
  supportedVaultKinds?: VaultKind[];
  lawPackId: string;
  lawPackVersion: string;
  domain: string;
  normSourceCount: number;
  clockRuleCount: number;
  verifierCount: number;
  artifactGeneratorCount: number;
}

export interface ProofGapFactLinkView {
  id: string;
  content: string;
  epistemicStatus: string;
  sha256: string;
  sourceUri: string;
}

export interface ProofGapNormLinkView {
  id: string;
  citation: string;
  title?: string;
  jurisdiction: string;
  hierarchy: string;
  verificationStatus: string;
}

export interface ProofGapCitationView {
  factId: string;
  sourceUri: string;
  label: string;
  quote: string;
  before: string;
  after: string;
  location?: string;
  claim?: string;
}

export interface ProcessItemDecisionView {
  targetKind: 'finding' | 'clock';
  targetId: string;
  decision: 'approve' | 'edit' | 'reject';
  outcome: string;
  judgmentId: string;
  actorId: string;
  decidedAt: string;
  disengagementCategory?: string;
  rationale?: string;
  editedSummary?: string;
  correctedDeadline?: string;
}

export interface ProcessClockView {
  id: string;
  triggerEvent: string;
  computedDeadline: string;
  consequenceSeverity: string;
  status: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface ProcessPreflightView {
  matterId: string;
  effectiveLocality: MatterLocality;
  code:
    | 'ready'
    | 'no_provider'
    | 'no_allowed_provider'
    | 'requested_provider_blocked'
    | 'requested_provider_unknown'
    | 'matter_not_permitted';
  selected?: { id: string; locality: 'local' | 'cloud' };
  reason?: string;
  providers: Array<{
    id: string;
    vendor: string;
    locality: 'local' | 'cloud';
    allowed: boolean;
    blockedReason?: string;
  }>;
  /** False when the local model server does not answer. Null when the check does not apply. */
  localServerReachable: boolean | null;
}

export interface ProofGapIngestionIssueView {
  path: string;
  kind: string;
  message: string;
  extension?: string;
  byteLength?: number;
}

export interface ProcessFindingView {
  id: string;
  verifierId: string;
  verifierName: string;
  title: string;
  summary: string;
  status: string;
  severity: string;
  blocking: boolean;
  factIds: string[];
  facts?: ProofGapFactLinkView[];
  normIds: string[];
  norms?: ProofGapNormLinkView[];
  clockIds?: string[];
  citations?: ProofGapCitationView[];
  remediationActs: Array<{
    actId: string;
    kind: string;
    title?: string;
    status: string;
    artifactPaths: string[];
    receiptHash?: string;
  }>;
  provenanceReceiptHash: string;
  evidence?: Record<string, unknown>;
}

export interface ProcessRunSnapshot {
  runId: string;
  processId: string;
  lawPackId: string;
  lawPackVersion: string;
  taskClass: string;
  vaultId: string;
  matterId: string;
  status: 'pending' | 'running' | 'awaiting_approval' | 'completed' | 'rejected' | 'failed';
  currentStage: string | null;
  completedStages: string[];
  factIds?: string[];
  normIds?: string[];
  clockIds?: string[];
  positionIds?: string[];
  verifierPolicyPassed: boolean | null;
  itemDecisions?: ProcessItemDecisionView[];
  requestedProviderId?: string;
  semanticExtraction?: {
    status: 'ok' | 'not_run' | 'error';
    providerId?: string;
    modelLocality?: 'local' | 'cloud';
    reason?: string;
    groundingIssueCount: number;
  } | null;
  matrix: {
    matrixArtifactPath: string;
    matrixMarkdownPath: string;
    matrixReceiptHash: string;
    ingestionIssues?: ProofGapIngestionIssueView[];
    summary: {
      totalFindings: number;
      passed: number;
      failed: number;
      warned: number;
      notApplicable: number;
      blockingFailures: number;
      bySeverity?: {
        critical: number;
        high: number;
        medium: number;
        low: number;
        info: number;
      };
    };
    findings: ProcessFindingView[];
  } | null;
  gate: {
    status: 'pending' | 'auto_executed' | 'approved' | 'edited' | 'partially_approved' | 'rejected';
    reason?: string;
    vaultAutonomyCeiling: 'L1' | 'L2' | 'L3';
    verifierPolicyPassed: boolean;
    matterInteractionMode?: 'working' | 'supervised' | 'advisory';
    pendingActIds: string[];
    decidedByActorId?: string;
    decision?: string;
    judgmentIds: string[];
    decidedAt?: string;
    rationale?: string;
  } | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface ProcessListResponse {
  lawPacks: Array<{ id: string; version: string; name: string; domain: string }>;
  processes: ProcessSummaryView[];
  partnerConnectors: Array<{
    id: string;
    name: string;
    publisher: string;
    domain: string;
    authType: 'none' | 'api_key' | 'oauth';
    locality: 'local' | 'cloud';
  }>;
  runs: ProcessRunSnapshot[];
}

/** An out-of-date deadline in a pending Act. The daemon refuses to approve that Act. */
export interface StaleDraftView {
  actId: string;
  clockId: string;
  triggerEvent: string;
  draftedDeadline: string;
  /** Null when the date was rejected or replaced. */
  currentDeadline: string | null;
}

export interface ProcessRunViewResponse {
  run: ProcessRunSnapshot;
  events: Array<{
    seq: number;
    runId: string;
    type: string;
    stage?: string;
    timestamp: string;
    payload: Record<string, unknown>;
  }>;
  acts: Array<{
    id: string;
    kind: string;
    title?: string;
    status: string;
    artifactPaths: string[];
    receiptHash?: string;
    executedByActorId?: string;
    disengagementRef?: string;
  }>;
  clocks: ProcessClockView[];
  judgments: Array<{
    id: string;
    outcome: string;
    autonomyLevel: 'L2' | 'L3';
    decidedByActorId: string;
    disengagementCategory?: string;
    diffSummary?: string;
    createdAt?: string;
  }>;
  staleDrafts: StaleDraftView[];
}

export interface DisengagementRateView {
  taskClass: string;
  window: {
    from: string | null;
    to: string;
    days: number | null;
  };
  totalJudgments: number;
  judgedRuns: number;
  acceptedAsIs: number;
  edited: number;
  rejected: number;
  disengagements: number;
  disengagementRate: number;
  per100Runs: number;
  verifierPassRate: number | null;
  byCategory: Record<string, number>;
  byAutonomyLevel: { L2: number; L3: number };
  byTaskClass: Array<{
    taskClass: string;
    totalJudgments: number;
    judgedRuns: number;
    acceptedAsIs: number;
    edited: number;
    rejected: number;
    disengagements: number;
    disengagementRate: number;
    per100Runs: number;
  }>;
}

/**
 * Desktop UI hook driving compiled `@counsel-os/processes` runs and live
 * Disengagement telemetry over the daemon's identical `process.list`,
 * `process.run`, `process.status`, `process.approve`, and
 * `kernel.disengagementRate` WebSocket/HTTP RPC surface.
 */
export function useProcessRunner(
  client: CounselClient | null,
  opts: { matterId?: string; days?: number } = {},
) {
  const [processes, setProcesses] = useState<ProcessSummaryView[]>([]);
  const [runs, setRuns] = useState<ProcessRunSnapshot[]>([]);
  const [activeRun, setActiveRun] = useState<ProcessRunViewResponse | null>(null);
  const [disengagementStats, setDisengagementStats] = useState<DisengagementRateView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The run that this window started. It identifies the live events before the RPC returns. */
  const startedRef = useRef<{ processId: string; matterId: string } | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRun?.run.runId ?? null;

  const refreshDisengagementStats = useCallback(async () => {
    if (!client) return;
    try {
      const stats = await client.getDisengagementRate<DisengagementRateView>({
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        sync: true,
      });
      setDisengagementStats(stats);
    } catch {
      /* non-fatal if daemon hasn't loaded kernel yet */
    }
  }, [client, opts.days]);

  const refresh = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    setError(null);
    try {
      const [res, stats] = await Promise.all([
        client.listProcesses<ProcessListResponse>(opts.matterId ? { matterId: opts.matterId } : {}),
        client
          .getDisengagementRate<DisengagementRateView>({
            ...(opts.days !== undefined ? { days: opts.days } : {}),
            sync: true,
          })
          .catch(() => null),
      ]);
      setProcesses(res.processes);
      setRuns(res.runs);
      if (stats) setDisengagementStats(stats);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, opts.matterId, opts.days]);

  const runProcess = useCallback(
    async (params: {
      processId: string;
      matterId?: string;
      runId?: string;
      forceGate?: boolean;
      providerId?: string;
      inputs?: Record<string, unknown>;
    }): Promise<ProcessRunViewResponse> => {
      if (!client) throw new Error('Daemon client is not connected.');
      const matterId = params.matterId ?? opts.matterId;
      if (!matterId) throw new Error('matterId is required to execute a compiled process.');
      setLoading(true);
      setError(null);
      startedRef.current = { processId: params.processId, matterId };
      try {
        const view = await client.runProcess<ProcessRunViewResponse>({
          processId: params.processId,
          matterId,
          runId: params.runId,
          forceGate: params.forceGate,
          providerId: params.providerId,
          inputs: params.inputs,
        });
        setActiveRun(view);
        setRuns(prev => [view.run, ...prev.filter(r => r.runId !== view.run.runId)]);
        void refreshDisengagementStats();
        return view;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        throw err;
      } finally {
        startedRef.current = null;
        setLoading(false);
      }
    },
    [client, opts.matterId, refreshDisengagementStats],
  );

  const fetchRunStatus = useCallback(
    async (runId: string, matterId?: string): Promise<ProcessRunViewResponse> => {
      if (!client) throw new Error('Daemon client is not connected.');
      const view = await client.getProcessStatus<ProcessRunViewResponse>({
        runId,
        matterId: matterId ?? opts.matterId,
      });
      setActiveRun(view);
      setRuns(prev => [view.run, ...prev.filter(r => r.runId !== view.run.runId)]);
      return view;
    },
    [client, opts.matterId],
  );

  const approveGate = useCallback(
    async (params: {
      runId: string;
      matterId?: string;
      decision: 'approve' | 'edit' | 'reject';
      actId?: string;
      editedContent?: string;
      disengagementCategory?: string;
      rationale?: string;
      acknowledgeDrift?: boolean;
      actor?: { id?: string; name: string; capacity?: string; jurisdiction?: string };
    }) => {
      if (!client) throw new Error('Daemon client is not connected.');
      setLoading(true);
      setError(null);
      try {
        const res = await client.approveProcessGate<{
          run: ProcessRunSnapshot;
          events: ProcessRunViewResponse['events'];
          outcome: string;
          judgments: ProcessRunViewResponse['judgments'];
        }>({
          ...params,
          matterId: params.matterId ?? opts.matterId,
        });
        setRuns(prev => [res.run, ...prev.filter(r => r.runId !== res.run.runId)]);
        const refreshed = await client.getProcessStatus<ProcessRunViewResponse>({
          runId: res.run.runId,
          matterId: res.run.matterId,
        });
        setActiveRun(refreshed);
        await refreshDisengagementStats();
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [client, opts.matterId, refreshDisengagementStats],
  );

  const decideItem = useCallback(
    async (params: {
      runId: string;
      matterId: string;
      targetKind: 'finding' | 'clock';
      targetId: string;
      decision: 'approve' | 'edit' | 'reject';
      editedSummary?: string;
      correctedDeadline?: string;
      disengagementCategory?: string;
      rationale?: string;
      acknowledgeDrift?: boolean;
    }): Promise<void> => {
      if (!client) throw new Error('Daemon client is not connected.');
      await client.decideProcessItem(params);
      await Promise.all([fetchRunStatus(params.runId, params.matterId), refreshDisengagementStats()]);
    },
    [client, fetchRunStatus, refreshDisengagementStats],
  );

  useEffect(() => {
    if (!client) return;
    void refresh();
    const unsub = client.onNotification(notif => {
      if (notif.event === 'kernel.judgment.recorded') {
        void refreshDisengagementStats();
        return;
      }
      if (notif.event !== 'process.event' && notif.event !== 'process.updated') return;
      const payload = notif.payload as { run?: ProcessRunSnapshot } | null;
      const updated = payload?.run;
      if (!updated) return;
      if (opts.matterId && updated.matterId !== opts.matterId) return;
      setRuns(prev => [updated, ...prev.filter(r => r.runId !== updated.runId)]);
      const started = startedRef.current;
      const isNewRun =
        started !== null &&
        updated.status === 'running' &&
        updated.processId === started.processId &&
        updated.matterId === started.matterId;
      setActiveRun(prev => {
        if (prev?.run.runId === updated.runId) return { ...prev, run: updated };
        // Show the live progress of a run that this window started.
        return isNewRun ? { run: updated, events: [], acts: [], clocks: [], judgments: [], staleDrafts: [] } : prev;
      });
      if (notif.event === 'process.updated') {
        void refreshDisengagementStats();
        // The notification has no Acts or Clocks, so read the complete view.
        if (activeRunIdRef.current === updated.runId) {
          fetchRunStatus(updated.runId, updated.matterId).catch(() => {
            /* The run record above is already current. */
          });
        }
      }
    });
    return unsub;
  }, [client, opts.matterId, refresh, refreshDisengagementStats, fetchRunStatus]);

  return {
    processes,
    runs,
    activeRun,
    disengagementStats,
    loading,
    error,
    refresh,
    refreshDisengagementStats,
    runProcess,
    fetchRunStatus,
    approveGate,
    decideItem,
  };
}

/** Asks the daemon which model a run on this matter will use. It never sends document text. */
export function useProcessPreflight(
  client: CounselClient | null,
  params: {
    matterId: string;
    /** The model that the user selected for this run, or null for the automatic choice. */
    providerId: string | null;
    /** The model in the page header. The automatic choice uses it when the matter permits it. */
    preferredProviderId: string | null;
    policyKey: string;
  },
) {
  const [preflight, setPreflight] = useState<ProcessPreflightView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const requestRef = useRef(0);

  const check = useCallback(async () => {
    const request = ++requestRef.current;
    if (!client || !params.matterId) {
      setPreflight(null);
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const ask = (providerId: string | null) =>
        client.preflightProcess<ProcessPreflightView>({
          matterId: params.matterId,
          ...(providerId ? { providerId } : {}),
        });
      let res = await ask(params.providerId ?? params.preferredProviderId);
      if (!params.providerId && params.preferredProviderId && !res.selected) res = await ask(null);
      if (request === requestRef.current) setPreflight(res);
    } catch (err) {
      if (request !== requestRef.current) return;
      setPreflight(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === requestRef.current) setChecking(false);
    }
  }, [client, params.matterId, params.providerId, params.preferredProviderId]);

  // A different matter or policy makes the old answer wrong, so clear it first.
  useEffect(() => {
    setPreflight(null);
    void check();
  }, [check, params.policyKey]);

  return { preflight, error, checking, check };
}
