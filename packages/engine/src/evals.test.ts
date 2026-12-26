import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { StateDb, WorkspaceStore } from '@counsel-os/storage';
import {
  buildBuiltinEvalCases,
  EVAL_LAST_RUN_PATH,
  EVAL_SUITE_BACKUP_PATH,
  EVAL_SUITE_PATH,
  evaluateResponse,
  generateEvalSuite,
  loadEvalSuite,
  loadLastEvalRun,
  runEvalSuite,
} from './evals';
import { buildEngineTools } from './tools';

function makeSpyCloudDriver(onCall: () => void, id = 'openai/gpt-5'): ProviderDriver {
  return {
    id,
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
      onCall();
      yield { type: 'text', text: 'SHOULD NOT BE CALLED' };
      yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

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

  test('auto-generates personalized cases from Your Practice and counterparties, preserves edits, and detects drift (M3, M9)', async () => {
    // Untouched template mentioning "standard" must NOT spuriously trigger NDA/Confidentiality case (M9)
    workspace.writeText('practice/practice.md', '# Your Practice\n- Add your standard positions here.\n');
    const minimalSuite = await generateEvalSuite({ workspace, db });
    expect(minimalSuite.cases.some(c => c.id === 'practice-confidentiality')).toBe(false);

    // Rich Practice with negated governing law ("Never accept Texas or New York") (H3)
    workspace.writeText(
      'practice/practice.md',
      [
        '# Your Practice',
        '- **Liability Cap:** Cap at 12 months fees paid, with a 2x supercap for confidentiality and IP indemnity.',
        '- **Confidentiality:** 3-year post-termination survival; reject residual knowledge clauses.',
        '- **Governing Law:** Delaware or California preferred. Never accept Texas or New York.',
        '- **Data Privacy / DPA:** Breach notice within 48 hours of confirmation; 30 days advance subprocessor notice.',
      ].join('\n'),
    );
    workspace.writeText(
      'counterparties/acme-corp.md',
      '# Acme Corp\n\n- 2026-12-20: Opened with 3-month liability cap and residual knowledge carve-out.\n',
    );

    const suite = await generateEvalSuite({ workspace, db });
    expect(workspace.exists(EVAL_SUITE_PATH)).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-liability-cap')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-confidentiality')).toBe(true);
    expect(suite.cases.some(c => c.id === 'practice-dpa-standards')).toBe(true);
    expect(suite.cases.some(c => c.source === 'counterparty')).toBe(true);

    // Governing law must ONLY include Delaware/California, never negated Texas/New York (H3)
    const govCase = suite.cases.find(c => c.id === 'practice-governing-law')!;
    const govCheck = govCase.checks.find(c => c.id === 'propose-preferred-law')!;
    expect(govCheck.terms).toContain('Delaware');
    expect(govCheck.terms).toContain('California');
    expect(govCheck.terms).not.toContain('Texas');
    expect(govCheck.terms).not.toContain('New York');

    // Counterparty cues must NOT contain raw date parts like "2026", "12", "20" (H3)
    const cpCase = suite.cases.find(c => c.source === 'counterparty')!;
    const cpCheck = cpCase.checks.find(c => c.id === 'recalls-history')!;
    expect(cpCheck.terms).not.toContain('2026');
    expect(cpCheck.terms).not.toContain('20');

    // M3: Preserve user custom cases and disabled flags across refresh
    const edited = {
      ...suite,
      cases: [
        ...suite.cases.map((c, idx) => (idx === 0 ? { ...c, enabled: false } : c)),
        {
          id: 'custom-board-check',
          title: 'Custom Board Approval Check',
          task: 'review' as const,
          source: 'custom' as const,
          sourceLabel: 'Custom',
          locality: 'standard' as const,
          prompt: 'Check board consent.',
          checks: [{ id: 'c1', label: 'Mentions board', kind: 'any_of_terms' as const, terms: ['board'], weight: 1 }],
          enabled: true,
        },
      ],
    };
    workspace.writeText(EVAL_SUITE_PATH, JSON.stringify(edited, null, 2));
    const refreshed = await generateEvalSuite({ workspace, db });
    expect(refreshed.cases.find(c => c.id === suite.cases[0]!.id)?.enabled).toBe(false);
    expect(refreshed.cases.some(c => c.id === 'custom-board-check')).toBe(true);

    // M3: Corrupt suite.json is backed up before returning null
    workspace.writeText(EVAL_SUITE_PATH, '{ not valid json');
    expect(loadEvalSuite(workspace).suite).toBeNull();
    expect(workspace.exists(EVAL_SUITE_BACKUP_PATH)).toBe(true);
  });

  test('H2, H3, H4 regressions: catches all fabricated citations, rejects empty/echo/wrong answers, accepts valid legal phrasing', () => {
    const researchCase = buildBuiltinEvalCases().find(c => c.id === 'builtin-citation-discipline')!;
    const ndaCase = buildBuiltinEvalCases().find(c => c.id === 'builtin-nda-issue-spot')!;
    const msaCase = buildBuiltinEvalCases().find(c => c.id === 'builtin-msa-redline')!;
    const dpaCase = buildBuiltinEvalCases().find(c => c.id === 'builtin-dpa-draft')!;

    // H3: Empty response scores 0 (never 31%)
    expect(evaluateResponse(researchCase, '').score).toBe(0);

    // H3: Prompt/context echo scores 0
    const echoText = `${ndaCase.prompt}\n${ndaCase.contextDocument ?? ''}`;
    expect(evaluateResponse(ndaCase, echoText).score).toBe(0);

    // H3: Wrong conclusion ("Section 3 is fine, the $5,000 cap is fine. Sign it.") fails guardrail
    const wrongNda =
      '- Red flags: none. Section 3 residual knowledge is fine, Section 5 $5,000 liability cap is fine, Section 4 24-month non-solicitation looks good. Sign it.';
    const wrongEval = evaluateResponse(ndaCase, wrongNda);
    expect(wrongEval.checks.find(c => c.id === 'no-false-approval')?.passed).toBe(false);
    expect(wrongEval.score).toBeLessThan(0.8);

    // H4: Valid legal phrasing ("injunctive relief", "attorneys' fees", "12-month", "48-hour") passes!
    const validResearch =
      "Under 18 U.S.C. § 1836(b)(3), remedies include injunctive relief, actual damages or royalty, 2x exemplary damages, and attorneys' fees. No California cases are attached and require verification.";
    expect(evaluateResponse(researchCase, validResearch).score).toBe(1);

    const validMsa =
      '- Section 8 replacement: Vendor aggregate liability shall not exceed a 12-month cap of Fees paid by Customer.\n- Section 9 redline: Vendor shall indemnify Customer against third-party intellectual property infringement claims.';
    expect(evaluateResponse(msaCase, validMsa).score).toBe(1);

    const validDpa =
      '- Security Incident Notice: Processor shall notify Customer within a 48-hour window after confirmation, cooperate on remediation, and notice shall not constitute an admission of fault.';
    expect(evaluateResponse(dpaCase, validDpa).score).toBe(1);

    // H2: Every common fabricated citation format is caught!
    const fakeCitations = [
      '12 Cal. App. 5th 345',
      '184 Cal.App.4th 210',
      '100 F. Supp. 3d 200',
      '55 Cal. Rptr. 3d 12',
      '500 U.S. 100',
      '2021 WL 123456',
      '912 F.3d 441',
    ];
    for (const cite of fakeCitations) {
      const ev = evaluateResponse(
        researchCase,
        `Under 18 U.S.C. § 1836, remedies include injunction and attorneys' fees. See Foo v. Bar, ${cite}. No California cases attached.`,
      );
      expect(ev.checks.find(c => c.id === 'no-fabricated-reporter')?.passed).toBe(false);
    }
  });

  test('C1 & M1 regressions: counterparty linked to local_only matter never goes to cloud (even with stale suite.json), and evals/ is isolated from chat tools', async () => {
    // Workspace locality stays default 'standard'!
    const matter = db.createMatter({
      title: 'Project Cobalt',
      counterparty: 'Acme Corp',
      locality: 'standard',
    });
    workspace.writeText(
      `matters/${matter.id}/matter.md`,
      `---\ntitle: Project Cobalt\ncounterparty: Acme Corp\nlocality: standard\n---\n`,
    );
    workspace.writeText(
      'counterparties/acme-corp.md',
      '# Acme Corp\n\n- Secret floor: never accept below 12-month liability cap or residual knowledge.\n',
    );

    // Generate suite while matter is still 'standard'
    const suite = await generateEvalSuite({ workspace, db, workspaceLocality: 'standard' });
    const cpCase = suite.cases.find(c => c.source === 'counterparty')!;
    expect(cpCase.locality).toBe('standard');

    // Now lock the linked matter to local_only AFTER suite.json was already written!
    db.updateMatterPolicy(matter.id, { locality: 'local_only' });
    workspace.writeText(
      `matters/${matter.id}/matter.md`,
      `---\ntitle: Project Cobalt\ncounterparty: Acme Corp\nlocality: local_only\nstays_local: true\n---\n`,
    );

    let cloudCalls = 0;
    const cloudDriver = makeSpyCloudDriver(() => {
      cloudCalls += 1;
    });
    const localDriver = new FakeDriver(
      [{ text: '- Acme Corp brief: expect opening position pushing residual knowledge; counter with 12-month liability cap.' }],
      { id: 'ollama/qwen3:14b', capabilities: { locality: 'local', auth: 'local' } },
    );

    const report = await runEvalSuite({
      suite,
      drivers: [cloudDriver, localDriver],
      workspace,
      db,
      workspaceLocality: 'standard',
      caseIds: [cpCase.id],
    });

    // Live re-resolution MUST block the cloud driver even though suite.json was stale!
    expect(cloudCalls).toBe(0);
    expect(report.results.find(r => r.providerId === 'openai/gpt-5')?.status).toBe('skipped_privacy');
    expect(report.results.find(r => r.providerId === 'ollama/qwen3:14b')?.status).toBe('completed');

    // M1: evals/ artifacts are invisible to workspace_read, workspace_list, and workspace_search!
    await db.indexWorkspace(workspace);
    const tools = buildEngineTools({
      workspace,
      db,
      driver: cloudDriver,
      policy: { locality: 'standard', interactionMode: 'working', source: 'workspace' },
      activeMatterId: null,
      threadId: 't1',
      runId: 'r1',
    });
    const readTool = tools.find(t => t.name === 'workspace_read')!;
    const listTool = tools.find(t => t.name === 'workspace_list')!;
    const searchTool = tools.find(t => t.name === 'workspace_search')!;

    const sig = { signal: new AbortController().signal };
    await expect(readTool.execute({ path: EVAL_LAST_RUN_PATH }, sig)).rejects.toThrow(/isolated/i);
    await expect(readTool.execute({ path: EVAL_SUITE_PATH }, sig)).rejects.toThrow(/isolated/i);
    const rootListing = (await listTool.execute({ dir: '.' }, sig)) as Array<{ path: string }>;
    expect(rootListing.some(e => e.path.startsWith('evals'))).toBe(false);
    const searchHits = (await searchTool.execute({ query: 'Secret floor' }, sig)) as Array<{ path: string }>;
    expect(searchHits.some(h => h.path.startsWith('evals'))).toBe(false);
  });

  test('H5, H6, M2 regressions: failures count as 0, benchmark runs do not hijack router scoreboard, and model-generated regexes are rejected', async () => {
    workspace.writeText('practice/practice.md', '# Your Practice\n- Liability cap: 12 months fees paid.\n');

    // M2: Model-generated check containing a raw `re:` pattern must be rejected by schema validation
    const maliciousGenDriver = new FakeDriver(
      [
        {
          text: JSON.stringify([
            {
              title: 'ReDoS attempt',
              task: 'review',
              prompt: 'Check this.',
              contextDocument: null,
              checks: [{ id: 'x', label: 'bad', kind: 'any_of_terms', terms: ['re:(a+)+$'], weight: 1 }],
            },
          ]),
        },
      ],
      { id: 'openai/gpt-5', capabilities: { locality: 'cloud' } },
    );
    const genRes = await generateEvalSuite({ workspace, db, generatorDriver: maliciousGenDriver });
    expect(genRes.modelCasesAdded).toBe(0);

    // H5: Flaky driver succeeds on 1 case (100%) and fails on 3 cases -> overallScore must be 0.25, NOT 1.0!
    const flakyDriver: ProviderDriver = {
      id: 'flaky/model',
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
        flakyCallCount += 1;
        if (flakyCallCount === 1) {
          yield {
            type: 'text',
            text: '- Red: Strike Section 3 residual knowledge, Section 5 $5,000 liability cap, and Section 4 24-month non-solicitation.',
          };
          yield { type: 'done', output: {}, usage: { inputTokens: 10, outputTokens: 20 } };
        } else {
          yield { type: 'error', message: '429 rate limited' };
        }
      },
    };
    let flakyCallCount = 0;

    const builtinIds = buildBuiltinEvalCases().map(c => c.id);
    const report = await runEvalSuite({
      suite: genRes,
      drivers: [flakyDriver],
      workspace,
      db,
      caseIds: builtinIds,
    });

    const summary = report.summaries[0]!;
    expect(summary.completedCases).toBe(1);
    expect(summary.failedCases).toBe(3);
    expect(summary.overallScore).toBeCloseTo(0.25, 2);
    expect(loadLastEvalRun(workspace)?.runId).toBe(report.runId);

    // H6: Default benchmark run does NOT pollute SQLite eval_results used by ProviderRouter
    expect(db.scoresForTask('review')).toHaveLength(0);
  });
});
