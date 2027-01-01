import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MatterLocality, VaultManifest } from '@counsel-os/contracts';
import { KernelStore } from '@counsel-os/kernel';
import { FakeDriver, ProviderRouter, type ProviderDriver } from '@counsel-os/providers';
import { WorkspaceStore } from '@counsel-os/storage';
import { createDefaultProcessRegistries, ProcessRunner, type ProcessRunView } from './index';

/** K6: model preflight, grounded quotes on findings, and per-item decisions. All data is synthetic. */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const NOTICE = 'either party gives 60 days prior written notice of non-renewal';
const EXPIRES = 'This Agreement expires on 2027-10-01';
const CAP = 'Liability is capped at fees paid in the prior 12 months.';
const MSA = `SYNTHETIC MSA.\n\n${CAP}\n\n${EXPIRES} and renews unless ${NOTICE}.\n\nGoverning law: Delaware.`;
const MSA_PATH = 'matters/m/msa.md';

const cite = (quote: string) => ({ factId: 'unknown', sourceUri: MSA_PATH, quote });

const DEAL_OUTPUT = {
  agreementType: 'MSA',
  intakeVerdict: 'YELLOW',
  checksEvaluated: 6,
  yellowTriggers: [
    { id: 'auto-renewal', rule: 'Auto-renewal', explanation: 'The term renews.', citation: cite(NOTICE) },
  ],
  obligations: {
    hasGoverningLaw: true,
    governingLawCitation: cite('Governing law: Delaware.'),
    hasLiabilityCap: true,
    liabilityCapCitation: cite(CAP),
    hasAutoRenewal: true,
    expirationDates: [
      {
        rawDateText: '2027-10-01',
        citation: cite(EXPIRES),
        noticeWindows: [
          { value: 60, unit: 'days', appliesTo: 'renewal_opt_out', obligatedParty: 'mutual', citation: cite(NOTICE) },
        ],
      },
    ],
  },
};

const local = (output: unknown = DEAL_OUTPUT) => new FakeDriver([{ output }], { id: 'ollama/synthetic' });
const cloud = (output: unknown = DEAL_OUTPUT) =>
  new FakeDriver([{ output }], {
    id: 'openai/synthetic',
    capabilities: { locality: 'cloud', auth: 'apikey' },
  });

const MANIFEST: VaultManifest = {
  version: 1,
  id: 'k6-client',
  name: 'Synthetic Client Vault',
  kind: 'client',
  principal: 'Synthetic Principal LLC',
  defaultLocality: 'standard',
  autonomyCeiling: 'L2',
  defaultActor: { name: 'Alex Morgan', role: 'Counsel', jurisdiction: 'US-DE' },
  credentialScope: 'isolated',
  connectors: {},
  mcpServers: [],
};

function createVault(drivers: ProviderDriver[], locality: MatterLocality = 'standard', defaultId?: string) {
  const root = mkdtempSync(join(tmpdir(), 'counsel-k6-'));
  const workspace = new WorkspaceStore(root);
  workspace.ensureLayout();
  const kernel = new KernelStore(workspace);
  const registries = createDefaultProcessRegistries();
  const runner = new ProcessRunner({
    workspace,
    kernel,
    lawPacks: registries.lawPacks,
    partnerConnectors: registries.partnerConnectors,
    vaultManifest: MANIFEST,
    providerRouter: new ProviderRouter(drivers, defaultId),
    now: () => new Date('2027-01-01T12:00:00.000Z'),
  });
  cleanups.push(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });
  const setMatter = (frontmatter: string) =>
    workspace.writeText('matters/m/matter.md', `---\ntitle: Synthetic Matter\nlocality: ${locality}\n${frontmatter}\n---\n`);
  setMatter('interaction_mode: working');
  workspace.writeText(MSA_PATH, MSA);
  return { workspace, kernel, runner, setMatter };
}

const runDeal = (runner: ProcessRunner, providerId?: string) =>
  runner.run({ processId: 'deal.commercial', matterId: 'm', ...(providerId ? { providerId } : {}) });

const findingOf = (view: ProcessRunView, verifierId: string) =>
  view.run.matrix!.findings.find(f => f.verifierId === verifierId)!;

describe('model preflight', () => {
  test('shows the model that the run then uses, and blocks cloud models on a local_only matter', async () => {
    const cloudDriver = cloud();
    const localDriver = local();
    const { runner } = createVault([cloudDriver, localDriver], 'local_only', cloudDriver.id);

    const check = runner.preflight({ matterId: 'm' });
    expect(check).toMatchObject({ code: 'ready', effectiveLocality: 'local_only', selected: { id: localDriver.id } });
    expect(check.providers.find(p => p.id === cloudDriver.id)).toMatchObject({ allowed: false });

    const view = await runDeal(runner);
    expect(view.run.semanticExtraction).toMatchObject({ status: 'ok', providerId: localDriver.id });
    expect(cloudDriver.recordedRequests).toHaveLength(0);
  });

  test('a blocked or unknown selected model stops the run before a run file or a model call', async () => {
    const cloudDriver = cloud();
    const { runner } = createVault([cloudDriver, local()], 'local_only');
    expect(runner.preflight({ matterId: 'm', providerId: cloudDriver.id }).code).toBe('requested_provider_blocked');
    await expect(runDeal(runner, cloudDriver.id)).rejects.toThrow(/cloud models are blocked/);
    await expect(runDeal(runner, 'ollama/absent')).rejects.toThrow(/not configured/);
    expect(cloudDriver.recordedRequests).toHaveLength(0);
    expect(runner.listRuns()).toHaveLength(0);
  });

  test('enterprise_only blocks API-key cloud models but permits enterprise cloud models', () => {
    const azure = new FakeDriver([], { id: 'azure/synthetic', capabilities: { locality: 'cloud', auth: 'azure' } });
    const { runner } = createVault([cloud(), azure], 'enterprise_only');
    const check = runner.preflight({ matterId: 'm' });
    expect(check.selected?.id).toBe(azure.id);
    expect(check.providers.map(p => p.allowed)).toEqual([false, true]);
  });

  test('uses the selected model instead of the default model', async () => {
    const first = local();
    const second = new FakeDriver([{ output: DEAL_OUTPUT }], { id: 'ollama/second' });
    const { runner } = createVault([first, second]);
    const view = await runDeal(runner, second.id);
    expect(view.run.semanticExtraction?.providerId).toBe(second.id);
    expect(first.recordedRequests).toHaveLength(0);
  });

  test('separates "no model" from "all models blocked"', () => {
    expect(createVault([]).runner.preflight({ matterId: 'm' }).code).toBe('no_provider');
    expect(createVault([cloud()], 'local_only').runner.preflight({ matterId: 'm' }).code).toBe('no_allowed_provider');
  });

  test('a walled or advisory matter is not ready, and names no model', () => {
    const { runner, kernel, setMatter } = createVault([local()]);
    const actor = kernel.ensureVaultActor(MANIFEST);
    setMatter('interaction_mode: advisory');
    const advisory = runner.preflight({ matterId: 'm' });
    expect(advisory).toMatchObject({ code: 'matter_not_permitted', reason: expect.stringContaining('advisory') });
    expect(advisory.selected).toBeUndefined();

    kernel.upsertActor({ ...actor, conflictWalls: ['deal-team-b'] });
    setMatter('interaction_mode: working\nconflict_walls: [deal-team-b]');
    const walled = runner.preflight({ matterId: 'm' });
    expect(walled).toMatchObject({ code: 'matter_not_permitted', reason: expect.stringContaining('Conflict wall') });
    expect(walled.selected).toBeUndefined();
  });
});

describe('access control on item decisions', () => {
  async function withFinding() {
    const vault = createVault([local()]);
    const view = await runDeal(vault.runner);
    const decide = (actor?: { id?: string; name: string }) =>
      vault.runner.decideItem({
        runId: view.run.runId,
        targetKind: 'finding',
        targetId: findingOf(view, 'verify-deal-governed-intake').id,
        decision: 'approve',
        ...(actor ? { actor } : {}),
      });
    const decisions = () => ({
      judgments: vault.kernel.listJudgments({ matterId: 'm' }).length,
      items: vault.runner.getRunStatus(view.run.runId)!.run.itemDecisions.length,
    });
    return { ...vault, decide, decisions };
  }

  test('a decision cannot name a person other than the vault operator', async () => {
    const { kernel, decide, decisions } = await withFinding();
    for (const actor of [{ name: 'Someone Else' }, { name: 'Alex Morgan', id: 'actor-other' }]) {
      expect(() => decide(actor)).toThrow(/Only the vault operator "Alex Morgan"/);
    }
    expect(decisions()).toEqual({ judgments: 0, items: 0 });
    expect(kernel.listActors().map(a => a.name)).toEqual(['Alex Morgan']);
    expect(decide({ name: 'Alex Morgan' }).judgment.outcome).toBe('accepted_as_is');
  });

  test('a matter that becomes advisory or walled refuses decisions', async () => {
    const { kernel, setMatter, decide, decisions } = await withFinding();
    setMatter('interaction_mode: advisory');
    expect(() => decide()).toThrow(/advisory/);

    kernel.upsertActor({ ...kernel.ensureVaultActor(MANIFEST), conflictWalls: ['deal-team-b'] });
    setMatter('interaction_mode: working\nconflict_walls: [deal-team-b]');
    expect(() => decide()).toThrow(/Conflict wall violation/);
    expect(decisions()).toEqual({ judgments: 0, items: 0 });
  });
});

describe('grounded quotes on findings', () => {
  test('each quote is verbatim source text with its surrounding text, file label, and claim', async () => {
    const { runner, workspace } = createVault([local()]);
    const view = await runDeal(runner);
    const obligations = findingOf(view, 'verify-deal-obligations-compiled');
    const quotes = obligations.citations.map(c => c.quote);
    expect(quotes).toContain(CAP);
    expect(quotes).toContain(NOTICE);
    for (const c of obligations.citations) {
      expect(MSA).toContain(`${c.before}${c.quote}${c.after}`);
      expect(c.label).toBe('msa.md');
    }
    expect(obligations.citations.find(c => c.quote === CAP)?.claim).toBe('liabilityCapCitation');
    expect(findingOf(view, 'verify-deal-governed-intake').citations.map(c => c.quote)).toEqual([NOTICE]);
    expect(workspace.readText(view.run.matrix!.matrixMarkdownPath)).toContain(`"${CAP}"`);
  });

  test('a fabricated quote never reaches a finding', async () => {
    const output = {
      ...DEAL_OUTPUT,
      obligations: { ...DEAL_OUTPUT.obligations, liabilityCapCitation: cite('Liability is capped at one dollar.') },
    };
    const view = await runDeal(createVault([local(output)]).runner);
    const all = view.run.matrix!.findings.flatMap(f => f.citations.map(c => c.quote));
    expect(all.length).toBeGreaterThan(0);
    expect(all.join(' ')).not.toContain('one dollar');
    expect(view.run.semanticExtraction?.groundingIssueCount).toBeGreaterThan(0);
  });
});

describe('Clock decisions', () => {
  async function withClock() {
    const vault = createVault([local()]);
    const view = await runDeal(vault.runner);
    const clock = view.clocks.find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out')!;
    expect(clock.computedDeadline).toBe('2027-08-02');
    const decide = (
      decision: 'approve' | 'edit' | 'reject',
      extra: { correctedDeadline?: string; acknowledgeDrift?: boolean } = {},
      runId = view.run.runId,
    ) => vault.runner.decideItem({ runId, targetKind: 'clock', targetId: clock.id, decision, ...extra });
    return { ...vault, view, clock, decide };
  }

  test('gate approval does not confirm a date: only a decision on the Clock confirms it', async () => {
    const { runner, kernel, view, clock, decide } = await withClock();
    const gate = runner.approveGate({ runId: view.run.runId, decision: 'approve' });
    expect(gate.run.status).toBe('completed');
    expect(kernel.getClock(clock.id)?.metadata?.['dateConfirmed']).toBe(false);

    const res = decide('approve');
    expect(res.judgment).toMatchObject({ outcome: 'accepted_as_is', runId: view.run.runId });
    expect(runner.getRunStatus(view.run.runId)?.clocks.find(c => c.id === clock.id)?.metadata).toMatchObject({
      dateConfirmed: true,
      dateConfirmedByActorId: res.decision.actorId,
    });
  });

  test('a corrected date is a Disengagement, and a new run on the same file keeps it', async () => {
    const { runner, clock, decide } = await withClock();
    const res = decide('edit', { correctedDeadline: 'July 30, 2027' });
    expect(res.judgment).toMatchObject({ outcome: 'edited', disengagementCategory: 'factual_error' });
    expect(res.clock?.computedDeadline).toBe('2027-07-30');

    const again = await runDeal(runner);
    const kept = again.clocks.find(c => c.id === clock.id)!;
    expect(kept.computedDeadline).toBe('2027-07-30');
    expect(kept.metadata).toMatchObject({ dateConfirmed: true, extractedDeadline: '2027-08-02' });
  });

  test('a changed source file removes the confirmation on the next run', async () => {
    const { runner, workspace, clock, decide } = await withClock();
    decide('approve');
    workspace.writeText(MSA_PATH, `${MSA}\n\nAmendment: a new exhibit is attached.`);
    const again = await runDeal(runner);
    expect(again.clocks.find(c => c.id === clock.id)?.metadata?.['dateConfirmed']).toBe(false);
  });

  test('a rejected date leaves the open docket, and the next run proposes it again', async () => {
    const { runner, clock, decide } = await withClock();
    expect(decide('reject').clock).toMatchObject({ status: 'superseded' });
    const again = await runDeal(runner);
    const reopened = again.clocks.find(c => c.id === clock.id)!;
    expect(reopened.status).toBe('open');
    expect(reopened.metadata?.['dateConfirmed']).toBe(false);
  });

  test('refuses an invalid date, the same date, and a file that changed after the run', async () => {
    const { workspace, kernel, decide } = await withClock();
    expect(() => decide('edit')).toThrow(/correctedDeadline/);
    expect(() => decide('edit', { correctedDeadline: '2027-02-30' })).toThrow(/valid date/);
    expect(() => decide('edit', { correctedDeadline: '2027-08-02' })).toThrow(/same as the current date/);
    workspace.writeText(MSA_PATH, `${MSA} Changed.`);
    expect(() => decide('approve')).toThrow(/drifted/);
    expect(kernel.listJudgments({ matterId: 'm' })).toHaveLength(0);
    expect(decide('approve', { acknowledgeDrift: true }).judgment.diffSummary).toContain('drift');
  });
});

describe('a Clock decision after the Acts were drafted', () => {
  async function withPackage() {
    const vault = createVault([local()]);
    const view = await runDeal(vault.runner);
    const clock = view.clocks.find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out')!;
    const act = view.acts.find(a => a.kind === 'commercial_deal_obligation_package')!;
    const runId = view.run.runId;
    const draft = vault.workspace.readText(act.artifactPaths[0]!);
    expect(draft).toContain('2027-08-02');
    const decideClock = (decision: 'approve' | 'edit' | 'reject', correctedDeadline?: string) =>
      vault.runner.decideItem({
        runId,
        targetKind: 'clock',
        targetId: clock.id,
        decision,
        ...(correctedDeadline ? { correctedDeadline } : {}),
      });
    const gate = (decision: 'approve' | 'edit' | 'reject', editedContent?: string) =>
      vault.runner.approveGate({ runId, actId: act.id, decision, ...(editedContent ? { editedContent } : {}) });
    return { ...vault, clock, act, runId, draft, decideClock, gate };
  }

  test('a corrected date blocks approval of the old draft, and a new run drafts the correct date', async () => {
    const { runner, workspace, kernel, clock, act, runId, decideClock, gate } = await withPackage();
    expect(runner.getRunStatus(runId)!.staleDrafts).toEqual([]);
    decideClock('edit', '2027-07-30');

    expect(runner.getRunStatus(runId)!.staleDrafts).toEqual([
      {
        actId: act.id,
        clockId: clock.id,
        triggerEvent: clock.triggerEvent,
        draftedDeadline: '2027-08-02',
        currentDeadline: '2027-07-30',
      },
    ]);
    expect(() => gate('approve')).toThrow(/2027-08-02.*2027-07-30/s);
    expect(() => runner.approveGate({ runId, decision: 'approve' })).toThrow(/2027-08-02/);
    expect(kernel.getAct(act.id)?.status).toBe('pending_approval');

    const again = await runDeal(runner);
    expect(again.staleDrafts).toEqual([]);
    const next = again.acts.find(a => a.kind === act.kind)!;
    const text = workspace.readText(next.artifactPaths[0]!);
    expect(text).toContain('2027-07-30');
    expect(text).not.toContain('2027-08-02');
    expect(runner.approveGate({ runId: again.run.runId, decision: 'approve' }).executedActs).toHaveLength(1);
  });

  test('a rejected date blocks the old draft, also after a later run opens the Clock again', async () => {
    const { runner, runId, decideClock, gate } = await withPackage();
    decideClock('reject');
    expect(runner.getRunStatus(runId)!.staleDrafts).toMatchObject([
      { draftedDeadline: '2027-08-02', currentDeadline: null },
    ]);
    expect(() => gate('approve')).toThrow(/2027-08-02.*rejected/s);

    await runDeal(runner);
    expect(() => gate('approve')).toThrow(/2027-08-02.*rejected/s);
  });

  test('an edit must remove the old date, and a reject is always possible', async () => {
    const edited = await withPackage();
    edited.decideClock('edit', '2027-07-30');
    expect(() => edited.gate('edit', `${edited.draft}\nReviewed.`)).toThrow(/2027-08-02/);
    const res = edited.gate('edit', edited.draft.replaceAll('2027-08-02', '2027-07-30'));
    expect(res.executedActs).toHaveLength(1);

    const rejected = await withPackage();
    rejected.decideClock('reject');
    expect(rejected.gate('reject').rejectedActs).toHaveLength(1);
  });

  test('a confirmed date does not block the draft, and a date set back to the drafted date unblocks it', async () => {
    const { decideClock, gate } = await withPackage();
    decideClock('approve');
    decideClock('edit', '2027-07-30');
    expect(() => gate('approve')).toThrow(/2027-08-02/);
    decideClock('edit', '2027-08-02');
    expect(gate('approve').executedActs).toHaveLength(1);
  });

  test('a date that changed on a different run also blocks the draft', async () => {
    const { runner, clock, decideClock } = await withPackage();
    const second = await runDeal(runner);
    decideClock('edit', '2027-07-30');
    expect(() => runner.approveGate({ runId: second.run.runId, decision: 'approve' })).toThrow(/2027-08-02.*2027-07-30/s);
    expect(runner.getRunStatus(second.run.runId)!.staleDrafts).toMatchObject([{ clockId: clock.id }]);
  });

  test('a confirmation of a corrected date stays a Disengagement', async () => {
    const { runner, kernel, clock, runId, decideClock } = await withPackage();
    runner.decideItem({
      runId,
      targetKind: 'clock',
      targetId: clock.id,
      decision: 'edit',
      correctedDeadline: '2027-07-30',
      disengagementCategory: 'substantive_law',
      rationale: 'The notice period has 63 days.',
    });
    const confirmed = decideClock('approve');
    expect(confirmed.decision).toMatchObject({
      decision: 'approve',
      outcome: 'edited',
      disengagementCategory: 'substantive_law',
      rationale: 'The notice period has 63 days.',
      correctedDeadline: '2027-07-30',
    });
    expect(confirmed.judgment.diffSummary).toContain('2027-07-30');
    expect(kernel.disengagementRate()).toMatchObject({ edited: 1, acceptedAsIs: 0, per100Runs: 100 });

    // Also after a reject, because the Clock still has the corrected date.
    decideClock('reject');
    expect(decideClock('approve').judgment.outcome).toBe('edited');

    // The next run proposes the corrected date, so its confirmation is not a Disengagement.
    const again = await runDeal(runner);
    const next = runner.decideItem({
      runId: again.run.runId,
      targetKind: 'clock',
      targetId: clock.id,
      decision: 'approve',
    });
    expect(next.judgment.outcome).toBe('accepted_as_is');
  });
});

describe('finding decisions', () => {
  test('approve, edit, and reject make structured judgments, and the rate counts one run', async () => {
    const { runner, kernel } = createVault([local()]);
    const view = await runDeal(runner);
    const runId = view.run.runId;
    const intake = findingOf(view, 'verify-deal-governed-intake');
    const obligations = findingOf(view, 'verify-deal-obligations-compiled');
    const rate = () => kernel.disengagementRate('process.deal.commercial');

    runner.decideItem({ runId, targetKind: 'finding', targetId: intake.id, decision: 'approve' });
    expect(rate()).toMatchObject({ totalJudgments: 1, judgedRuns: 1, per100Runs: 0 });

    const edited = runner.decideItem({
      runId,
      targetKind: 'finding',
      targetId: obligations.id,
      decision: 'edit',
      editedSummary: 'The cap does not apply to confidentiality.',
      disengagementCategory: 'substantive_law',
      rationale: 'Section 4 has a carve-out.',
    });
    expect(edited.judgment).toMatchObject({ outcome: 'edited', disengagementCategory: 'substantive_law' });
    expect(edited.judgment.diffSummary).toContain('The cap does not apply to confidentiality.');
    expect(rate()).toMatchObject({ totalJudgments: 2, judgedRuns: 1, disengagements: 1, per100Runs: 100 });
    // The run still waits for its gate decision.
    expect(edited.run.status).toBe('awaiting_approval');
  });

  test('a changed decision replaces its judgment, and the event log keeps both', async () => {
    const { runner, kernel } = createVault([local()]);
    const view = await runDeal(runner);
    const target = {
      runId: view.run.runId,
      targetKind: 'finding' as const,
      targetId: findingOf(view, 'verify-deal-governed-intake').id,
    };
    const first = runner.decideItem({ ...target, decision: 'reject' });
    const second = runner.decideItem({ ...target, decision: 'approve' });
    expect(second.judgment.id).toBe(first.judgment.id);
    expect(second.run.itemDecisions).toHaveLength(1);
    expect(kernel.disengagementRate()).toMatchObject({ totalJudgments: 1, disengagements: 0 });
    const events = runner.getRunStatus(view.run.runId)!.events.filter(e => e.type === 'item.decided');
    expect(events.map(e => e.payload['decision'])).toEqual(['reject', 'approve']);
  });

  test('a check that did not run cannot be approved, but an Actor can record an assessment', async () => {
    const { runner, kernel } = createVault([]);
    const view = await runDeal(runner);
    expect(view.run.semanticExtraction?.status).toBe('not_run');
    const target = {
      runId: view.run.runId,
      targetKind: 'finding' as const,
      targetId: findingOf(view, 'verify-deal-governed-intake').id,
    };
    expect(() => runner.decideItem({ ...target, decision: 'approve' })).toThrow(/did not run/);
    expect(kernel.listJudgments({ matterId: 'm' })).toHaveLength(0);
    const res = runner.decideItem({ ...target, decision: 'edit', editedSummary: 'I read the MSA. It is low risk.' });
    expect(res.judgment.outcome).toBe('edited');
  });

  test('refuses an item that is not in the run', async () => {
    const { runner } = createVault([local()]);
    const { run } = await runDeal(runner);
    expect(() =>
      runner.decideItem({ runId: run.runId, targetKind: 'clock', targetId: 'clk:other', decision: 'approve' }),
    ).toThrow(/is not in process run/);
  });
});
