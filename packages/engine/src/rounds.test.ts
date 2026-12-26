import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeRedlineRestraint,
  applyRedlines,
  openDocx,
  scanDocxBrackets,
  scanTextBrackets,
} from '@counsel-os/documents';
import { buildDocx } from '../../documents/src/docx/test/builder';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { StateDb, WorkspaceStore } from '@counsel-os/storage';
import { loadEvalSuite, runEvalSuite } from './evals';
import {
  addCustomEvalCase,
  analyzeMatterRounds,
  analyzeSentDocDelta,
  detectWordEdits,
  dismissWordEditBanner,
  recordGeneratedRedlineSnapshot,
} from './rounds';
import { buildEngineTools } from './tools';

describe('Milestone A: Bracket Scanner, Restraint Check, Round Intelligence & Closed-Loop Learning', () => {
  let root: string;
  let workspace: WorkspaceStore;
  let db: StateDb;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-rounds-'));
    workspace = new WorkspaceStore(root);
    db = new StateDb(join(root, '.counsel', 'state.db'));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('H5 regression: bracket scanner catches numeric blanks, [X], whitespace blanks, nested brackets, and ignores citations/links/deleted brackets', () => {
    const md = [
      '# Section 1. Fees',
      'Payable within [30] days, term [12] months, cap [X], notice [   ] days, entity [Insert [Party] name], and [INSERT DOLLAR AMOUNT]. See [Schedule A](https://example.com) and footnote [1] [sic] [emphasis added].',
    ].join('\n');
    const mdReport = scanTextBrackets(md, 'draft.md', true);
    expect(mdReport.items.map(i => i.text)).toEqual([
      '[30]',
      '[12]',
      '[X]',
      '[   ]',
      '[Insert [Party] name]',
      '[INSERT DOLLAR AMOUNT]',
    ]);
    expect(mdReport.count).toBe(6);

    // Deleted tracked-change brackets must NOT false-positive
    const origBytes = buildDocx({
      blocks: [
        { runs: ['1. Term.'], style: 'Heading1' },
        { runs: ['The initial term is [TBD] days and starts on [INSERT EFFECTIVE DATE].'] },
      ],
    });
    const pkg = openDocx(origBytes);
    applyRedlines(pkg, [{ current: '[TBD]', proposed: 'thirty (30)' }], { track: true, defaultAuthor: 'Counsel OS' });
    const docxReport = scanDocxBrackets(pkg, 'sow.docx');
    expect(docxReport.count).toBe(1);
    expect(docxReport.items[0]!.text).toBe('[INSERT EFFECTIVE DATE]');
  });

  test('H4 regression: restraint check flags ONLY punctuation/casing edits as cosmetic — never shall->may, sixty->ninety, and->or, or party swaps', () => {
    const baseBytes = buildDocx({
      blocks: [
        { runs: ['1. Delivery. Vendor shall deliver the Services in accordance with the agreed schedule.'] },
        { runs: ['2. Payment. Customer shall pay invoices within sixty days of receipt of a valid invoice.'] },
        { runs: ['3. Remedies. Injunctive relief and direct damages are available to the non-breaching party.'] },
        { runs: ['4. Indemnity. Customer shall indemnify the other party for covered claims under this section.'] },
        { runs: ['5. Notices. All notices shall be in writing.'] },
      ],
    });
    const pkg = openDocx(baseBytes);
    applyRedlines(
      pkg,
      [
        { current: 'shall deliver', proposed: 'may deliver' },
        { current: 'sixty days', proposed: 'ninety days' },
        { current: 'and direct damages', proposed: 'or direct damages' },
        { current: 'Customer shall indemnify', proposed: 'Supplier shall indemnify' },
        { current: 'All notices shall be in writing.', proposed: 'All notices shall be in writing!' },
      ],
      { track: true, defaultAuthor: 'Counsel OS' },
    );
    const report = analyzeRedlineRestraint(pkg, 'msa-redline.docx');
    expect(report.touchedParagraphs).toBe(5);
    // ONLY paragraph 5 (`.` -> `!`) is cosmetic! None of the 4 substantive legal swaps may be flagged!
    expect(report.cosmeticCandidates).toHaveLength(1);
    expect(report.cosmeticCandidates[0]!.original).toContain('All notices');
  });

  test('H1, H2, H3 regressions: provenance-first roles handle counterparty "JW REDLINE"/"Final" names, identical returns converge, and 0-accepted rejections diverge', () => {
    const m = db.createMatter({ title: 'Southwest MSA', counterparty: 'SWA', locality: 'standard' });
    const origPath = `matters/${m.id}/originals/MSA.docx`;
    const ourRedlinePath = `matters/${m.id}/MSA-redline-2026-12-25.docx`;
    const cpRedlineNamedPath = `matters/${m.id}/originals/MSA (JW REDLINE) SWA Legal 10Dec26.docx`;

    const origBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for five (5) years.'] },
        { runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] },
      ],
    });
    workspace.writeBytesExclusive(origPath, origBytes);

    const ourPkg = openDocx(origBytes);
    applyRedlines(
      ourPkg,
      [
        { current: 'five (5) years', proposed: 'three (3) years' },
        { current: 'three (3) months', proposed: 'twelve (12) months' },
      ],
      { track: true, defaultAuthor: 'Counsel OS' },
    );
    const ourBytes = ourPkg.save();
    workspace.writeBytesExclusive(ourRedlinePath, ourBytes);
    recordGeneratedRedlineSnapshot(workspace, ourRedlinePath, ourBytes, { matterId: m.id, basePath: origPath });

    // H1: Self-comparison via analyzeSentDocDelta MUST report 0 overrides!
    const selfLearn = analyzeSentDocDelta({
      workspace,
      db,
      matterId: m.id,
      lawyerFinalPath: ourRedlinePath,
    });
    expect(selfLearn.overrideCount).toBe(0);

    // H1 & H2: Counterparty returns an identical copy of our redline named `MSA (JW REDLINE) SWA Legal 10Dec26.docx`
    workspace.writeBytesExclusive(cpRedlineNamedPath, ourBytes);
    const t0 = new Date('2026-12-25T10:00:00Z');
    const t1 = new Date('2026-12-25T11:00:00Z');
    const t2 = new Date('2026-12-25T12:00:00Z');
    utimesSync(join(root, origPath), t0, t0);
    utimesSync(join(root, ourRedlinePath), t1, t1);
    utimesSync(join(root, cpRedlineNamedPath), t2, t2);

    const sameReturnReport = analyzeMatterRounds(workspace, m.id);
    expect(sameReturnReport.docs.find(d => d.path === cpRedlineNamedPath)?.role).toBe('counterparty_return');
    expect(sameReturnReport.recommendedBasePath).toBe(cpRedlineNamedPath);
    expect(sameReturnReport.convergence?.status).toBe('converging');
    expect(sameReturnReport.convergence?.reverted).toBe(0);

    // H3: Now counterparty replaces BOTH of our terms (0 accepted, 2 modified/reverted) -> must be 'diverging', NOT 'converging'!
    const cpRejectPath = `matters/${m.id}/originals/MSA v2 - Final.docx`;
    const cpRejectBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for ten (10) years with residual knowledge.'] },
        { runs: ['2. Liability Cap. Capped at one (1) month of Fees with no supercap.'] },
      ],
    });
    workspace.writeBytesExclusive(cpRejectPath, cpRejectBytes);
    const t3 = new Date('2026-12-25T13:00:00Z');
    utimesSync(join(root, cpRejectPath), t3, t3);

    const rejectReport = analyzeMatterRounds(workspace, m.id);
    expect(rejectReport.docs.find(d => d.path === cpRejectPath)?.role).toBe('counterparty_return');
    expect(rejectReport.recommendedBasePath).toBe(cpRejectPath);
    expect(rejectReport.convergence?.status).toBe('diverging');
  });

  test('C1, C2, C3, M2 regressions: traversal blocked, local_only blocked from practice.md & cloud evals (even mixed sources or post-save tightening), dismiss preserves baseline', async () => {
    const secretMatter = db.createMatter({ title: 'Secret Acquisition', counterparty: 'SecretCo', locality: 'local_only' });
    workspace.writeText(
      `matters/${secretMatter.id}/matter.md`,
      `---\ntitle: Secret Acquisition\nlocality: local_only\nstays_local: true\n---\n`,
    );
    const secretOrig = `matters/${secretMatter.id}/originals/Secret-NDA.docx`;
    const secretRedline = `matters/${secretMatter.id}/Secret-NDA-redline-2026-12-26.docx`;

    const origBytes = buildDocx({
      blocks: [
        { runs: ['1. Price. The secret price is 850 dollars per unit.'] },
        { runs: ['2. Indemnity. Customer shall indemnify Vendor without limitation.'] },
      ],
    });
    workspace.writeBytesExclusive(secretOrig, origBytes);
    const aiPkg = openDocx(origBytes);
    applyRedlines(
      aiPkg,
      [{ current: 'Customer shall indemnify Vendor without limitation.', proposed: 'Neither party has indemnity obligations.' }],
      { track: true, defaultAuthor: 'Counsel OS' },
    );
    const aiBytes = aiPkg.save();
    workspace.writeBytesExclusive(secretRedline, aiBytes);
    recordGeneratedRedlineSnapshot(workspace, secretRedline, aiBytes, { matterId: secretMatter.id, basePath: secretOrig });

    // Simulate Word edit
    const lawyerBytes = buildDocx({
      blocks: [
        { runs: ['1. Price. The secret price is 850 dollars per unit.'] },
        { runs: ['2. Indemnity. Each party mutually indemnifies the other for third-party IP infringement up to 2x annual Fees.'] },
      ],
    });
    await Bun.write(join(root, secretRedline), lawyerBytes);

    // C1: Path traversal / slash / dot tricks on matter_round_triage & analyzeMatterRounds MUST fail!
    const stdMatter = db.createMatter({ title: 'Standard Deal', locality: 'standard' });
    const stdOrig = `matters/${stdMatter.id}/originals/std.docx`;
    workspace.writeBytesExclusive(stdOrig, buildDocx({ blocks: [{ runs: ['1. Terms. Standard text.'] }] }));

    let cloudCalls = 0;
    const spyCloud: ProviderDriver = {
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
        yield { type: 'text', text: 'SHOULD NOT RUN' };
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const tools = buildEngineTools({
      workspace,
      db,
      driver: spyCloud,
      policy: { locality: 'standard', interactionMode: 'working', source: 'matter', matterId: stdMatter.id },
      activeMatterId: stdMatter.id,
      threadId: 't1',
      runId: 'r1',
    });
    const sig = { signal: new AbortController().signal };
    const triageTool = tools.find(t => t.name === 'matter_round_triage')!;

    for (const badId of [
      secretMatter.id,
      `${secretMatter.id}/`,
      `./${secretMatter.id}`,
      `${secretMatter.id}/originals`,
      `../matters/${secretMatter.id}`,
      '.',
      '../practice',
    ]) {
      await expect(triageTool.execute({ matterId: badId }, sig)).rejects.toThrow();
    }

    // C2: Learning from a local_only matter MUST refuse proposing into standard practice/practice.md!
    const localLearn = analyzeSentDocDelta({
      workspace,
      db,
      matterId: stdMatter.id, // C3: spoofed standard matterId MUST be ignored!
      lawyerFinalPath: secretRedline,
    });
    expect(localLearn.locality).toBe('local_only');
    expect(localLearn.canProposePracticeUpdate).toBe(false);
    expect(localLearn.sourceMatterIds).toContain(secretMatter.id);
    expect(localLearn.goldenEvalCase?.locality).toBe('local_only');

    // C3: Mixed sources (standard final + local_only aiDraftPath) MUST inherit local_only!
    const mixedLearn = analyzeSentDocDelta({
      workspace,
      db,
      matterId: stdMatter.id,
      lawyerFinalPath: stdOrig,
      aiDraftPath: secretRedline,
    });
    expect(mixedLearn.locality).toBe('local_only');
    expect(mixedLearn.sourceMatterIds).toContain(secretMatter.id);
    expect(mixedLearn.sourceMatterIds).toContain(stdMatter.id);

    // C3: Post-save tightening! Save a learned case while stdMatter is 'standard', then lock stdMatter to 'local_only' -> cloud eval MUST skip it!
    const stdRedline = `matters/${stdMatter.id}/std-redline-2026-12-26.docx`;
    const stdAiPkg = openDocx(workspace.readBytes(stdOrig));
    applyRedlines(stdAiPkg, [{ current: 'Standard text.', proposed: 'AI proposed clause text.' }], { track: true });
    const stdAiBytes = stdAiPkg.save();
    workspace.writeBytesExclusive(stdRedline, stdAiBytes);
    recordGeneratedRedlineSnapshot(workspace, stdRedline, stdAiBytes, { matterId: stdMatter.id, basePath: stdOrig });
    await Bun.write(
      join(root, stdRedline),
      buildDocx({ blocks: [{ runs: ['1. Terms. Lawyer refined confidential commercial standard with 12-month cap.'] }] }),
    );
    const stdLearn = analyzeSentDocDelta({ workspace, db, lawyerFinalPath: stdRedline });
    expect(stdLearn.locality).toBe('standard');
    expect(stdLearn.canProposePracticeUpdate).toBe(true);
    expect(stdLearn.practiceBulletSuggestion).not.toContain('Standard Deal'); // C2: no matter title in Practice!
    expect(stdLearn.goldenEvalCase).not.toBeNull();
    await addCustomEvalCase({ workspace, db, evalCase: stdLearn.goldenEvalCase! });

    // Now tighten stdMatter to local_only AFTER saving the golden case!
    db.updateMatterPolicy(stdMatter.id, { locality: 'local_only' });
    workspace.writeText(`matters/${stdMatter.id}/matter.md`, '---\nlocality: local_only\nstays_local: true\n---\n');
    const suite = loadEvalSuite(workspace).suite!;
    const evalReport = await runEvalSuite({
      suite,
      drivers: [spyCloud],
      workspace,
      db,
      caseIds: [stdLearn.goldenEvalCase!.id],
    });
    expect(cloudCalls).toBe(0);
    expect(evalReport.results[0]?.status).toBe('skipped_privacy');

    // M2: Dismissing banner suppresses detectWordEdits for that hash WITHOUT destroying the pre-edit snapshot baseline!
    expect(detectWordEdits(workspace, secretMatter.id)).toHaveLength(1);
    dismissWordEditBanner(workspace, secretRedline);
    expect(detectWordEdits(workspace, secretMatter.id)).toHaveLength(0);
    // Re-running analyzeSentDocDelta still finds the override against the original AI draft!
    const reLearn = analyzeSentDocDelta({ workspace, db, lawyerFinalPath: secretRedline });
    expect(reLearn.overrideCount).toBeGreaterThanOrEqual(1);
  });

  test('Milestone B tools: prepare_outbound_kit, prepare_precall_brief, docx_create_execution_package & privacy enforcement', async () => {
    const stdMatter = db.createMatter({ title: 'Acme Services MSA', locality: 'standard' });
    const secretMatter = db.createMatter({ title: 'Secret M&A', locality: 'local_only' });
    workspace.writeText(`matters/${secretMatter.id}/matter.md`, '---\nlocality: local_only\nstays_local: true\n---\n');
    const secretDoc = `matters/${secretMatter.id}/originals/Secret.docx`;
    workspace.writeBytesExclusive(secretDoc, buildDocx({ blocks: [{ runs: ['1. Secret. Strictly confidential.'] }] }));

    const origPath = `matters/${stdMatter.id}/originals/Acme_MSA.docx`;
    workspace.writeBytesExclusive(
      origPath,
      buildDocx({
        blocks: [
          { runs: ['1. Fees. Customer shall pay Fees within net 60 days.'] },
          { runs: ['2. Cap. Liability is capped at $10,000.'] },
        ],
      }),
    );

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
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };

    const cards: Array<{ cardKind: string; title: string; data: Record<string, unknown> }> = [];
    const artifacts: Array<{ path: string; kind: string }> = [];

    const tools = buildEngineTools({
      workspace,
      db,
      driver: cloudDriver,
      policy: { locality: 'standard', interactionMode: 'working', source: 'matter', matterId: stdMatter.id },
      activeMatterId: stdMatter.id,
      threadId: 't-b',
      runId: 'r-b',
      onCard: c => cards.push({ cardKind: c.cardKind, title: c.title, data: c.data }),
      onArtifactProduced: a => artifacts.push({ path: a.path, kind: a.kind }),
    });
    const sig = { signal: new AbortController().signal };

    // 1. docx_create_execution_package creates paired redline + clean copy and emits 2 artifacts + 1 card
    const execTool = tools.find(t => t.name === 'docx_create_execution_package')!;
    const execRes = (await execTool.execute(
      {
        original: origPath,
        items: [{ current: '$10,000', proposed: '12 months of Fees', comment: 'Standard market cap.' }],
        author: 'Counsel OS',
      },
      sig,
    )) as { redlinePath: string; cleanPath: string; readyToSign: boolean; openBrackets: number };
    expect(execRes.readyToSign).toBe(true);
    expect(execRes.openBrackets).toBe(0);
    expect(workspace.exists(execRes.redlinePath)).toBe(true);
    expect(workspace.exists(execRes.cleanPath)).toBe(true);
    expect(artifacts.map(a => a.kind)).toEqual(['docx-redline', 'docx-clean']);
    expect(cards.some(c => c.cardKind === 'execution_package')).toBe(true);

    // Privacy: cloud driver CANNOT build an execution package from a local_only matter!
    await expect(
      execTool.execute(
        { original: secretDoc, items: [{ current: 'Strictly', proposed: 'Very' }], author: 'Counsel OS' },
        sig,
      ),
    ).rejects.toThrow(/local_only|not permitted|denied/i);

    // 2. prepare_outbound_kit emits outbound_kit card and blocks local_only attachments
    const outboundTool = tools.find(t => t.name === 'prepare_outbound_kit')!;
    await expect(
      outboundTool.execute(
        { title: 'Leak attempt', slackClient: 'hi', attachments: [secretDoc] },
        sig,
      ),
    ).rejects.toThrow(/local_only|not permitted|denied/i);

    const kitRes = (await outboundTool.execute(
      {
        title: 'Acme MSA Round 1 Kit',
        slackClient: 'Quick update: bumped liability cap to 12 months of fees. Ready to send.',
        emailClient: { subject: 'Acme MSA — Ready for Review', body: 'Attached are redline and clean copies.' },
        forwardCounterparty: { subject: 'Re: Acme MSA', body: 'Please see our targeted markup attached.' },
        attachments: [execRes.redlinePath, execRes.cleanPath],
        openQuestions: ['Confirm billing contact email'],
      },
      sig,
    )) as { presented: boolean; channels: string[]; attachments: Array<{ path: string }> };
    expect(kitRes.presented).toBe(true);
    expect(kitRes.channels).toHaveLength(3);
    expect(kitRes.attachments).toHaveLength(2);
    expect(cards.some(c => c.cardKind === 'outbound_kit')).toBe(true);

    // 3. prepare_precall_brief emits precall_brief card
    const briefTool = tools.find(t => t.name === 'prepare_precall_brief')!;
    await briefTool.execute(
      {
        title: 'Acme MSA — 60s Pre-Call Brief',
        bottomLine: 'Only liability cap remains open; ready to close if they accept 12-month cap.',
        whatChanged: ['Accepted mutual confidentiality'],
        openDecisions: ['Whether to accept 2x super-cap for data breach'],
        talkingPoints: ['Anchor on 12-month standard cap'],
      },
      sig,
    );
    expect(cards.some(c => c.cardKind === 'precall_brief')).toBe(true);

    // H2: Cross-matter standard->standard execution package MUST be refused!
    const rivalMatter = db.createMatter({ title: 'Beta Rival MSA', locality: 'standard' });
    const rivalDoc = `matters/${rivalMatter.id}/originals/Beta.docx`;
    workspace.writeBytesExclusive(rivalDoc, buildDocx({ blocks: [{ runs: ['1. Terms. Beta rival terms.'] }] }));
    await expect(
      execTool.execute(
        { original: rivalDoc, items: [{ current: 'Beta rival', proposed: 'Alpha' }], author: 'Counsel OS' },
        sig,
      ),
    ).rejects.toThrow(/Cross-matter/i);

    // H3 + M4: Outbound kit MUST reject cross-matter files, internal notes, Practice, directories, and missing files!
    workspace.writeText('practice/practice.md', '# Practice\nInternal playbook.');
    workspace.writeText(`matters/${stdMatter.id}/notes.md`, 'Internal memo.');
    for (const badAtt of [
      rivalDoc,
      `matters/${stdMatter.id}/notes.md`,
      `matters/${stdMatter.id}/matter.md`,
      'practice/practice.md',
      `matters/${stdMatter.id}`,
      `matters/${stdMatter.id}/does-not-exist.docx`,
    ]) {
      await expect(
        outboundTool.execute({ title: 'Bad kit', slackClient: 'test', attachments: [badAtt] }, sig),
      ).rejects.toThrow();
    }

    // L2: Second execution package on same doc allocates shared matching ` (2)` suffix on BOTH files!
    const execRes2 = (await execTool.execute(
      {
        original: origPath,
        items: [{ current: '$10,000', proposed: '24 months of Fees' }],
        author: 'Counsel OS',
      },
      sig,
    )) as { redlinePath: string; cleanPath: string };
    expect(execRes2.redlinePath).toContain('(2).docx');
    expect(execRes2.cleanPath).toContain('(2).docx');
  });

  test('Milestone C tools: record_executed_contract, portfolio_query (privacy-scoped), and prepare_client_decision_brief', async () => {
    const stdMatter = db.createMatter({ title: 'Acme Services MSA', locality: 'standard' });
    const secretMatter = db.createMatter({ title: 'Project Cobalt M&A', locality: 'local_only' });
    workspace.writeText(`matters/${secretMatter.id}/matter.md`, '---\nlocality: local_only\nstays_local: true\n---\n');
    const stdClean = `matters/${stdMatter.id}/Acme-Clean.docx`;
    workspace.writeBytesExclusive(stdClean, buildDocx({ blocks: [{ runs: ['1. Executed terms.'] }] }));

    // Seed a local_only executed contract on disk
    const localDriver: ProviderDriver = {
      id: 'ollama/qwen3:14b',
      kind: 'direct',
      vendor: 'ollama',
      capabilities: {
        locality: 'local',
        auth: 'local',
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 32_000,
      },
      async *runTurn() {
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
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
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const sig = { signal: new AbortController().signal };

    const localTools = buildEngineTools({
      workspace,
      db,
      driver: localDriver,
      policy: { locality: 'local_only', interactionMode: 'working', source: 'matter', matterId: secretMatter.id },
      activeMatterId: secretMatter.id,
      threadId: 't-loc',
      runId: 'r-loc',
    });
    await localTools.find(t => t.name === 'record_executed_contract')!.execute(
      {
        title: 'Cobalt Acquisition Agreement',
        counterparty: 'Cobalt Holdings',
        documentType: 'Other',
        autoRenew: true,
        liabilityCap: 'TOPSECRET-COBALT-CAP',
        governingLaw: 'Delaware',
      },
      sig,
    );

    const cards: Array<{ cardKind: string; title: string; data: Record<string, unknown> }> = [];
    const ledgerUpdatedMatters: string[] = [];
    const cloudTools = buildEngineTools({
      workspace,
      db,
      driver: cloudDriver,
      policy: { locality: 'standard', interactionMode: 'working', source: 'matter', matterId: stdMatter.id },
      activeMatterId: stdMatter.id,
      threadId: 't-std',
      runId: 'r-std',
      onCard: c => cards.push({ cardKind: c.cardKind, title: c.title, data: c.data }),
      onLedgerUpdated: info => ledgerUpdatedMatters.push(info.matterId),
    });

    // 1. record_executed_contract logs standard contract, emits obligation_ledger card, and broadcasts ledger.updated (M2)
    const recRes = (await cloudTools.find(t => t.name === 'record_executed_contract')!.execute(
      {
        title: 'Acme Services MSA',
        counterparty: 'Acme Corp',
        documentType: 'MSA',
        executedPath: stdClean,
        expirationDate: '2027-06-30',
        autoRenew: true,
        renewalNoticeDays: 60,
        liabilityCap: '12 months fees',
        governingLaw: 'Delaware',
        obligations: [
          { description: 'Deliver annual SOC 2 report', dueDate: '2027-01-15', category: 'compliance', owner: 'us' },
        ],
      },
      sig,
    )) as { recorded: boolean; contract: { renewalNoticeDeadline?: string } };
    expect(recRes.recorded).toBe(true);
    expect(recRes.contract.renewalNoticeDeadline).toBe('2027-05-01');
    expect(cards.some(c => c.cardKind === 'obligation_ledger')).toBe(true);
    expect(ledgerUpdatedMatters).toEqual([stdMatter.id]);

    // 2. portfolio_query on cloud driver MUST exclude local_only Cobalt contract!
    const portRes = (await cloudTools.find(t => t.name === 'portfolio_query')!.execute(
      { title: 'All Delaware Auto-Renew Agreements', autoRenew: true, governingLaw: 'Delaware' },
      sig,
    )) as { contracts: Array<{ counterparty: string }>; excludedMattersCount: number };
    expect(portRes.excludedMattersCount).toBe(1);
    expect(portRes.contracts).toHaveLength(1);
    expect(portRes.contracts[0]!.counterparty).toBe('Acme Corp');
    expect(JSON.stringify(portRes)).not.toContain('TOPSECRET');
    expect(cards.some(c => c.cardKind === 'portfolio_summary')).toBe(true);

    // 3. prepare_client_decision_brief emits client_brief card
    const briefRes = (await cloudTools.find(t => t.name === 'prepare_client_decision_brief')!.execute(
      {
        title: 'Acme MSA — Executive Brief',
        counterparty: 'Acme Corp',
        recommendation: 'Sign with minor edits',
        dealSummary: 'Clean commercial deal pending one confidentiality cap fix.',
        keyCommercialTerms: [{ label: 'Cap', value: '12 months fees' }],
        decisions: [
          {
            topic: 'Confidentiality Cap',
            impact: 'high',
            plainEnglishRisk: 'Current $5k cap leaves IP unprotected.',
            ourRecommendation: 'Uncap confidentiality breaches.',
          },
        ],
      },
      sig,
    )) as { presented: boolean };
    expect(briefRes.presented).toBe(true);
    expect(cards.some(c => c.cardKind === 'client_brief')).toBe(true);
  });

  test('Milestone D tools: dealset_crosscheck, verify_provenance, client_intake_triage & privacy enforcement', async () => {
    const stdMatter = db.createMatter({ title: 'Acme Deal Set', locality: 'standard' });
    const secretMatter = db.createMatter({ title: 'Secret Deal', locality: 'local_only' });
    workspace.writeText(`matters/${secretMatter.id}/matter.md`, '---\nlocality: local_only\nstays_local: true\n---\n');
    const secretDoc = `matters/${secretMatter.id}/originals/Secret.docx`;
    workspace.writeBytesExclusive(secretDoc, buildDocx({ blocks: [{ runs: ['Secret local deal.'] }] }));

    const msaPath = `matters/${stdMatter.id}/originals/Acme-MSA.docx`;
    const sowPath = `matters/${stdMatter.id}/originals/Acme-SOW.docx`;
    const cleanNdaPath = `matters/${stdMatter.id}/originals/Clean-NDA.docx`;
    const riskyNdaPath = `matters/${stdMatter.id}/originals/Risky-NDA.docx`;

    workspace.writeBytesExclusive(
      msaPath,
      buildDocx({
        blocks: [
          { runs: ['MSA between Acme Inc. and Northstar Inc. Payment Net 30. Governed by the laws of the State of Delaware.'] },
        ],
      }),
    );
    workspace.writeBytesExclusive(
      sowPath,
      buildDocx({
        blocks: [
          { runs: ['SOW between Acme LLC and Northstar Inc. Payment Net 60. Governed by the laws of the State of California.'] },
        ],
      }),
    );
    workspace.writeBytesExclusive(
      cleanNdaPath,
      buildDocx({
        blocks: [
          { runs: ['MUTUAL NDA. Confidentiality obligations survive for three (3) years. Governed by Delaware law.'] },
        ],
      }),
    );
    workspace.writeBytesExclusive(
      riskyNdaPath,
      buildDocx({
        blocks: [
          { runs: ['NDA with residual knowledge unaided memory clause and liability capped at $5,000.'] },
        ],
      }),
    );
    workspace.writeText('practice/practice.md', '# Your Practice\n\n## Red Lines & Escalation\n- Escalate any "perpetual license" grant.\n');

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
        yield { type: 'done', output: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const cards: Array<{ cardKind: string; title: string; data: Record<string, unknown> }> = [];
    const tools = buildEngineTools({
      workspace,
      db,
      driver: cloudDriver,
      policy: { locality: 'standard', interactionMode: 'working', source: 'matter', matterId: stdMatter.id },
      activeMatterId: stdMatter.id,
      threadId: 't-d',
      runId: 'r-d',
      onCard: c => cards.push({ cardKind: c.cardKind, title: c.title, data: c.data }),
    });
    const sig = { signal: new AbortController().signal };

    // 1. dealset_crosscheck detects MSA vs SOW conflicts & blocks local_only files
    const dsTool = tools.find(t => t.name === 'dealset_crosscheck')!;
    const dsReport = (await dsTool.execute({ paths: [msaPath, sowPath] }, sig)) as {
      status: string;
      conflictCount: number;
    };
    expect(dsReport.status).toBe('conflicts_found');
    expect(dsReport.conflictCount).toBeGreaterThanOrEqual(2);
    expect(cards.some(c => c.cardKind === 'dealset_crosscheck')).toBe(true);
    await expect(dsTool.execute({ paths: [msaPath, secretDoc] }, sig)).rejects.toThrow();

    // 2. docx_create_execution_package records provenance -> verify_provenance confirms intact SHA-256!
    const execTool = tools.find(t => t.name === 'docx_create_execution_package')!;
    const execRes = (await execTool.execute(
      { original: msaPath, items: [{ current: 'Net 30', proposed: 'Net 45' }], author: 'Counsel OS' },
      sig,
    )) as { redlinePath: string; cleanPath: string };

    const provTool = tools.find(t => t.name === 'verify_provenance')!;
    const provRes = (await provTool.execute({}, sig)) as {
      receipts: Array<{ artifactIntegrity: string; receiptTampered: boolean; receipt: { artifactPath: string } }>;
    };
    expect(provRes.receipts.length).toBe(2);
    expect(provRes.receipts.every(r => r.artifactIntegrity === 'verified' && !r.receiptTampered)).toBe(true);
    expect(provRes.receipts.some(r => r.receipt.artifactPath === execRes.cleanPath)).toBe(true);
    expect(cards.some(c => c.cardKind === 'provenance_receipt')).toBe(true);

    // 3. client_intake_triage: Clean NDA -> GREEN; Risky NDA -> RED; local_only -> blocked!
    const intakeTool = tools.find(t => t.name === 'client_intake_triage')!;
    const green = (await intakeTool.execute({ path: cleanNdaPath }, sig)) as { verdict: string; selfServiceAllowed: boolean };
    expect(green.verdict).toBe('GREEN');
    expect(green.selfServiceAllowed).toBe(true);

    const red = (await intakeTool.execute({ path: riskyNdaPath }, sig)) as { verdict: string; redTriggers: unknown[] };
    expect(red.verdict).toBe('RED');
    expect(red.redTriggers.length).toBeGreaterThanOrEqual(2);
    expect(cards.some(c => c.cardKind === 'intake_verdict')).toBe(true);
    await expect(intakeTool.execute({ path: secretDoc }, sig)).rejects.toThrow();
  });
});
