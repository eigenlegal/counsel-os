import { describe, expect, test } from 'bun:test';
import { evalTargetKey, type EvalCase, type EvalCaseRunResult, type EvalProviderSummary } from '@counsel-os/contracts';
import { addTarget, connectedIdOf, filterCases, privacyBadge, sharedCaseScores, targetKeyOf, topTargetKeys } from './benchmarkView';

const summary = (patch: Partial<EvalProviderSummary>): EvalProviderSummary => ({
  providerId: 'openai/gpt-5',
  locality: 'cloud',
  overallScore: 0.5,
  completedCases: 4,
  skippedPrivacyCases: 0,
  failedCases: 0,
  medianMs: 1,
  totalCostUsd: null,
  byTask: {},
  ...patch,
});

describe('benchmark view helpers', () => {
  test('each source is in exactly one filter group', () => {
    const sources: EvalCase['source'][] = [
      'builtin', 'practice', 'counterparty', 'matter', 'model_generated', 'custom', 'disengagement', 'usage_run',
    ];
    const cases = sources.map(source => ({ source }));
    expect(filterCases(cases, 'all')).toHaveLength(8);
    expect(filterCases(cases, 'usage').map(c => c.source)).toEqual(['disengagement', 'usage_run']);
    expect(filterCases(cases, 'builtin').map(c => c.source)).toEqual(['builtin']);
    expect(filterCases(cases, 'practice')).toHaveLength(5);
  });

  test('the privacy badge names the lock', () => {
    expect(privacyBadge('local_only').label).toBe('Local Only');
    expect(privacyBadge('standard').label).toBe('Cloud OK');
  });

  test('the target key is the same as in contracts, and old reports use the provider id', () => {
    for (const t of [
      { providerId: 'openai/gpt-5' },
      { providerId: 'openai/gpt-5', modelId: 'gpt-5' },
      { providerId: 'openai/gpt-5', modelId: 'gpt-5-mini' },
      { providerId: 'openrouter/a/b', modelId: 'b' },
    ]) {
      expect(targetKeyOf(t)).toBe(evalTargetKey(t));
    }
    expect(connectedIdOf({ providerId: 'openai/gpt-5', modelId: 'gpt-5-mini' })).toBe('openai/gpt-5-mini');
  });

  test('a model is added one time only, and an empty id is ignored', () => {
    const one = addTarget([], { providerId: 'openai/gpt-5', modelId: ' gpt-5-mini ' });
    expect(one).toEqual([{ providerId: 'openai/gpt-5', modelId: 'gpt-5-mini' }]);
    expect(addTarget(one, { providerId: 'openai/gpt-5', modelId: 'gpt-5-mini' })).toBe(one);
    expect(addTarget(one, { providerId: 'openai/gpt-5', modelId: '  ' })).toBe(one);
  });

  test('two models on one provider rank apart, and a model with skipped cases cannot win', () => {
    const rows = [
      summary({ modelId: 'gpt-5', targetKey: 'openai/gpt-5', overallScore: 0.6 }),
      summary({ modelId: 'gpt-5-mini', targetKey: 'openai/gpt-5:gpt-5-mini', overallScore: 0.8 }),
      summary({ providerId: 'x/y', overallScore: 1, completedCases: 1, skippedPrivacyCases: 3 }),
    ];
    expect([...topTargetKeys(rows)]).toEqual(['openai/gpt-5:gpt-5-mini']);
  });

  describe('models that ran different cases', () => {
    const row = (providerId: string, caseId: string, score: number | null, status: EvalCaseRunResult['status'] = 'completed') =>
      ({ providerId, caseId, score, status }) as EvalCaseRunResult;

    test('equal answers share the first place when one model skipped a Local Only case', () => {
      const results = [
        row('a/cloud', '1', 0.2), row('a/cloud', '2', 0.6), row('a/cloud', '3', null, 'skipped_privacy'),
        row('b/local', '1', 0.2), row('b/local', '2', 0.6), row('b/local', '3', 1),
      ];
      const shared = sharedCaseScores(results)!;
      expect(shared).toMatchObject({ cases: 2, partial: true });
      const rows = [
        summary({ providerId: 'a/cloud', overallScore: 0.4, completedCases: 2, skippedPrivacyCases: 1 }),
        summary({ providerId: 'b/local', overallScore: 0.6, completedCases: 3 }),
      ];
      expect([...topTargetKeys(rows, shared)]).toEqual(['a/cloud', 'b/local']);
    });

    test('a failed case counts as 0, and equal case sets are not partial', () => {
      const shared = sharedCaseScores([
        row('a/x', '1', 1), row('a/x', '2', null, 'failed'), row('b/y', '1', 0.8), row('b/y', '2', 0.8),
      ])!;
      expect(shared.partial).toBe(false);
      expect(shared.scores.get('a/x')).toBe(0.5);
    });

    test('too few shared cases give no comparison', () => {
      expect(sharedCaseScores([row('a/x', '1', 1), row('b/y', '1', 0), row('b/y', '2', 0), row('b/y', '3', 0)])).toBeNull();
      expect(sharedCaseScores([row('a/x', '1', 1)])).toBeNull();
    });
  });
});
