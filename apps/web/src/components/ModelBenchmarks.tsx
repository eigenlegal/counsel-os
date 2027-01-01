import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Cloud,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type {
  EvalCase,
  EvalCaseRunResult,
  EvalRunReport,
  EvalRunTarget,
  EvalSettings,
  EvalSuite,
  LiveModelsResult,
  RpcMethod,
} from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { MarkdownContent } from './RichText';
import { Badge, Button, Card, ConfirmDialog, Disclosure, SelectField, Switch } from './ui/primitives';
import {
  addTarget,
  CASE_FILTERS,
  connectedIdOf,
  filterCases,
  privacyBadge,
  targetKeyOf,
  sharedCaseScores,
  topTargetKeys,
  caseGroup,
  type CaseFilter,
} from './benchmarkView';

export interface BenchmarkProviderItem {
  id: string;
  vendor: string;
  locality: string;
  capabilities?: { auth?: string };
}

export interface ModelBenchmarksProps {
  client: CounselClient;
  providers: BenchmarkProviderItem[];
  defaultProviderId: string | null;
  friendlyLabel: (p: { id: string; locality: string; capabilities?: { auth?: string } }) => string;
  onDefaultChanged: (nextDefaultId: string) => Promise<void> | void;
  onScoresUpdated: () => Promise<void> | void;
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(costUsd: number | null, locality: 'local' | 'cloud'): string {
  if (locality === 'local') return 'Free';
  if (costUsd === null) return '—';
  if (costUsd === 0) return '$0.00';
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 3)}`;
}

function pct(score: number | null): string {
  if (score === null) return '—';
  return `${Math.round(score * 100)}%`;
}

export function ModelBenchmarks({
  client,
  providers,
  defaultProviderId,
  friendlyLabel,
  onDefaultChanged,
  onScoresUpdated,
}: ModelBenchmarksProps) {
  const [suite, setSuite] = useState<EvalSuite | null>(null);
  const [practiceOutdated, setPracticeOutdated] = useState(false);
  const [report, setReport] = useState<EvalRunReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  /** Models that are not connected providers. They use the endpoint and key of a connected one. */
  const [extraTargets, setExtraTargets] = useState<EvalRunTarget[]>([]);
  const [settings, setSettings] = useState<EvalSettings | null>(null);
  const [filter, setFilter] = useState<CaseFilter>('all');
  const [pendingDelete, setPendingDelete] = useState<EvalCase | null>(null);
  const [modelSource, setModelSource] = useState('');
  const [modelDraft, setModelDraft] = useState('');
  const [liveModels, setLiveModels] = useState<Record<string, LiveModelsResult>>({});
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ completed: number; total: number; latestLabel?: string } | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const finishedRunsRef = useRef<Set<string>>(new Set());
  const onScoresUpdatedRef = useRef(onScoresUpdated);
  onScoresUpdatedRef.current = onScoresUpdated;

  const providerCapsById = useMemo(() => {
    const map = new Map<string, BenchmarkProviderItem>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const labelForTarget = (t: { providerId: string; modelId?: string }, fallbackLocality: string): string => {
    const live = providerCapsById.get(t.providerId);
    return friendlyLabel({
      id: connectedIdOf(t),
      locality: live?.locality ?? fallbackLocality,
      capabilities: live?.capabilities,
    });
  };

  useEffect(() => {
    setSelectedIds(prev => {
      const valid = prev.filter(id => providers.some(p => p.id === id));
      if (valid.length > 0) return valid;
      return providers.map(p => p.id);
    });
    setExtraTargets(prev =>
      prev.filter(t => providers.some(p => p.id === t.providerId) && !providers.some(p => p.id === connectedIdOf(t))),
    );
    setModelSource(prev => (providers.some(p => p.id === prev) ? prev : (providers[0]?.id ?? '')));
  }, [providers]);

  // Load the model list of the selected connection one time.
  useEffect(() => {
    const source = providers.find(p => p.id === modelSource);
    if (!source || liveModels[modelSource]) return;
    let cancelled = false;
    client
      .call<LiveModelsResult>('providers.listModels', { vendor: source.vendor, fromProviderId: source.id })
      .then(res => {
        if (!cancelled) setLiveModels(prev => ({ ...prev, [source.id]: res }));
      })
      .catch(() => {
        /* the user can still type a model id */
      });
    return () => {
      cancelled = true;
    };
  }, [client, modelSource, providers]);

  useEffect(() => {
    let cancelled = false;

    async function syncLastRun() {
      try {
        const lastRes = await client.call<{ report: EvalRunReport | null; activeRunId: string | null }>('evals.lastRun');
        if (cancelled) return;
        setReport(lastRes.report);
        // Guard against stale initial load restoring an already-finished runId (M5)
        if (lastRes.activeRunId && !finishedRunsRef.current.has(lastRes.activeRunId)) {
          setActiveRunId(lastRes.activeRunId);
        } else {
          setActiveRunId(null);
          setProgress(null);
        }
      } catch {
        /* ignore transient resync error */
      }
    }

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [suiteRes, lastRes] = await Promise.all([
          client.call<{ suite: EvalSuite; practiceOutdated: boolean; settings: EvalSettings }>('evals.suite'),
          client.call<{ report: EvalRunReport | null; activeRunId: string | null }>('evals.lastRun'),
        ]);
        if (cancelled) return;
        setSuite(suiteRes.suite);
        setSettings(suiteRes.settings);
        setPracticeOutdated(suiteRes.practiceOutdated);
        setReport(lastRes.report);
        if (lastRes.activeRunId && !finishedRunsRef.current.has(lastRes.activeRunId)) {
          setActiveRunId(lastRes.activeRunId);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();

    // Resync after WebSocket reconnect so missed eval.finished events never leave UI stuck (M5)
    const offStatus = client.onStatusChange(status => {
      if (status === 'connected') {
        void syncLastRun();
      }
    });

    const off = client.onNotification(notif => {
      if (notif.event === 'eval.suite.updated') {
        const payload = notif.payload as { suite?: EvalSuite; practiceOutdated?: boolean };
        if (payload?.suite) {
          setSuite(payload.suite);
          setPracticeOutdated(payload.practiceOutdated ?? false);
        }
      } else if (notif.event === 'eval.progress') {
        const p = notif.payload as {
          runId: string;
          completedSteps: number;
          totalSteps: number;
          latest?: EvalCaseRunResult;
        };
        if (finishedRunsRef.current.has(p.runId)) return;
        // Adopt runId if started by another window/tab so Run disables cleanly (M5)
        if (!activeRunIdRef.current) {
          setActiveRunId(p.runId);
        } else if (p.runId !== activeRunIdRef.current) {
          return;
        }
        setProgress({
          completed: p.completedSteps,
          total: p.totalSteps,
          latestLabel: p.latest ? `${connectedIdOf(p.latest)} · ${p.latest.caseTitle}` : undefined,
        });
      } else if (notif.event === 'eval.finished') {
        const p = notif.payload as { report?: EvalRunReport; runId?: string; error?: string };
        const finishedId = p.report?.runId ?? p.runId;
        if (finishedId) finishedRunsRef.current.add(finishedId);
        if (activeRunIdRef.current && finishedId && finishedId !== activeRunIdRef.current) return;
        setActiveRunId(null);
        setProgress(null);
        if (p.error) {
          setError(p.error);
        } else if (p.report) {
          setReport(p.report);
          setNotice(
            p.report.status === 'cancelled'
              ? 'Benchmark stopped.'
              : `Benchmark complete (${p.report.completedSteps} test ${p.report.completedSteps === 1 ? 'run' : 'runs'} completed).`,
          );
          void onScoresUpdatedRef.current();
        }
      }
    });

    return () => {
      cancelled = true;
      offStatus();
      off();
    };
  }, [client]);

  const sourceCounts = useMemo(() => {
    const counts = { builtin: 0, practice: 0, counterparty: 0, model: 0, usage: 0 };
    for (const c of suite?.cases ?? []) {
      if (c.source === 'builtin') counts.builtin += 1;
      else if (c.source === 'practice') counts.practice += 1;
      else if (c.source === 'counterparty') counts.counterparty += 1;
      else if (c.source === 'model_generated') counts.model += 1;
      else counts.usage += 1;
    }
    return counts;
  }, [suite]);

  const shared = useMemo(() => sharedCaseScores(report?.results ?? []), [report]);
  const topKeys = useMemo(() => topTargetKeys(report?.summaries ?? [], shared), [report, shared]);

  // Dynamic task columns present in this report (keeps core order + supports extra tasks — L6)
  const taskColumns = useMemo(() => {
    const core = ['review', 'redline', 'draft', 'research'];
    if (!report) return core;
    const extras = new Set<string>();
    for (const s of report.summaries) {
      for (const task of Object.keys(s.byTask)) {
        if (!core.includes(task)) extras.add(task);
      }
    }
    return [...core, ...extras];
  }, [report]);

  const resultsByCase = useMemo(() => {
    if (!report) return [];
    const grouped = new Map<string, { caseId: string; caseTitle: string; task: string; rows: EvalCaseRunResult[] }>();
    for (const r of report.results) {
      let entry = grouped.get(r.caseId);
      if (!entry) {
        entry = { caseId: r.caseId, caseTitle: r.caseTitle, task: r.task, rows: [] };
        grouped.set(r.caseId, entry);
      }
      entry.rows.push(r);
    }
    return [...grouped.values()];
  }, [report]);

  async function handleGenerate(useModel: boolean) {
    setGenerating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ suite: EvalSuite; practiceOutdated: boolean; modelCasesAdded?: number }>(
        'evals.generate',
        {
          includeCounterparties: true,
          useModel,
        },
      );
      setSuite(res.suite);
      setPracticeOutdated(false);
      if (useModel) {
        const added = res.modelCasesAdded ?? 0;
        setNotice(
          added > 0
            ? `Generated ${res.suite.cases.length} benchmark cases (added ${added} AI-tailored edge ${added === 1 ? 'case' : 'cases'} from Your Practice).`
            : `Refreshed ${res.suite.cases.length} benchmark cases (no additional AI edge cases were returned).`,
        );
      } else {
        setNotice(`Refreshed ${res.suite.cases.length} benchmark cases from Your Practice and workspace history.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  /** Runs a suite change and shows its result. */
  async function changeSuite(method: RpcMethod, params: Record<string, unknown>, done?: string) {
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ suite: EvalSuite }>(method, params);
      setSuite(res.suite);
      if (done) setNotice(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSyncFromUsage() {
    setGenerating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{
        suite: EvalSuite;
        practiceOutdated: boolean;
        added: number;
        skippedNoEvidence: number;
      }>('evals.syncFromUsage');
      setSuite(res.suite);
      setPracticeOutdated(res.practiceOutdated);
      const added =
        res.added > 0
          ? `Added ${res.added} ${res.added === 1 ? 'case' : 'cases'} from your work.`
          : 'No new cases. The suite already has your recent work.';
      const skipped =
        res.skippedNoEvidence > 0
          ? ` ${res.skippedNoEvidence} ${res.skippedNoEvidence === 1 ? 'correction has' : 'corrections have'} no usable before and after text, so no case was made.`
          : '';
      setNotice(added + skipped);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  async function handleRestoreDeleted() {
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ suite: EvalSuite; restoredCount?: number }>('evals.generate', {
        restoreDeleted: true,
      });
      setSuite(res.suite);
      const count = res.restoredCount ?? 0;
      setNotice(
        count > 0
          ? `Restored ${count} deleted ${count === 1 ? 'case' : 'cases'}.`
          : 'No deleted cases were available to restore.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAutoCapture(autoCapture: boolean) {
    setError(null);
    try {
      const res = await client.call<{ settings: EvalSettings }>('evals.settings', { autoCapture });
      setSettings(res.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleAddModel() {
    const next = { providerId: modelSource, modelId: modelDraft };
    const connected = providers.find(p => p.id === connectedIdOf({ ...next, modelId: modelDraft.trim() }));
    if (connected) {
      setSelectedIds(prev => (prev.includes(connected.id) ? prev : [...prev, connected.id]));
    } else {
      setExtraTargets(prev => addTarget(prev, next));
    }
    setModelDraft('');
  }

  async function handleRunBenchmark() {
    if (targetCount === 0) return;
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ runId: string; totalSteps: number }>('evals.run', {
        targets: [...selectedIds.map(providerId => ({ providerId })), ...extraTargets],
      });
      if (!finishedRunsRef.current.has(res.runId)) {
        setActiveRunId(res.runId);
        setProgress({ completed: 0, total: res.totalSteps });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancelBenchmark() {
    if (!activeRunId) return;
    try {
      const res = await client.call<{ cancelled: boolean }>('evals.cancel', { runId: activeRunId });
      if (!res.cancelled) {
        setActiveRunId(null);
        setProgress(null);
        // Reload last run so finished report appears immediately if finish event was missed (M5)
        const last = await client
          .call<{ report: EvalRunReport | null }>('evals.lastRun')
          .catch(() => ({ report: null }));
        if (last.report) setReport(last.report);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSetDefault(target: EvalRunTarget) {
    const providerId = connectedIdOf(target);
    setSwitchingId(providerId);
    setError(null);
    try {
      if (providers.some(p => p.id === providerId)) {
        await client.call('providers.setDefault', { id: providerId });
      } else {
        await client.call('providers.configure', {
          id: providerId,
          fromProviderId: target.providerId,
          makeDefault: true,
        });
      }
      setNotice(`Switched default AI model to ${labelForTarget({ providerId }, 'cloud')}.`);
      try {
        await onDefaultChanged(providerId);
      } catch {
        /* default already persisted cleanly; ignore secondary refresh error (M7) */
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingId(null);
    }
  }

  function toggleProviderSelection(id: string) {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }

  const targetCount = selectedIds.length + extraTargets.length;
  const visibleCases = filterCases(suite?.cases ?? [], filter);

  if (loading) {
    return <div className="muted">Loading your legal benchmark suite…</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <div className="onboard-error">{error}</div>}
      {notice && (
        <Card tone="forest" style={{ padding: '10px 14px', fontSize: 13 }}>
          {notice}
        </Card>
      )}

      {/* 1. Auto-Generated Benchmark Suite Card */}
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong>Auto-Generated Legal Benchmark Suite</strong>
              {suite && <Badge tone="neutral">{suite.cases.length} cases</Badge>}
              {practiceOutdated && <Badge tone="warning">Your Practice updated</Badge>}
            </div>
            <div className="muted" style={{ marginTop: 4 }}>
              Built automatically from{' '}
              <strong>
                {sourceCounts.builtin} core legal {sourceCounts.builtin === 1 ? 'case' : 'cases'}
              </strong>
              {sourceCounts.usage > 0 ? ` · ${sourceCounts.usage} from your usage` : ''}
              {sourceCounts.practice > 0
                ? ` · ${sourceCounts.practice} ${sourceCounts.practice === 1 ? 'rule' : 'rules'} from Your Practice`
                : ''}
              {sourceCounts.counterparty > 0
                ? ` · ${sourceCounts.counterparty} counterparty ${sourceCounts.counterparty === 1 ? 'history' : 'histories'}`
                : ''}
              {sourceCounts.model > 0
                ? ` · ${sourceCounts.model} AI edge ${sourceCounts.model === 1 ? 'case' : 'cases'}`
                : ''}
              . Saved in <code>evals/suite.json</code>.
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              size="sm"
              variant="primary"
              disabled={generating || Boolean(activeRunId)}
              onClick={() => void handleSyncFromUsage()}
            >
              <RefreshCw size={13} />
              Refresh from Usage
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={generating || Boolean(activeRunId)}
              onClick={() => void handleGenerate(false)}
            >
              <RefreshCw size={13} />
              {generating ? 'Refreshing…' : 'Refresh from Your Practice'}
            </Button>
            {providers.length > 0 && (
              <Button
                size="sm"
                variant="secondary"
                disabled={generating || Boolean(activeRunId)}
                onClick={() => void handleGenerate(true)}
              >
                <Sparkles size={13} />
                Add AI Edge Cases
              </Button>
            )}
          </div>
        </div>

        {settings && (
          <label className="eval-setting" htmlFor="eval-auto-capture">
            <Switch
              id="eval-auto-capture"
              aria-label="Save benchmark cases from my work"
              checked={settings.autoCapture}
              onCheckedChange={next => void handleAutoCapture(next)}
            />
            <span>
              <strong>Save benchmark cases from my work</strong>
              <span className="muted">
                {' '}
                — your edits, rejections, and completed tasks become private test cases on this computer.
              </span>
            </span>
          </label>
        )}

        {suite && suite.cases.length > 0 && (
          <Disclosure
            title={`Inspect all ${suite.cases.length} test cases & grading rubrics`}
            subtitle="Every score comes from transparent, inspectable checks — never an opaque rating"
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="eval-filters" role="group" aria-label="Filter cases by source">
                {CASE_FILTERS.map(f => (
                  <Button
                    key={f.id}
                    size="sm"
                    variant={filter === f.id ? 'primary' : 'secondary'}
                    aria-pressed={filter === f.id}
                    onClick={() => setFilter(f.id)}
                  >
                    {f.label} ({filterCases(suite.cases, f.id).length})
                  </Button>
                ))}
                {(suite.dismissedIds?.length ?? 0) > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(activeRunId)}
                    onClick={() => void handleRestoreDeleted()}
                  >
                    Restore deleted cases
                  </Button>
                )}
              </div>
              {visibleCases.length === 0 && (
                <div className="muted">
                  {filter === 'usage'
                    ? 'No cases from your usage yet. Edit or reject an AI draft, or complete a review, and a case appears here.'
                    : 'No cases from this source.'}
                </div>
              )}
              {visibleCases.map(c => (
                <div
                  key={c.id}
                  style={{
                    opacity: c.enabled ? 1 : 0.6,
                    padding: '10px 12px',
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13.5 }}>{c.title}</strong>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {caseGroup(c) === 'usage' && <Badge tone="local">From Your Usage</Badge>}
                      <Badge tone="neutral">{c.task}</Badge>
                      <Badge tone={c.source === 'practice' ? 'local' : 'neutral'}>{c.sourceLabel}</Badge>
                      {c.capturedAt && (
                        <span className="muted">{new Date(c.capturedAt).toLocaleDateString()}</span>
                      )}
                      <Badge tone={privacyBadge(c.locality).tone}>
                        {c.locality === 'standard' ? <Cloud size={11} /> : <Lock size={11} />}{' '}
                        {privacyBadge(c.locality).label}
                      </Badge>
                      <Switch
                        aria-label={`Include "${c.title}" in benchmarks`}
                        checked={c.enabled}
                        disabled={Boolean(activeRunId)}
                        onCheckedChange={enabled => void changeSuite('evals.updateCase', { caseId: c.id, enabled })}
                      />
                      <button
                        type="button"
                        className="ui-icon-btn"
                        aria-label={`Delete "${c.title}"`}
                        disabled={Boolean(activeRunId)}
                        onClick={() => setPendingDelete(c)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                  <div className="muted">{c.prompt}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                    {c.checks.map(chk => (
                      <span
                        key={chk.id}
                        style={{
                          fontSize: 12,
                          padding: '2px 8px',
                          borderRadius: 999,
                          background: 'var(--surface-subtle)',
                          border: '1px solid var(--border)',
                          color: 'var(--ink-secondary)',
                        }}
                      >
                        ✓ {chk.label}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Disclosure>
        )}
      </Card>

      {/* 2. Provider Picker & Run Bar */}
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <strong>Compare Connected Models</strong>
            <div className="muted" style={{ marginTop: 3 }}>
              Select the models you want to test side-by-side on the exact same legal cases.
            </div>
          </div>
          {activeRunId ? (
            <Button size="sm" variant="danger" onClick={() => void handleCancelBenchmark()}>
              <Square size={12} /> Stop Benchmark
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={targetCount === 0 || providers.length === 0}
              onClick={() => void handleRunBenchmark()}
            >
              <Play size={12} /> Run Benchmark ({targetCount} {targetCount === 1 ? 'model' : 'models'})
            </Button>
          )}
        </div>

        {providers.length === 0 ? (
          <div className="muted">
            Connect at least one AI model in <strong>Models &amp; Setup</strong> to run your benchmark suite.
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {providers.map(p => {
              const checked = selectedIds.includes(p.id);
              return (
                <label
                  key={p.id}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '7px 12px',
                    borderRadius: 'var(--radius-sm)',
                    border: `1px solid ${checked ? 'var(--forest)' : 'var(--border)'}`,
                    background: checked ? 'var(--forest-soft)' : 'var(--surface-subtle)',
                    cursor: activeRunId ? 'not-allowed' : 'pointer',
                    fontSize: 13,
                    fontWeight: checked ? 600 : 500,
                  }}
                >
                  <input
                    type="checkbox"
                    className="eval-checkbox"
                    checked={checked}
                    disabled={Boolean(activeRunId)}
                    onChange={() => toggleProviderSelection(p.id)}
                  />
                  <span>{friendlyLabel(p)}</span>
                  {p.id === defaultProviderId && <Badge tone="local">Default</Badge>}
                </label>
              );
            })}
            {extraTargets.map(t => (
              <span key={targetKeyOf(t)} className="eval-extra-target">
                <span>{labelForTarget(t, 'cloud')}</span>
                <button
                  type="button"
                  className="ui-icon-btn"
                  aria-label={`Remove ${t.modelId} from the comparison`}
                  disabled={Boolean(activeRunId)}
                  onClick={() => setExtraTargets(prev => prev.filter(x => x !== t))}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}

        {providers.length > 0 && (
          <form
            className="eval-add-model"
            onSubmit={e => {
              e.preventDefault();
              handleAddModel();
            }}
          >
            <span className="muted">Add a model from</span>
            <SelectField
              aria-label="Connection for the added model"
              value={modelSource}
              onValueChange={setModelSource}
              options={providers.map(p => ({ value: p.id, label: friendlyLabel(p) }))}
            />
            <input
              type="text"
              className="eval-model-input"
              aria-label="Model id"
              placeholder="Model id"
              list="eval-model-options"
              value={modelDraft}
              onChange={e => setModelDraft(e.target.value)}
            />
            <datalist id="eval-model-options">
              {(liveModels[modelSource]?.models ?? []).map(m => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </datalist>
            <Button size="sm" variant="secondary" type="submit" disabled={!modelDraft.trim() || Boolean(activeRunId)}>
              <Plus size={13} /> Add Model
            </Button>
          </form>
        )}

        {providers.length === 1 && (
          <div className="muted">
            Tip: Add a second model above, or connect another provider (for example, local Ollama) in{' '}
            <strong>Models &amp; Setup</strong>, to compare quality, speed, and cost side-by-side.
          </div>
        )}

        <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Shield size={13} style={{ color: 'var(--forest)', flexShrink: 0 }} />
          <span>
            Privacy boundary enforced automatically: the matter&apos;s current privacy setting is checked before each test. Any Local Only case is skipped on cloud models.
          </span>
        </div>

        {progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} role="status" aria-live="polite">
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span>
                Running benchmark: <strong>{progress.completed}</strong> of <strong>{progress.total}</strong> test runs
              </span>
              {progress.latestLabel && <span className="muted">{progress.latestLabel}</span>}
            </div>
            <div className="eval-progress-track">
              <div
                className="eval-progress-fill"
                style={{
                  width: `${progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0}%`,
                }}
              />
            </div>
          </div>
        )}
      </Card>

      {/* 3. Side-by-Side Comparison Matrix */}
      {report && report.summaries.length > 0 && (
        <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong>Side-by-Side Model Comparison</strong>
              <div className="muted" style={{ marginTop: 2 }}>
                Last run {new Date(report.finishedAt ?? report.startedAt).toLocaleString()} ·{' '}
                {report.completedSteps} of {report.totalSteps} test runs
              </div>
              {shared?.partial && (
                <div className="muted" style={{ marginTop: 2 }}>
                  Some models did not run every case. Top Score uses the {shared.cases}{' '}
                  {shared.cases === 1 ? 'case' : 'cases'} that all models ran.
                </div>
              )}
            </div>
            <Badge tone={report.status === 'completed' ? 'local' : 'warning'}>
              {report.status === 'completed' ? 'Completed' : report.status}
            </Badge>
          </div>

          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Overall</th>
                  <th title="Cases from your edits, rejections, and completed work">Your Usage</th>
                  <th title="Cases from your edits and rejections only">Your Corrections</th>
                  <th>Median Speed</th>
                  <th>Total Cost</th>
                  <th>Privacy Skips</th>
                  {taskColumns.map(t => (
                    <th key={t}>{t.charAt(0).toUpperCase() + t.slice(1)}</th>
                  ))}
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {report.summaries.map(row => {
                  const connectedId = connectedIdOf(row);
                  const isDefault = connectedId === defaultProviderId;
                  const isTop = topKeys.has(targetKeyOf(row));
                  const isConnected = providers.some(p => p.id === row.providerId);
                  const attempted = row.completedCases + row.failedCases;
                  return (
                    <tr key={targetKeyOf(row)}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{labelForTarget(row, row.locality)}</strong>
                          {isTop && <Badge tone="local">Top Score</Badge>}
                          {row.failedCases > 0 && (
                            <Badge tone="danger">
                              {row.failedCases}/{attempted} failed
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="eval-score-cell">
                          <strong>{pct(row.overallScore)}</strong>
                          {row.overallScore !== null && (
                            <div className="eval-score-bar">
                              <div
                                className="eval-score-bar-fill"
                                style={{ width: `${Math.round(row.overallScore * 100)}%` }}
                              />
                            </div>
                          )}
                        </div>
                        {shared?.partial && shared.scores.has(targetKeyOf(row)) && (
                          <div className="muted" style={{ whiteSpace: 'nowrap' }}>
                            {pct(shared.scores.get(targetKeyOf(row))!)} on shared cases
                          </div>
                        )}
                      </td>
                      <td>{pct(row.usageScore ?? null)}</td>
                      <td>{pct(row.disengagementScore ?? null)}</td>
                      <td>{formatDuration(row.medianMs)}</td>
                      <td>{formatCost(row.totalCostUsd, row.locality)}</td>
                      <td>{row.skippedPrivacyCases}</td>
                      {taskColumns.map(t => (
                        <td key={t}>{pct(row.byTask[t]?.meanScore ?? null)}</td>
                      ))}
                      <td style={{ textAlign: 'right' }}>
                        {isDefault ? (
                          <span className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Check size={13} style={{ color: 'var(--forest)' }} /> Default
                          </span>
                        ) : isConnected ? (
                          <Button
                            size="sm"
                            variant={isTop ? 'primary' : 'secondary'}
                            disabled={switchingId === connectedId}
                            onClick={() => void handleSetDefault(row)}
                          >
                            {switchingId === connectedId ? 'Switching…' : 'Set Default'}
                          </Button>
                        ) : (
                          <span className="muted">Not connected</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 4. Per-Case Proof & Response Inspector */}
          {resultsByCase.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <strong style={{ fontSize: 13.5 }}>Per-Case Grading Breakdown</strong>
              {resultsByCase.map(group => {
                const summaryLine = group.rows
                  .map(r => `${connectedIdOf(r).split('/').pop()}: ${r.status === 'completed' ? pct(r.score) : r.status}`)
                  .join(' · ');
                return (
                  <Disclosure
                    key={group.caseId}
                    title={`${group.caseTitle} (${group.task})`}
                    subtitle={summaryLine}
                  >
                    <div className="eval-case-grid">
                      {group.rows.map(r => (
                        <div key={`${group.caseId}-${targetKeyOf(r)}`} className="eval-case-col">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <strong style={{ fontSize: 13 }}>
                              {labelForTarget(
                                r,
                                report.summaries.find(s => targetKeyOf(s) === targetKeyOf(r))?.locality ?? 'cloud',
                              )}
                            </strong>
                            <Badge
                              tone={
                                r.status === 'completed'
                                  ? (r.score ?? 0) >= 0.8
                                    ? 'local'
                                    : (r.score ?? 0) >= 0.5
                                      ? 'warning'
                                      : 'danger'
                                  : r.status === 'failed'
                                    ? 'danger'
                                    : 'neutral'
                              }
                            >
                              {r.status === 'completed'
                                ? `${pct(r.score)} · ${formatDuration(r.durationMs)}`
                                : r.status === 'skipped_privacy'
                                  ? 'Skipped (Privacy)'
                                  : r.status}
                            </Badge>
                          </div>

                          {r.error && <div className="muted">{r.error}</div>}

                          {r.checks.length > 0 && (
                            <ul className="eval-check-list">
                              {r.checks.map(chk => (
                                <li key={chk.id} className={chk.passed ? 'is-pass' : 'is-fail'}>
                                  {chk.passed ? (
                                    <CheckCircle2 size={13} style={{ color: 'var(--forest)', flexShrink: 0 }} />
                                  ) : (
                                    <XCircle size={13} style={{ color: 'var(--danger)', flexShrink: 0 }} />
                                  )}
                                  <span>
                                    <strong>{chk.label}</strong>
                                    <span className="muted"> — {chk.detail}</span>
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}

                          {r.responseText && (
                            <Disclosure title="View model response">
                              <div className="eval-response-box">
                                <MarkdownContent content={r.responseText} />
                              </div>
                            </Disclosure>
                          )}
                        </div>
                      ))}
                    </div>
                  </Disclosure>
                );
              })}
            </div>
          )}
        </Card>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={open => {
          if (!open) setPendingDelete(null);
        }}
        title="Delete this benchmark case?"
        description={
          pendingDelete && (pendingDelete.source === 'custom' || pendingDelete.source === 'model_generated') ? (
            <>
              &ldquo;{pendingDelete.title}&rdquo; will be permanently removed from the suite. To keep the case but not
              run it, turn it off instead.
            </>
          ) : (
            <>
              &ldquo;{pendingDelete?.title}&rdquo; leaves the suite, and a refresh does not add it again. To keep the
              case but not run it, turn it off.
            </>
          )
        }
        confirmLabel="Delete Case"
        confirmVariant="danger"
        onConfirm={async () => {
          if (pendingDelete) await changeSuite('evals.deleteCase', { caseId: pendingDelete.id });
        }}
      />
    </div>
  );
}
