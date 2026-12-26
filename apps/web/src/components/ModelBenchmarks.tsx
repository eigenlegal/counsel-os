import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Play,
  RefreshCw,
  Shield,
  Sparkles,
  Square,
  XCircle,
} from 'lucide-react';
import type { EvalCaseRunResult, EvalRunReport, EvalSuite } from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { MarkdownContent } from './RichText';
import { Badge, Button, Card, Disclosure } from './ui/primitives';

export interface BenchmarkProviderItem {
  id: string;
  vendor: string;
  locality: string;
}

export interface ModelBenchmarksProps {
  client: CounselClient;
  providers: BenchmarkProviderItem[];
  defaultProviderId: string | null;
  friendlyLabel: (p: { id: string; locality: string }) => string;
  onDefaultChanged: (nextDefaultId: string) => Promise<void> | void;
  onScoresUpdated: () => Promise<void> | void;
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(costUsd: number | null, locality: 'local' | 'cloud'): string {
  if (locality === 'local') return 'Free (Local)';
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

  // Keep default selection synced to configured providers when providers list loads/changes
  useEffect(() => {
    setSelectedIds(prev => {
      const valid = prev.filter(id => providers.some(p => p.id === id));
      if (valid.length > 0) return valid;
      return providers.map(p => p.id);
    });
  }, [providers]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [suiteRes, lastRes] = await Promise.all([
          client.call<{ suite: EvalSuite; practiceOutdated: boolean }>('evals.suite'),
          client.call<{ report: EvalRunReport | null; activeRunId: string | null }>('evals.lastRun'),
        ]);
        if (cancelled) return;
        setSuite(suiteRes.suite);
        setPracticeOutdated(suiteRes.practiceOutdated);
        setReport(lastRes.report);
        if (lastRes.activeRunId) {
          setActiveRunId(lastRes.activeRunId);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();

    const off = client.onNotification(notif => {
      if (notif.event === 'eval.suite.updated') {
        const payload = notif.payload as { suite?: EvalSuite };
        if (payload?.suite) {
          setSuite(payload.suite);
          setPracticeOutdated(false);
        }
      } else if (notif.event === 'eval.progress') {
        const p = notif.payload as {
          runId: string;
          completedSteps: number;
          totalSteps: number;
          latest?: EvalCaseRunResult;
        };
        if (activeRunIdRef.current && p.runId !== activeRunIdRef.current) return;
        setProgress({
          completed: p.completedSteps,
          total: p.totalSteps,
          latestLabel: p.latest ? `${p.latest.providerId} · ${p.latest.caseTitle}` : undefined,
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
              : `Benchmark complete (${p.report.completedSteps} checks scored).`,
          );
          void onScoresUpdatedRef.current();
        }
      }
    });

    return () => {
      cancelled = true;
      off();
    };
  }, [client]);

  const sourceCounts = useMemo(() => {
    const counts = { builtin: 0, practice: 0, counterparty: 0, model: 0 };
    for (const c of suite?.cases ?? []) {
      if (c.source === 'builtin') counts.builtin += 1;
      else if (c.source === 'practice') counts.practice += 1;
      else if (c.source === 'counterparty') counts.counterparty += 1;
      else counts.model += 1;
    }
    return counts;
  }, [suite]);

  const bestProviderId = useMemo(() => {
    if (!report) return null;
    const scored = report.summaries.filter(s => s.overallScore !== null && s.completedCases > 0);
    if (scored.length === 0) return null;
    return scored.reduce((a, b) => ((b.overallScore ?? 0) > (a.overallScore ?? 0) ? b : a)).providerId;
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
      const res = await client.call<{ suite: EvalSuite; practiceOutdated: boolean }>('evals.generate', {
        includeCounterparties: true,
        useModel,
      });
      setSuite(res.suite);
      setPracticeOutdated(false);
      setNotice(
        useModel
          ? `Generated ${res.suite.cases.length} benchmark cases (including AI-tailored edge cases from Your Practice).`
          : `Refreshed ${res.suite.cases.length} benchmark cases from Your Practice and workspace history.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  async function handleRunBenchmark() {
    if (selectedIds.length === 0) return;
    setError(null);
    setNotice(null);
    try {
      const res = await client.call<{ runId: string; totalSteps: number }>('evals.run', {
        providerIds: selectedIds,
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
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSetDefault(providerId: string) {
    setSwitchingId(providerId);
    setError(null);
    try {
      await client.call('providers.setDefault', { id: providerId });
      await onDefaultChanged(providerId);
      setNotice(`Switched default AI model to ${providerId}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingId(null);
    }
  }

  function toggleProviderSelection(id: string) {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }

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
              <strong>{sourceCounts.builtin} core legal checks</strong>
              {sourceCounts.practice > 0 ? ` · ${sourceCounts.practice} rules from Your Practice` : ''}
              {sourceCounts.counterparty > 0 ? ` · ${sourceCounts.counterparty} counterparty histories` : ''}
              {sourceCounts.model > 0 ? ` · ${sourceCounts.model} AI edge cases` : ''}. Saved as plain JSON in{' '}
              <code>evals/suite.json</code>.
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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

        {suite && suite.cases.length > 0 && (
          <Disclosure
            title={`Inspect all ${suite.cases.length} test cases & grading rubrics`}
            subtitle="Every score comes from transparent, inspectable checks — never an opaque rating"
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {suite.cases.map(c => (
                <div
                  key={c.id}
                  style={{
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
                      <Badge tone="neutral">{c.task}</Badge>
                      <Badge tone={c.source === 'practice' ? 'local' : 'neutral'}>{c.sourceLabel}</Badge>
                      {c.locality !== 'standard' && (
                        <Badge tone={c.locality === 'local_only' ? 'local' : 'enterprise'}>
                          {c.locality === 'local_only' ? 'Local Only' : 'Enterprise'}
                        </Badge>
                      )}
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
              disabled={selectedIds.length === 0 || providers.length === 0}
              onClick={() => void handleRunBenchmark()}
            >
              <Play size={12} /> Run Benchmark ({selectedIds.length}{' '}
              {selectedIds.length === 1 ? 'model' : 'models'})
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
                    checked={checked}
                    disabled={Boolean(activeRunId)}
                    onChange={() => toggleProviderSelection(p.id)}
                  />
                  <span>{friendlyLabel(p)}</span>
                  {p.id === defaultProviderId && <Badge tone="local">Default</Badge>}
                </label>
              );
            })}
          </div>
        )}

        {providers.length === 1 && (
          <div className="muted">
            Tip: Connect a second model (for example, a cloud model alongside local Ollama) in{' '}
            <strong>Models &amp; Setup</strong> to compare quality, speed, and cost side-by-side.
          </div>
        )}

        <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Shield size={13} style={{ color: 'var(--forest)', flexShrink: 0 }} />
          <span>
            Privacy boundary enforced automatically: any Local Only test case is skipped on cloud models and never leaves your computer.
          </span>
        </div>

        {progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} role="status" aria-live="polite">
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span>
                Running benchmark: <strong>{progress.completed}</strong> of <strong>{progress.total}</strong> checks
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
                {report.completedSteps} checks evaluated
              </div>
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
                  <th>Review</th>
                  <th>Redline</th>
                  <th>Draft</th>
                  <th>Research</th>
                  <th>Speed</th>
                  <th>Est. Cost</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {report.summaries.map(row => {
                  const isDefault = row.providerId === defaultProviderId;
                  const isBest = row.providerId === bestProviderId && report.summaries.length > 1;
                  const isConnected = providers.some(p => p.id === row.providerId);
                  return (
                    <tr key={row.providerId}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{friendlyLabel({ id: row.providerId, locality: row.locality })}</strong>
                          {isBest && <Badge tone="local">Top Score</Badge>}
                          {row.skippedPrivacyCases > 0 && (
                            <Badge tone="neutral">{row.skippedPrivacyCases} privacy-skipped</Badge>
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
                      </td>
                      <td>{pct(row.byTask['review']?.meanScore ?? null)}</td>
                      <td>{pct(row.byTask['redline']?.meanScore ?? null)}</td>
                      <td>{pct(row.byTask['draft']?.meanScore ?? null)}</td>
                      <td>{pct(row.byTask['research']?.meanScore ?? null)}</td>
                      <td>{formatDuration(row.medianMs)}</td>
                      <td>{formatCost(row.totalCostUsd, row.locality)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {isDefault ? (
                          <span className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Check size={13} style={{ color: 'var(--forest)' }} /> Default
                          </span>
                        ) : isConnected ? (
                          <Button
                            size="sm"
                            variant={isBest ? 'primary' : 'secondary'}
                            disabled={switchingId === row.providerId}
                            onClick={() => void handleSetDefault(row.providerId)}
                          >
                            {switchingId === row.providerId ? 'Switching…' : 'Set as Default'}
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
                  .map(r => `${r.providerId.split('/').pop()}: ${r.status === 'completed' ? pct(r.score) : r.status}`)
                  .join(' · ');
                return (
                  <Disclosure
                    key={group.caseId}
                    title={`${group.caseTitle} (${group.task})`}
                    subtitle={summaryLine}
                  >
                    <div className="eval-case-grid">
                      {group.rows.map(r => (
                        <div key={`${group.caseId}-${r.providerId}`} className="eval-case-col">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <strong style={{ fontSize: 13 }}>
                              {friendlyLabel({
                                id: r.providerId,
                                locality:
                                  report.summaries.find(s => s.providerId === r.providerId)?.locality ?? 'cloud',
                              })}
                            </strong>
                            <Badge
                              tone={
                                r.status === 'completed'
                                  ? (r.score ?? 0) >= 0.8
                                    ? 'local'
                                    : (r.score ?? 0) >= 0.5
                                      ? 'warning'
                                      : 'danger'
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
    </div>
  );
}
