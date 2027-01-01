import type { EvalCase, EvalCaseRunResult, EvalProviderSummary, EvalRunTarget } from '@counsel-os/contracts';

export type CaseFilter = 'all' | 'usage' | 'practice' | 'builtin';

export const CASE_FILTERS: ReadonlyArray<{ id: CaseFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'usage', label: 'From Usage' },
  { id: 'practice', label: 'Practice & Counterparties' },
  { id: 'builtin', label: 'Built-in' },
];

/** The filter group of a case. "From Usage" holds the same cases as the usage score. */
export function caseGroup(c: Pick<EvalCase, 'source'>): Exclude<CaseFilter, 'all'> {
  switch (c.source) {
    case 'builtin':
      return 'builtin';
    case 'disengagement':
    case 'usage_run':
      return 'usage';
    default:
      return 'practice';
  }
}

export function filterCases<T extends Pick<EvalCase, 'source'>>(cases: T[], filter: CaseFilter): T[] {
  return filter === 'all' ? cases : cases.filter(c => caseGroup(c) === filter);
}

export function privacyBadge(locality: EvalCase['locality']): { label: string; tone: 'local' | 'enterprise' | 'neutral' } {
  if (locality === 'local_only') return { label: 'Local Only', tone: 'local' };
  if (locality === 'enterprise_only') return { label: 'Enterprise Cloud Only', tone: 'enterprise' };
  return { label: 'Cloud OK', tone: 'neutral' };
}

/** Same rule as `evalTargetKey` in contracts. Reports from older versions have only a provider id. */
export function targetKeyOf(t: { providerId: string; modelId?: string; targetKey?: string }): string {
  if (t.targetKey) return t.targetKey;
  if (!t.modelId || t.providerId.endsWith(`/${t.modelId}`)) return t.providerId;
  return `${t.providerId}:${t.modelId}`;
}

/** The provider id that a target has after it is connected. */
export function connectedIdOf(t: EvalRunTarget): string {
  if (!t.modelId) return t.providerId;
  return `${t.providerId.slice(0, t.providerId.indexOf('/'))}/${t.modelId}`;
}

/**
 * Adds a model on an existing connection to the comparison. Returns the list unchanged when the model is
 * empty or is in the list already, also as a connected provider.
 */
export function addTarget(targets: EvalRunTarget[], next: EvalRunTarget): EvalRunTarget[] {
  const modelId = next.modelId?.trim();
  if (!modelId) return targets;
  const target = { providerId: next.providerId, modelId };
  return targets.some(t => connectedIdOf(t) === connectedIdOf(target)) ? targets : [...targets, target];
}

export interface SharedScores {
  /** The number of cases that every model attempted. */
  cases: number;
  /** The mean score on those cases, by target key. */
  scores: Map<string, number>;
  /** True when at least one model attempted a case that another model did not. */
  partial: boolean;
}

/**
 * Scores the models on the cases that all of them attempted. Local Only cases never run on cloud models, so
 * the overall scores can come from different cases and are then not a fair comparison. A failed case counts
 * as 0, the same as in the overall score. Returns null when there is nothing to compare, or when the shared
 * cases are less than half of the cases that the most complete model attempted.
 */
export function sharedCaseScores(results: EvalCaseRunResult[]): SharedScores | null {
  const byTarget = new Map<string, Map<string, number>>();
  for (const r of results) {
    const score = r.status === 'failed' ? 0 : r.status === 'completed' ? r.score : null;
    if (score === null) continue;
    const key = targetKeyOf(r);
    const rows = byTarget.get(key) ?? new Map<string, number>();
    rows.set(r.caseId, score);
    byTarget.set(key, rows);
  }
  const rows = [...byTarget.values()];
  if (rows.length < 2) return null;
  const shared = [...rows[0]!.keys()].filter(id => rows.every(r => r.has(id)));
  const most = Math.max(...rows.map(r => r.size));
  if (shared.length === 0 || shared.length * 2 < most) return null;
  const scores = new Map(
    [...byTarget].map(([key, r]) => [key, shared.reduce((sum, id) => sum + r.get(id)!, 0) / shared.length]),
  );
  return { cases: shared.length, scores, partial: rows.some(r => r.size !== shared.length) };
}

/**
 * Finds the models with the best score. The score comes from the cases that all models attempted. If there
 * are too few of those, only models with the highest number of attempted cases can win, because a model that
 * skipped or missed cases ran a different test (H5, L5). Ties share the first place. A model with no
 * completed case cannot win.
 */
export function topTargetKeys(summaries: EvalProviderSummary[], shared: SharedScores | null = null): Set<string> {
  if (summaries.length <= 1) return new Set();
  const eligible = summaries.filter(s => s.overallScore !== null && s.completedCases > 0);
  const attempted = (s: EvalProviderSummary) => s.completedCases + s.failedCases;
  const most = Math.max(0, ...eligible.map(attempted));
  const comparable = shared ? eligible : eligible.filter(s => attempted(s) === most);
  const scoreOf = (s: EvalProviderSummary) => (shared ? shared.scores.get(targetKeyOf(s)) : s.overallScore) ?? 0;
  const best = Math.max(0, ...comparable.map(scoreOf));
  if (best <= 0) return new Set();
  return new Set(comparable.filter(s => Math.abs(scoreOf(s) - best) < 1e-6).map(targetKeyOf));
}
