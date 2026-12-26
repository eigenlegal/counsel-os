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
import { FakeDriver } from '@counsel-os/providers';
import { StateDb, WorkspaceStore } from '@counsel-os/storage';
import {
  acknowledgeWordEditSnapshot,
  addCustomEvalCase,
  analyzeMatterRounds,
  analyzeSentDocDelta,
  detectWordEdits,
  recordGeneratedRedlineSnapshot,
} from './rounds';
import { loadEvalSuite } from './evals';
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

  test('scanDocxBrackets & scanTextBrackets find unresolved placeholders while ignoring citations, links, and deleted tracked brackets', () => {
    const md = [
      '# Section 1. Fees',
      'Fees are [INSERT DOLLAR AMOUNT] payable within [●] days. See [Schedule A](https://example.com) and footnote [1] [sic] [emphasis added].',
    ].join('\n');
    const mdReport = scanTextBrackets(md, 'draft.md', true);
    expect(mdReport.count).toBe(2);
    expect(mdReport.items.map(i => i.text)).toEqual(['[INSERT DOLLAR AMOUNT]', '[●]']);
    expect(mdReport.items[0]!.section).toContain('Section 1');

    // In a tracked-changes .docx where `[TBD]` was deleted and replaced with `30`, accepted view has 0 open brackets!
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

  test('analyzeRedlineRestraint distinguishes surgical markups from punctuation-only cosmetic noise', () => {
    const baseBytes = buildDocx({
      blocks: [
        { runs: ['1. Scope. Vendor shall deliver the Services in a professional manner.'] },
        { runs: ['2. Fees. Customer shall pay Fees within thirty (30) days of invoice.'] },
        { runs: ['3. Confidentiality. Obligations survive for five (5) years after termination.'] },
        { runs: ['4. Governing Law. Governed by New York law.'] },
        { runs: ['5. Notices. All notices shall be in writing.'] },
        { runs: ['6. Assignment. Neither party may assign without consent.'] },
      ],
    });
    const pkg = openDocx(baseBytes);
    applyRedlines(
      pkg,
      [
        { current: 'five (5) years', proposed: 'three (3) years' },
        { current: 'All notices shall be in writing.', proposed: 'All notices shall be in writing!' }, // cosmetic punctuation only
      ],
      { track: true, defaultAuthor: 'Counsel OS' },
    );
    const report = analyzeRedlineRestraint(pkg, 'msa-redline.docx');
    expect(report.touchedParagraphs).toBe(2);
    expect(report.cosmeticCandidates.length).toBeGreaterThanOrEqual(1);
    expect(report.cosmeticCandidates[0]!.reason).toContain('Punctuation');
  });

  test('analyzeMatterRounds builds timeline, locks latest counterparty base, and computes 3-way convergence', () => {
    const m = db.createMatter({ title: 'Acme MSA', counterparty: 'Acme Corp', locality: 'standard' });
    const origPath = `matters/${m.id}/originals/Acme-MSA-v1.docx`;
    const ourRedlinePath = `matters/${m.id}/Acme-MSA-v1-redline-2026-12-25.docx`;
    const cpReturnPath = `matters/${m.id}/originals/Acme-MSA-v2-Counterparty.docx`;

    const origBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for five (5) years following termination.'] },
        { runs: ['2. Liability Cap. Vendor liability is capped at three (3) months of Fees.'] },
        { runs: ['3. Fees. Payable within [INSERT DAYS] days of invoice.'] },
      ],
    });
    workspace.writeBytesExclusive(origPath, origBytes);

    // Our Round 1 redline: 5->3 years, 3->12 months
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

    // Counterparty Round 2 return: accepts 3 years, reverts 12 months back to 6 months
    const cpBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for three (3) years following termination.'] },
        { runs: ['2. Liability Cap. Vendor liability is capped at six (6) months of Fees.'] },
        { runs: ['3. Fees. Payable within [INSERT DAYS] days of invoice.'] },
      ],
    });
    workspace.writeBytesExclusive(cpReturnPath, cpBytes);

    // Set deterministic increasing mtimes so chronological order is guaranteed
    const t0 = new Date('2026-12-25T10:00:00Z');
    const t1 = new Date('2026-12-25T11:00:00Z');
    const t2 = new Date('2026-12-25T12:00:00Z');
    utimesSync(join(root, origPath), t0, t0);
    utimesSync(join(root, ourRedlinePath), t1, t1);
    utimesSync(join(root, cpReturnPath), t2, t2);

    const report = analyzeMatterRounds(workspace, m.id);
    expect(report.roundCount).toBe(3);
    expect(report.recommendedBasePath).toBe(cpReturnPath);
    expect(report.totalOpenBrackets).toBe(1);
    expect(report.convergence).not.toBeNull();
    expect(report.convergence!.accepted).toBeGreaterThanOrEqual(1);
    expect(report.convergence!.modified + report.convergence!.reverted).toBeGreaterThanOrEqual(1);
  });

  test('Word Cmd+S snapshot tracking + closed-loop learning captures overrides and strictly inherits local_only locality', async () => {
    const m = db.createMatter({ title: 'Board Investigation NDA', counterparty: 'SecretCo', locality: 'local_only' });
    workspace.writeText(
      `matters/${m.id}/matter.md`,
      `---\ntitle: Board Investigation NDA\nlocality: local_only\nstays_local: true\n---\n`,
    );

    const origPath = `matters/${m.id}/originals/SecretCo-NDA.docx`;
    const redlinePath = `matters/${m.id}/SecretCo-NDA-redline-2026-12-26.docx`;

    const origBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for seven (7) years after termination.'] },
        { runs: ['2. Indemnity. Customer shall indemnify Vendor without limitation.'] },
      ],
    });
    workspace.writeBytesExclusive(origPath, origBytes);

    // AI generates redline & records immutable snapshot
    const aiPkg = openDocx(origBytes);
    applyRedlines(
      aiPkg,
      [
        { current: 'seven (7) years', proposed: 'three (3) years' },
        { current: 'Customer shall indemnify Vendor without limitation.', proposed: 'Neither party shall have any indemnity obligations.' },
      ],
      { track: true, defaultAuthor: 'Counsel OS' },
    );
    const aiBytes = aiPkg.save();
    workspace.writeBytesExclusive(redlinePath, aiBytes);
    recordGeneratedRedlineSnapshot(workspace, redlinePath, aiBytes, { matterId: m.id, basePath: origPath });

    expect(detectWordEdits(workspace, m.id)).toHaveLength(0);

    // Simulate lawyer opening redlinePath in Microsoft Word, keeping reciprocal indemnity, and hitting Cmd+S in place!
    const lawyerBytes = buildDocx({
      blocks: [
        { runs: ['1. Confidentiality. Obligations survive for three (3) years after termination.'] },
        { runs: ['2. Indemnity. Each party shall mutually indemnify the other for third-party intellectual property infringement up to 2x annual Fees.'] },
      ],
    });
    await Bun.write(join(root, redlinePath), lawyerBytes);

    const edits = detectWordEdits(workspace, m.id);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.path).toBe(redlinePath);

    const learning = analyzeSentDocDelta({
      workspace,
      db,
      matterId: m.id,
      lawyerFinalPath: redlinePath,
    });
    expect(learning.overrideCount).toBeGreaterThanOrEqual(1);
    expect(learning.locality).toBe('local_only');
    expect(learning.goldenEvalCase).not.toBeNull();
    expect(learning.goldenEvalCase!.locality).toBe('local_only');
    expect(learning.goldenEvalCase!.source).toBe('custom');

    await addCustomEvalCase({
      workspace,
      db,
      evalCase: learning.goldenEvalCase!,
    });
    const loadedSuite = loadEvalSuite(workspace).suite!;
    const savedGolden = loadedSuite.cases.find(c => c.id === learning.goldenEvalCase!.id);
    expect(savedGolden?.locality).toBe('local_only');

    acknowledgeWordEditSnapshot(workspace, redlinePath);
    expect(detectWordEdits(workspace, m.id)).toHaveLength(0);
  });

  test('chat tools emit inline cards and enforce cross-matter privacy on local_only matters', async () => {
    const secretMatter = db.createMatter({ title: 'Secret Local', locality: 'local_only' });
    workspace.writeText(`matters/${secretMatter.id}/matter.md`, '---\nlocality: local_only\nstays_local: true\n---\n');
    const secretDoc = `matters/${secretMatter.id}/originals/secret.docx`;
    workspace.writeBytesExclusive(secretDoc, buildDocx({ blocks: [{ runs: ['Secret [INSERT AMOUNT]'] }] }));

    const stdMatter = db.createMatter({ title: 'Standard Deal', locality: 'standard' });
    const stdDoc = `matters/${stdMatter.id}/originals/std.docx`;
    workspace.writeBytesExclusive(stdDoc, buildDocx({ blocks: [{ runs: ['1. Fees. Pay [INSERT FEE].'] }] }));

    const cloudDriver = new FakeDriver([], { id: 'openai/gpt-5', capabilities: { locality: 'cloud' } });
    const cards: Array<{ cardKind: string; title: string }> = [];
    const tools = buildEngineTools({
      workspace,
      db,
      driver: cloudDriver,
      policy: { locality: 'standard', interactionMode: 'working', source: 'matter', matterId: stdMatter.id },
      activeMatterId: stdMatter.id,
      threadId: 't1',
      runId: 'r1',
      onCard: c => cards.push({ cardKind: c.cardKind, title: c.title }),
    });
    const sig = { signal: new AbortController().signal };

    const scanTool = tools.find(t => t.name === 'docx_scan_brackets')!;
    const triageTool = tools.find(t => t.name === 'matter_round_triage')!;

    // Allowed on standard matter -> emits brackets & round_convergence cards
    const scanRes = (await scanTool.execute({ path: stdDoc }, sig)) as { count: number };
    expect(scanRes.count).toBe(1);
    await triageTool.execute({ matterId: stdMatter.id }, sig);
    expect(cards.map(c => c.cardKind)).toEqual(['brackets', 'round_convergence']);

    // Denied on local_only matter from cloud driver!
    await expect(scanTool.execute({ path: secretDoc }, sig)).rejects.toThrow(/denied|locality/i);
    await expect(triageTool.execute({ matterId: secretMatter.id }, sig)).rejects.toThrow(/denied|locality/i);
  });
});
