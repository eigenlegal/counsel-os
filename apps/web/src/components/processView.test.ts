import { describe, expect, test } from 'bun:test';
import type { ProcessPreflightView, ProofGapCitationView } from '../useProcessRunner';
import {
  canRunWithPreflight,
  citationsForClock,
  claimLabel,
  clockDateState,
  countFindings,
  describePreflight,
  didNotRun,
  findingStatusBadges,
} from './processView';

const labels = (f: Parameters<typeof findingStatusBadges>[0]) => findingStatusBadges(f).map(b => b.label);

describe('finding status', () => {
  const notRun = { status: 'warn', evidence: { semanticAnalysisStatus: 'semantic_analysis_not_run' } } as const;
  const modelError = { status: 'warn', evidence: { semanticAnalysisStatus: 'semantic_analysis_error' } } as const;
  const partial = { status: 'fail', evidence: { qaRun: false } } as const;

  test('a check that did not run never shows as a pass', () => {
    expect(labels(notRun)).toEqual(['Not Run', 'Needs Review']);
    expect(labels(modelError)).toEqual(['Not Run · Model Error', 'Needs Review']);
    // A pass status with a marker that shows no analysis is also "Not Run".
    expect(labels({ status: 'pass', evidence: { analysisRun: false } })).toEqual(['Not Run', 'Needs Review']);
    expect(labels({ status: 'pass', evidence: {} })).toEqual(['Pass']);
  });

  test('a gap with one part that did not run shows both facts', () => {
    expect(labels(partial)).toEqual(['Gap', 'Part Not Run']);
    expect(didNotRun(partial)).toBe(false);
  });

  test('each finding is in one count only', () => {
    const findings = [notRun, modelError, partial, { status: 'pass' }, { status: 'warn' }, { status: 'not_applicable' }];
    expect(countFindings(findings as Parameters<typeof countFindings>[0])).toEqual({
      passed: 1,
      gaps: 1,
      needsReview: 1,
      notRun: 2,
    });
  });
});

describe('clock dates', () => {
  const clock = (metadata: Record<string, unknown>, status = 'active') => ({
    id: 'c1',
    status,
    computedDeadline: '2027-08-02',
    metadata,
  });

  test('a date from document text is unconfirmed until an Actor decides it', () => {
    expect(clockDateState(clock({ dateSource: 'document_text' }))).toBe('unconfirmed');
    expect(clockDateState(clock({ dateConfirmed: false }))).toBe('unconfirmed');
    expect(clockDateState(clock({ dateConfirmed: true, extractedDeadline: '2027-08-02' }))).toBe('confirmed');
    expect(clockDateState(clock({ dateConfirmed: true, extractedDeadline: '2027-08-09' }))).toBe('corrected');
    expect(clockDateState(clock({ dateRejected: true }, 'superseded'))).toBe('rejected');
    expect(clockDateState(clock({}, 'superseded'))).toBe('replaced');
  });

  test('a clock shows the date and notice quotes of its own source file', () => {
    const quote = (factId: string, claim: string): ProofGapCitationView => ({
      factId,
      claim,
      quote: `${factId}-${claim}`,
      sourceUri: 'matters/m/a.md',
      label: 'a.md',
      before: '',
      after: '',
    });
    const findings = [
      { clockIds: ['c1'], citations: [quote('f1', 'noticeWindows'), quote('f1', 'liabilityCap'), quote('f2', 'noticeWindows')] },
      { clockIds: ['c2'], citations: [quote('f1', 'expirationDates')] },
    ];
    expect(citationsForClock(clock({ sourceFactId: 'f1' }), findings).map(c => c.quote)).toEqual(['f1-noticeWindows']);
  });
});

test('claimLabel makes a schema path readable', () => {
  expect(claimLabel('governance.filingDeadlines')).toBe('Governance › filing deadlines');
});

describe('describePreflight', () => {
  const base: ProcessPreflightView = {
    matterId: 'm',
    effectiveLocality: 'standard',
    code: 'ready',
    selected: { id: 'openai/x', locality: 'cloud' },
    providers: [],
    localServerReachable: null,
  };

  test('tells the user when document text leaves the computer', () => {
    expect(describePreflight(base)).toMatchObject({ tone: 'ok', needsSetup: false });
    expect(describePreflight(base).detail).toContain('cloud model');
  });

  test('a stopped local server is a warning, not a ready state', () => {
    const notice = describePreflight({
      ...base,
      effectiveLocality: 'local_only',
      selected: { id: 'ollama/x', locality: 'local' },
      localServerReachable: false,
    });
    expect(notice).toMatchObject({ tone: 'warning', needsSetup: true });
  });

  test('a local_only matter with no local model asks for Ollama or LM Studio', () => {
    const notice = describePreflight({
      ...base,
      effectiveLocality: 'local_only',
      code: 'no_allowed_provider',
      selected: undefined,
    });
    expect(notice.needsSetup).toBe(true);
    expect(notice.detail).toMatch(/Ollama or LM Studio/);
    expect(notice.detail).toMatch(/Not Run/);
  });

  test('a matter that the operator cannot work on shows the reason and cannot run', () => {
    const p = { ...base, code: 'matter_not_permitted', selected: undefined, reason: 'Advisory mode.' } as const;
    expect(describePreflight(p)).toMatchObject({ tone: 'warning', detail: 'Advisory mode.', needsSetup: false });
    expect(canRunWithPreflight(p)).toBe(false);
  });

  test('a run needs a complete model check', () => {
    expect(canRunWithPreflight(null)).toBe(false);
    expect(canRunWithPreflight({ code: 'requested_provider_blocked' })).toBe(false);
    expect(canRunWithPreflight({ code: 'ready' })).toBe(true);
    expect(canRunWithPreflight({ code: 'no_provider' })).toBe(true);
  });
});
