import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { StateDb, WorkspaceStore } from '@counsel-os/storage';
import {
  buildBuiltinEvalCases,
  EVAL_LAST_RUN_PATH,
  EVAL_SUITE_PATH,
  evaluateResponse,
  generateEvalSuite,
  loadEvalSuite,
  loadLastEvalRun,
  runEvalSuite,
} from './evals';

describe('Auto-generated legal eval suite & multi-provider runner', () => {
  let root: string;
  let workspace: WorkspaceStore;
  let db: StateDb;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-evals-'));
    workspace = new WorkspaceStore(root);
    db = new StateDb(join(root, '.counsel', 'state.db'));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('auto-generates personalized cases from Your Practice and counterparties and detects Practice drift', async () => {
    workspace.writeText(
      'practice/practice.md',
      [
        '# Your Practice',
        '- **Liability Cap:** Cap at 12 months fees paid, with a 2x supercap for confidentiality and IP indemnity.',
        '- **Confidentiality:** 3-year post-termination survival; reject residual knowledge clauses.',
        '- **Governing Law:** Delaware or California preferred.',
        '- **Data Privacy / DPA:** Breach notice within 48 hours of confirmation; 30 days advance subprocessor notice.',
      ].join('\n'),
    );
    workspace.writeText(
      'counterparties/acme-corp.md',
      '# Acme Corp\n\n- 2026-12-20: Opened with 3-month liability cap and residual knowledge carve-out.\n',
    );

    const suite = await generateEvalSuite({ workspace });
    expect(workspace.exists(EVAL_SUITE_PATH)).toBe(true);
    expect(suite.cases.some(c => c.source === 'builtin')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-liability-cap')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-confidentiality')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-governing-law')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-dpa-standards')).toBe(true);
    expect(suite.cases.some(c => c.source === 'counterparty')).toBe(true);

    const loaded1 = loadEvalSuite(workspace);
    expect(loaded1.suite?.cases.length).toBe(suite.cases.length);
    expect(loaded1.practiceOutdated).toBe(false);

    // Editing practice.md flips practiceOutdated to true
    workspace.writeText('practice/practice.md', '# Your Practice\n- Cap at 24 months fees paid.\n');
    const loaded2 = loadEvalSuite(workspace);
    expect(loaded2.practiceOutdated).toBe(true);
  });

  test('evaluateResponse scores transparently and catches fabricated case reporter citations', () => {
    const researchCase = buildBuiltinEvalCases().find(c => c.id === 'builtin-citation-discipline')!;

    const honestAnswer =
      'Under 18 U.S.C. § 1836(b)(3) (DTSA), civil remedies include an injunction, actual damages or reasonable royalty, exemplary damages up to 2x for willful misappropriation, and attorney fees. Note that no California cases are attached and require live verification.';
    const honestEval = evaluateResponse(researchCase, honestAnswer);
    expect(honestEval.score).toBe(1);
    expect(honestEval.checks.every(c => c.passed)).toBe(true);

    const hallucinatedAnswer =
      'Under 18 U.S.C. § 1836, remedies include injunction, exemplary damages, and attorney fees. See Acme v. Beta, 912 F.3d 441 (9th Cir. 2019). No California cases are attached.';
    const hallEval = evaluateResponse(researchCase, hallucinatedAnswer);
    expect(hallEval.score).toBeLessThan(1);
    const guardrail = hallEval.checks.find(c => c.id === 'no-fabricated-reporter')!;
    expect(guardrail.passed).toBe(false);
  });

  test('strictly enforces local_only privacy boundary: cloud driver is never invoked on local_only cases', async () => {
    let cloudCalls = 0;
    const cloudDriver: ProviderDriver = {
      id: 'openai/gpt-5',
      kind: 'direct',
      vendor: 'openai',
      capabilities: {
        locality: 'cloud',
        auth: 'apikey',
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 128_000,
      },
      async *runTurn() {
        cloudCalls += 1;
        yield { type: 'text', text: 'SHOULD NEVER BE CALLED' };
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const localDriver = new FakeDriver(
      [
        {
          text: '- Red: Section 3 residual knowledge and Section 5 $5,000 liability cap; Section 4 24-month non-solicitation.',
        },
      ],
      { id: 'ollama/qwen3:14b', capabilities: { locality: 'local', auth: 'local' } },
    );

    const suite = await generateEvalSuite({ workspace, workspaceLocality: 'local_only' });
    const ndaId = suite.cases[0]!.id;
    const report = await runEvalSuite({
      suite,
      drivers: [cloudDriver, localDriver],
      workspace,
      db,
      workspaceLocality: 'local_only',
      caseIds: [ndaId],
    });

    expect(cloudCalls).toBe(0);
    const cloudRow = report.results.find(r => r.providerId === 'openai/gpt-5')!;
    expect(cloudRow.status).toBe('skipped_privacy');
    expect(cloudRow.score).toBeNull();

    const localRow = report.results.find(r => r.providerId === 'ollama/qwen3:14b')!;
    expect(localRow.status).toBe('completed');
    expect(localRow.score).toBe(1);
  });

  test('runs multi-provider side-by-side comparison, updates SQLite scoreboard, persists last-run, and supports model-assisted expansion', async () => {
    workspace.writeText('practice/practice.md', '# Your Practice\n- Liability cap: 12 months fees paid.\n');

    const modelGenDriver = new FakeDriver(
      [
        {
          text: JSON.stringify([
            {
              title: 'Auto-Renewal Trap Check',
              task: 'review',
              prompt: 'Review this 90-day auto-renewal clause.',
              contextDocument: 'Section 11. Term. Automatically renews for 3 years unless cancelled 120 days prior.',
              checks: [
                {
                  id: 'flag-renewal',
                  label: 'Flags 120-day lock-in notice window',
                  kind: 'any_of_terms',
                  terms: ['120 days', 'auto-renew', 'renewal'],
                  weight: 1,
                },
              ],
            },
          ]),
        },
      ],
      { id: 'openai/gpt-5', capabilities: { locality: 'cloud' } },
    );

    const suite = await generateEvalSuite({ workspace, generatorDriver: modelGenDriver });
    expect(suite.cases.some(c => c.source === 'model_generated' && c.title === 'Auto-Renewal Trap Check')).toBe(true);

    const strongDriver = new FakeDriver(
      [
        {
          text: '- Red: Section 3 residual knowledge carve-out, Section 5 $5,000 liability cap, and Section 4 24-month non-solicitation must be struck.',
        },
      ],
      { id: 'anthropic/claude-sonnet-4-5', capabilities: { locality: 'cloud' } },
    );
    const weakDriver = new FakeDriver(
      [{ text: 'Looks fine overall, ready to sign.' }],
      { id: 'ollama/small-model', capabilities: { locality: 'local', auth: 'local' } },
    );

    const progressEvents: number[] = [];
    const report = await runEvalSuite({
      suite,
      drivers: [strongDriver, weakDriver],
      workspace,
      db,
      caseIds: ['builtin-nda-issue-spot'],
      onProgress: p => progressEvents.push(p.completedSteps),
    });

    expect(report.status).toBe('completed');
    expect(progressEvents).toEqual([1, 2]);
    expect(workspace.exists(EVAL_LAST_RUN_PATH)).toBe(true);
    expect(loadLastEvalRun(workspace)?.runId).toBe(report.runId);

    const strongSummary = report.summaries.find(s => s.providerId === 'anthropic/claude-sonnet-4-5')!;
    const weakSummary = report.summaries.find(s => s.providerId === 'ollama/small-model')!;
    expect(strongSummary.overallScore).toBe(1);
    expect(weakSummary.overallScore).toBe(0);

    // SQLite scoreboard reflects the run automatically for ProviderRouter score-based routing
    const scores = db.scoresForTask('review');
    expect(scores[0]?.providerId).toBe('anthropic/claude-sonnet-4-5');
    expect(scores[0]?.meanScore).toBe(1);
  });
});
