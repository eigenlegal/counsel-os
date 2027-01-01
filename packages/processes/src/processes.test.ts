import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultManifest } from '@counsel-os/contracts';
import { stripInvisibleFormatCharsForVerification } from '@counsel-os/documents';
import { buildDocx, W_NS } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import type { ProviderDriver } from '@counsel-os/providers';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import { validateLawPack, type ArtifactGenerator, type LawPack } from './lawpack';
import {
  SYNTHETIC_REFERENCE_LAWPACK,
  syntheticLocalPartnerPlugin,
} from './reference-lawpack';
import {
  createProcessRegistries,
  PROCESS_STAGES,
  ProcessRunner,
  replayProcessEvents,
  sanitizeTextMarkupForVerification,
  type GatePauseReason,
  type ProcessRunnerOptions,
} from './runner';

function makeVaultManifest(overrides: Partial<VaultManifest> = {}): VaultManifest {
  return {
    version: 1,
    id: 'synth-co',
    name: 'Synthetic Co Vault',
    kind: 'company',
    principal: 'Synthetic Co Inc.',
    defaultLocality: 'standard',
    autonomyCeiling: 'L2',
    defaultActor: {
      name: 'Jordan Lee',
      role: 'General Counsel',
      jurisdiction: 'US-DE',
    },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
    ...overrides,
  };
}

describe('@counsel-os/processes ProcessRunner & LawPack runtime', () => {
  let root: string;
  let workspace: WorkspaceStore;
  let kernel: KernelStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-processes-runner-'));
    workspace = new WorkspaceStore(root);
    workspace.ensureLayout();
    kernel = new KernelStore(workspace);
  });

  afterEach(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  function seedMatter(
    matterId: string,
    contractText: string,
    opts: { locality?: 'standard' | 'enterprise_only' | 'local_only'; interactionMode?: 'working' | 'supervised' | 'advisory' } = {},
  ): void {
    workspace.writeText(
      `matters/${matterId}/matter.md`,
      [
        '---',
        `title: Synthetic Matter ${matterId}`,
        `locality: ${opts.locality ?? 'standard'}`,
        `interaction_mode: ${opts.interactionMode ?? 'working'}`,
        '---',
        '',
        `# Matter ${matterId}`,
      ].join('\n'),
    );
    workspace.writeText(`matters/${matterId}/agreement.md`, contractText);
  }

  function makeRunner(manifest: VaultManifest): ProcessRunner {
    saveVaultManifest(root, manifest);
    const { lawPacks, partnerConnectors } = createProcessRegistries({
      lawPacks: [SYNTHETIC_REFERENCE_LAWPACK],
      partnerConnectors: [syntheticLocalPartnerPlugin],
    });
    return new ProcessRunner({
      workspace,
      kernel,
      lawPacks,
      partnerConnectors,
      vaultManifest: manifest,
    });
  }

  test('validates LawPack referential integrity and rejects dangling verifier/generator/normSource refs', () => {
    const manifest = validateLawPack(SYNTHETIC_REFERENCE_LAWPACK);
    expect(manifest.id).toBe('synthetic.reference');
    expect(manifest.processes).toHaveLength(1);

    const broken: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      id: 'broken.pack',
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          id: 'broken.proc',
          verifierIds: ['nonexistent-verifier'],
        },
      ],
    };
    expect(() => validateLawPack(broken)).toThrow(/unknown verifier/);
  });

  test('executes full 6-stage state machine, emits verified Proof & Gap Matrix, pauses at L2 gate, and resumes on edit with Disengagement capture', async () => {
    seedMatter(
      'vendor-gap',
      [
        '# Master Services Agreement (Synthetic)',
        'Section 7. Liability: Vendor shall have unlimited liability for all claims.',
        'Section 9. Term: Expiration Date: 2027-06-30 with automatic renewal.',
        'Section 12. Governing Law: Laws of [TBD STATE].',
      ].join('\n'),
    );
    const manifest = makeVaultManifest({ autonomyCeiling: 'L2' });
    const runner = makeRunner(manifest);

    // Stage 1: stop mid-run after run_verifiers to prove event-sourced resumability across instances
    const partial = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'vendor-gap',
      stopAfterStage: 'run_verifiers',
    });
    expect(partial.run.status).toBe('running');
    expect(partial.run.completedStages).toEqual(['ingest_facts', 'bind_norms', 'run_verifiers']);
    expect(partial.run.factIds.length).toBeGreaterThanOrEqual(2);
    expect(partial.run.normIds).toHaveLength(3);
    expect(partial.run.clockIds).toHaveLength(1);
    expect(partial.run.verifierPolicyPassed).toBe(false);

    // Stage 2: construct a brand-new ProcessRunner instance and resume the exact same runId
    const runner2 = makeRunner(manifest);
    const paused = await runner2.run({
      processId: 'synthetic.compliance_review',
      matterId: 'vendor-gap',
      runId: partial.run.runId,
    });

    expect(paused.run.status).toBe('awaiting_approval');
    expect(paused.run.completedStages).toEqual([
      'ingest_facts',
      'bind_norms',
      'run_verifiers',
      'emit_proof_gap_matrix',
      'draft_remediations',
    ]);
    expect(paused.run.gate?.status).toBe('pending');
    expect(paused.run.gate?.reason).toBe('autonomy_ceiling_below_L3');

    // Verify canonical Proof & Gap Matrix contract on every finding
    const matrix = paused.run.matrix!;
    expect(matrix).toBeTruthy();
    expect(matrix.findings).toHaveLength(3);
    expect(matrix.summary.failed).toBe(2);
    expect(matrix.summary.passed).toBe(1);
    expect(matrix.summary.blockingFailures).toBe(1);
    for (const finding of matrix.findings) {
      expect(finding.factIds.length).toBeGreaterThan(0);
      expect(finding.facts.length).toBe(finding.factIds.length);
      expect(finding.normIds.length).toBeGreaterThan(0);
      expect(finding.norms.length).toBe(finding.normIds.length);
      expect(finding.provenanceReceiptHash).toMatch(/^[0-9a-f]{64}$/);
      if (finding.status === 'fail') {
        expect(finding.remediationActs.length).toBeGreaterThan(0);
        expect(finding.remediationActs[0]!.receiptHash).toMatch(/^[0-9a-f]{64}$/);
      }
    }

    // Verify replay matches persisted state
    const replayed = replayProcessEvents(paused.events);
    expect(replayed.status).toBe('awaiting_approval');
    expect(replayed.completedStages).toEqual(paused.run.completedStages);

    // Stage 3: Actor edits the drafted remediation at the L2 gate -> automatic Disengagement entry
    const editedDecision = runner2.approveGate({
      runId: paused.run.runId,
      decision: 'edit',
      editedContent: '# Remediation Memo (Actor Edited)\nCap liability at 12 months fees; super-cap 2x for IP indemnity.\n',
      disengagementCategory: 'commercial_posture',
      rationale: 'Negotiated 2x super-cap for IP infringement per commercial posture.',
      actor: {
        name: 'Jordan Lee',
        capacity: 'General Counsel',
        jurisdiction: 'US-DE',
      },
    });

    expect(editedDecision.outcome).toBe('edited');
    expect(editedDecision.run.status).toBe('completed');
    expect(editedDecision.run.completedStages).toEqual([...PROCESS_STAGES]);
    expect(editedDecision.executedActs).toHaveLength(1);
    expect(editedDecision.executedActs[0]!.status).toBe('executed');
    expect(editedDecision.executedActs[0]!.executedByActorId).toBe(editedDecision.actor.id);
    expect(editedDecision.judgments).toHaveLength(1);

    // Verify Disengagement Ledger in @counsel-os/kernel captured the named Actor edit
    const rate = kernel.disengagementRate('process.synthetic.compliance_review', { matterId: 'vendor-gap' });
    expect(rate.totalJudgments).toBe(1);
    expect(rate.edited).toBe(1);
    expect(rate.disengagements).toBe(1);
    expect(rate.byCategory['commercial_posture']).toBe(1);
    expect(rate.byAutonomyLevel.L2).toBe(1);

    // Verify EVERY ProvenanceReceipt on disk verifies cleanly (zero tampering or post-receipt mutation!)
    const provenance = verifyMatterProvenance(workspace, 'vendor-gap');
    expect(provenance.parseError).toBeUndefined();
    expect(provenance.receipts.length).toBeGreaterThanOrEqual(5);
    for (const r of provenance.receipts) {
      expect(r.artifactIntegrity).toBe('verified');
      expect(r.receiptTampered).toBe(false);
    }
  });

  test('records accepted_as_is on L2 approve and rejected disengagement on L2 reject', async () => {
    seedMatter(
      'vendor-approve',
      '# Draft MSA\nLiability: unlimited liability.\nExpiration Date: 2027-01-15.\nGoverning Law: Delaware.\n',
    );
    seedMatter(
      'vendor-reject',
      '# Draft MSA\nLiability: unlimited liability.\nExpiration Date: 2027-01-15.\nGoverning Law: Delaware.\n',
    );
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));

    const r1 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'vendor-approve' });
    expect(r1.run.status).toBe('awaiting_approval');
    const approved = runner.approveGate({ runId: r1.run.runId, decision: 'approve' });
    expect(approved.outcome).toBe('accepted_as_is');
    expect(approved.run.status).toBe('completed');
    expect(approved.executedActs[0]!.status).toBe('executed');

    const r2 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'vendor-reject' });
    expect(r2.run.status).toBe('awaiting_approval');
    const rejected = runner.approveGate({
      runId: r2.run.runId,
      decision: 'reject',
      disengagementCategory: 'substantive_law',
      rationale: 'Counterparty uses non-standard statutory indemnity regime.',
    });
    expect(rejected.outcome).toBe('rejected');
    expect(rejected.run.status).toBe('rejected');
    expect(rejected.rejectedActs[0]!.status).toBe('rejected');

    const rate = kernel.disengagementRate('process.synthetic.compliance_review');
    expect(rate.totalJudgments).toBe(2);
    expect(rate.acceptedAsIs).toBe(1);
    expect(rate.rejected).toBe(1);
    expect(rate.disengagements).toBe(1);
    expect(rate.per100Runs).toBe(50);
  });

  test('L3 auto-executes ONLY when vault autonomyCeiling === L3, verifier policy passes, and matter interactionMode === working', async () => {
    const cleanContract = [
      '# Compliant MSA (Synthetic)',
      'Section 7. Liability: Aggregate liability is capped at 12 months of fees paid or payable.',
      'Section 9. Term: Expiration Date: 2027-12-31 with 30-day renewal opt-out.',
      'Section 12. Governing Law: State of Delaware.',
    ].join('\n');
    const gappedContract = [
      '# Non-Compliant MSA (Synthetic)',
      'Section 7. Liability: Vendor accepts unlimited liability.',
      'Section 9. Term: Expiration Date: 2027-12-31.',
      'Section 12. Governing Law: State of Delaware.',
    ].join('\n');

    seedMatter('clean-l3', cleanContract);
    seedMatter('gapped-l3', gappedContract);
    seedMatter('clean-l2', cleanContract);
    seedMatter('clean-supervised', cleanContract, { interactionMode: 'supervised' });

    // 1. L3 vault + passing verifiers + working matter -> AUTO-EXECUTES
    const runnerL3 = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const autoRun = await runnerL3.run({ processId: 'synthetic.compliance_review', matterId: 'clean-l3' });
    expect(autoRun.run.status).toBe('completed');
    expect(autoRun.run.gate?.status).toBe('auto_executed');
    expect(autoRun.run.verifierPolicyPassed).toBe(true);
    expect(autoRun.judgments).toHaveLength(1);
    expect(autoRun.judgments[0]!.autonomyLevel).toBe('L3');
    expect(autoRun.judgments[0]!.outcome).toBe('accepted_as_is');

    // 2. L3 vault + FAILING blocking verifier -> MUST PAUSE at L2 gate
    const blockedL3 = await runnerL3.run({ processId: 'synthetic.compliance_review', matterId: 'gapped-l3' });
    expect(blockedL3.run.status).toBe('awaiting_approval');
    expect(blockedL3.run.gate?.reason).toBe('verifier_policy_failed');

    // 3. L3 vault + passing verifiers + supervised matter -> MUST PAUSE at L2 gate
    const supervisedL3 = await runnerL3.run({ processId: 'synthetic.compliance_review', matterId: 'clean-supervised' });
    expect(supervisedL3.run.status).toBe('awaiting_approval');
    expect(supervisedL3.run.gate?.reason).toBe('matter_interaction_mode');

    // 4. L2 vault + passing verifiers -> MUST PAUSE at L2 gate
    const runnerL2 = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const pausedL2 = await runnerL2.run({ processId: 'synthetic.compliance_review', matterId: 'clean-l2' });
    expect(pausedL2.run.status).toBe('awaiting_approval');
    expect(pausedL2.run.gate?.reason).toBe('autonomy_ceiling_below_L3');
  });

  function makeCustomRunner(
    pack: LawPack,
    manifest: VaultManifest,
    extra: Partial<ProcessRunnerOptions> = {},
    plugins = [syntheticLocalPartnerPlugin],
  ): ProcessRunner {
    saveVaultManifest(root, manifest);
    const { lawPacks, partnerConnectors } = createProcessRegistries({
      lawPacks: [pack],
      partnerConnectors: plugins,
    });
    return new ProcessRunner({
      workspace,
      kernel,
      lawPacks,
      partnerConnectors,
      vaultManifest: manifest,
      ...extra,
    });
  }

  function makeTwoActPack(): LawPack {
    const secondGen: ArtifactGenerator = {
      id: 'gen-second-memo',
      name: 'Secondary Remediation Generator',
      artifactKind: 'memo',
      actKind: 'remediation_checklist',
      generate() {
        return {
          fileName: 'second-remediation.md',
          artifactKind: 'memo',
          title: 'Secondary Remediation Checklist',
          summary: 'Checklist for secondary review.',
          content: '# Secondary Remediation Checklist\n- Verify cap schedule.\n',
          findingVerifierIds: ['verify-liability-cap'],
        };
      },
    };
    return {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      artifactGenerators: [...SYNTHETIC_REFERENCE_LAWPACK.artifactGenerators, secondGen],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          artifactGeneratorIds: ['gen-remediation-memo', 'gen-second-memo'],
        },
      ],
    };
  }

  const CLEAN_CONTRACT = [
    '# Compliant MSA (Synthetic)',
    'Section 7. Liability: Aggregate liability is capped at 12 months of fees paid or payable.',
    'Section 9. Term: Expiration Date: 2027-12-31 with 30-day renewal opt-out.',
    'Section 12. Governing Law: State of Delaware.',
  ].join('\n');

  const GAPPED_CONTRACT = [
    '# Non-Compliant MSA (Synthetic)',
    'Section 7. Liability: Vendor assumes unlimited liability.',
    'Section 9. Term: Expiration Date: 2027-12-31.',
    'Section 12. Governing Law: State of Delaware.',
  ].join('\n');

  test('blocks cross-matter actId writes and rejects unknown actIds at L2 approval gate', async () => {
    seedMatter('m-a', GAPPED_CONTRACT, { locality: 'standard' });
    seedMatter('m-b', GAPPED_CONTRACT, { locality: 'local_only' });
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));

    const runA = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-a' });
    const runB = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-b' });
    const filesInBBefore = workspace.walkFiles('matters/m-b').map(f => f.path).sort();

    // Cross-matter actId MUST throw before any write or kernel mutation
    expect(() =>
      runner.approveGate({
        runId: runA.run.runId,
        matterId: 'm-a',
        actId: runB.run.remediationActIds[0]!,
        decision: 'edit',
        editedContent: 'cross-matter write attempt\n',
      }),
    ).toThrow(/not pending approval/);

    const filesInBAfter = workspace.walkFiles('matters/m-b').map(f => f.path).sort();
    expect(filesInBAfter).toEqual(filesInBBefore);
    expect(kernel.getAct(runB.run.remediationActIds[0]!)!.status).toBe('pending_approval');
    expect(kernel.getAct(runA.run.remediationActIds[0]!)!.status).toBe('pending_approval');
    expect(runner.getRunStatus(runA.run.runId)!.run.status).toBe('awaiting_approval');
    expect(runner.getRunStatus(runB.run.runId)!.run.status).toBe('awaiting_approval');
    expect(kernel.listJudgments()).toHaveLength(0);

    // Unknown / typo actId MUST throw and leave real act pending
    expect(() =>
      runner.approveGate({
        runId: runA.run.runId,
        matterId: 'm-a',
        actId: 'act:nonexistent-typo',
        decision: 'approve',
      }),
    ).toThrow(/not pending approval/);
    expect(runner.getRunStatus(runA.run.runId)!.run.status).toBe('awaiting_approval');
    expect(kernel.getAct(runA.run.remediationActIds[0]!)!.status).toBe('pending_approval');
    expect(kernel.listJudgments()).toHaveLength(0);
  });

  test('keeps multi-act run awaiting_approval across partial per-act decisions and computes mixed final status', async () => {
    seedMatter('m-multi-mixed', GAPPED_CONTRACT);
    seedMatter('m-multi-all-reject', GAPPED_CONTRACT);
    const runner = makeCustomRunner(makeTwoActPack(), makeVaultManifest({ autonomyCeiling: 'L2' }));

    // 1. Mixed approve + reject across 2 pending acts
    const paused = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-multi-mixed' });
    expect(paused.run.status).toBe('awaiting_approval');
    expect(paused.run.remediationActIds).toHaveLength(2);
    expect(paused.run.gate?.pendingActIds).toEqual(paused.run.remediationActIds);

    const [act1, act2] = paused.run.remediationActIds as [string, string];

    const first = runner.approveGate({ runId: paused.run.runId, actId: act1, decision: 'approve' });
    expect(first.outcome).toBe('accepted_as_is');
    expect(first.run.status).toBe('awaiting_approval');
    expect(first.run.gate?.status).toBe('pending');
    expect(first.run.gate?.pendingActIds).toEqual([act2]);
    expect(kernel.getAct(act1)!.status).toBe('executed');
    expect(kernel.getAct(act2)!.status).toBe('pending_approval');
    expect(replayProcessEvents(first.events).status).toBe('awaiting_approval');

    // Re-deciding already-decided act1 must throw
    expect(() =>
      runner.approveGate({ runId: paused.run.runId, actId: act1, decision: 'reject' }),
    ).toThrow(/not pending approval/);

    const second = runner.approveGate({
      runId: paused.run.runId,
      actId: act2,
      decision: 'reject',
      rationale: 'Secondary checklist not needed for this counterparty.',
    });
    expect(second.outcome).toBe('rejected');
    expect(second.run.status).toBe('completed');
    expect(second.run.gate?.status).toBe('partially_approved');
    expect(second.run.gate?.pendingActIds).toEqual([]);
    expect(second.run.gate?.judgmentIds).toHaveLength(2);
    expect(kernel.getAct(act2)!.status).toBe('rejected');
    expect(kernel.listJudgments({ matterId: 'm-multi-mixed' })).toHaveLength(2);
    expect(replayProcessEvents(second.events).status).toBe('completed');

    // 2. All acts rejected sequentially -> run status becomes rejected
    const paused2 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-multi-all-reject' });
    const [b1, b2] = paused2.run.remediationActIds as [string, string];
    const r1 = runner.approveGate({ runId: paused2.run.runId, actId: b1, decision: 'reject' });
    expect(r1.run.status).toBe('awaiting_approval');
    const r2 = runner.approveGate({ runId: paused2.run.runId, actId: b2, decision: 'reject' });
    expect(r2.run.status).toBe('rejected');
    expect(r2.run.gate?.status).toBe('rejected');
    expect(replayProcessEvents(r2.events).status).toBe('rejected');
  });

  test('requires editedContent for edit decisions and requires actId when editing with multiple pending acts', async () => {
    seedMatter('m-edit-rules', GAPPED_CONTRACT);
    const runner = makeCustomRunner(makeTwoActPack(), makeVaultManifest({ autonomyCeiling: 'L2' }));
    const paused = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-edit-rules' });
    const [act1, act2] = paused.run.remediationActIds as [string, string];

    // decision=edit without editedContent must throw
    expect(() =>
      runner.approveGate({ runId: paused.run.runId, actId: act1, decision: 'edit' }),
    ).toThrow(/requires non-empty editedContent/);

    // decision=edit with whitespace-only editedContent must throw
    expect(() =>
      runner.approveGate({ runId: paused.run.runId, actId: act1, decision: 'edit', editedContent: '   \n' }),
    ).toThrow(/requires non-empty editedContent/);

    // decision=edit with multiple pending acts and no actId must throw
    expect(() =>
      runner.approveGate({ runId: paused.run.runId, decision: 'edit', editedContent: '# Edited\n' }),
    ).toThrow(/specify actId/);

    // decision=approve with editedContent and multiple pending acts and no actId must throw
    expect(() =>
      runner.approveGate({ runId: paused.run.runId, decision: 'approve', editedContent: '# Edited\n' }),
    ).toThrow(/specify actId/);

    expect(kernel.listJudgments({ matterId: 'm-edit-rules' })).toHaveLength(0);

    // Specifying actId edits ONLY act1 and leaves act2 pending
    const editedFirst = runner.approveGate({
      runId: paused.run.runId,
      actId: act1,
      decision: 'edit',
      editedContent: '# Edited First Memo\nUpdated cap.\n',
    });
    expect(editedFirst.outcome).toBe('edited');
    expect(editedFirst.run.status).toBe('awaiting_approval');
    expect(editedFirst.run.gate?.pendingActIds).toEqual([act2]);
    expect(editedFirst.judgments).toHaveLength(1);
    expect(editedFirst.judgments[0]!.outcome).toBe('edited');

    const approvedSecond = runner.approveGate({
      runId: paused.run.runId,
      actId: act2,
      decision: 'approve',
    });
    expect(approvedSecond.run.status).toBe('completed');
    expect(approvedSecond.run.gate?.status).toBe('edited');
    expect(approvedSecond.judgments[0]!.outcome).toBe('accepted_as_is');
  });

  test('fails closed on missing PartnerConnector plugin and blocks L3 auto-execution when required norms are unbound', async () => {
    seedMatter('m-missing-conn', CLEAN_CONTRACT);
    const missingPluginPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      id: 'synthetic.missing-connector',
      normSources: [
        {
          id: 'ns-courtlistener',
          name: 'CourtListener',
          jurisdiction: 'US',
          hierarchy: 'case_law',
          connectorId: 'courtlistener',
          queryTemplate: { query: 'liability cap' },
        },
      ],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          normSourceIds: ['ns-courtlistener'],
        },
      ],
    };

    const runnerMissing = makeCustomRunner(missingPluginPack, makeVaultManifest({ autonomyCeiling: 'L3' }));
    await expect(
      runnerMissing.run({ processId: 'synthetic.compliance_review', matterId: 'm-missing-conn' }),
    ).rejects.toThrow(/connector plugin "courtlistener".*not registered/i);
    expect(runnerMissing.listRuns({ matterId: 'm-missing-conn' })[0]?.status).toBe('failed');
    expect(kernel.listJudgments({ matterId: 'm-missing-conn' })).toHaveLength(0);

    // Even if a plugin IS registered but returns 0 norms, findings have normIds=[] -> L3 auto-execution MUST pause
    seedMatter('m-empty-norms', CLEAN_CONTRACT);
    const emptyPlugin = {
      manifest: syntheticLocalPartnerPlugin.manifest,
      query: () => [],
    };
    const runnerEmpty = makeCustomRunner(
      SYNTHETIC_REFERENCE_LAWPACK,
      makeVaultManifest({ autonomyCeiling: 'L3' }),
      {},
      [emptyPlugin],
    );
    const paused = await runnerEmpty.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-empty-norms',
    });
    expect(paused.run.verifierPolicyPassed).toBe(false);
    expect(paused.run.status).toBe('awaiting_approval');
    expect(paused.run.gate?.reason).toBe('verifier_policy_failed');
  });

  test('enforces isProviderAllowedByLocality before handing provider to generators and records true modelLocality in receipts', async () => {
    const cloudDriver: ProviderDriver = {
      id: 'openai/gpt-5',
      vendor: 'openai',
      kind: 'direct',
      capabilities: {
        locality: 'cloud',
        auth: 'apikey',
        tools: true,
        caching: true,
        thinking: true,
        vision: false,
        webSearch: false,
        contextTokens: 128_000,
      },
      async *runTurn() {},
    };
    const enterpriseDriver: ProviderDriver = {
      id: 'azure/gpt-5',
      vendor: 'azure',
      kind: 'direct',
      capabilities: {
        locality: 'cloud',
        auth: 'azure',
        tools: true,
        caching: true,
        thinking: true,
        vision: false,
        webSearch: false,
        contextTokens: 128_000,
      },
      async *runTurn() {},
    };
    const localDriver: ProviderDriver = {
      id: 'ollama/llama3',
      vendor: 'ollama',
      kind: 'direct',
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
      async *runTurn() {},
    };

    const observed: Array<string | null> = [];
    const spyingPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      artifactGenerators: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.artifactGenerators[0]!,
          generate(ctx) {
            observed.push(ctx.provider?.id ?? null);
            return SYNTHETIC_REFERENCE_LAWPACK.artifactGenerators[0]!.generate(ctx);
          },
        },
      ],
    };

    // 1. local_only matter blocks cloud provider (and malformed provider lacking capabilities)
    seedMatter('m-loc-cloud', GAPPED_CONTRACT, { locality: 'local_only' });
    const rLocalCloud = makeCustomRunner(spyingPack, makeVaultManifest(), { provider: cloudDriver });
    await rLocalCloud.run({ processId: 'synthetic.compliance_review', matterId: 'm-loc-cloud' });
    expect(observed.at(-1)).toBeNull();
    const locCloudReceipts = verifyMatterProvenance(workspace, 'm-loc-cloud').receipts.filter(r =>
      r.receipt.tool.includes('generator:gen-remediation-memo'),
    );
    expect(locCloudReceipts[0]!.receipt.modelLocality).toBe('local');
    expect(locCloudReceipts[0]!.receipt.providerId).toBeUndefined();

    // Malformed provider missing capabilities also fails closed on local_only
    seedMatter('m-loc-malformed', GAPPED_CONTRACT, { locality: 'local_only' });
    await makeCustomRunner(spyingPack, makeVaultManifest(), {
      provider: { id: 'cloud-openai', locality: 'cloud' } as unknown as ProviderDriver,
    }).run({ processId: 'synthetic.compliance_review', matterId: 'm-loc-malformed' });
    expect(observed.at(-1)).toBeNull();

    // 2. local_only matter allows local provider
    seedMatter('m-loc-local', GAPPED_CONTRACT, { locality: 'local_only' });
    const rLocalOk = makeCustomRunner(spyingPack, makeVaultManifest(), { provider: localDriver });
    await rLocalOk.run({ processId: 'synthetic.compliance_review', matterId: 'm-loc-local' });
    expect(observed.at(-1)).toBe('ollama/llama3');
    const locOkReceipts = verifyMatterProvenance(workspace, 'm-loc-local').receipts.filter(r =>
      r.receipt.tool.includes('generator:gen-remediation-memo'),
    );
    expect(locOkReceipts[0]!.receipt.modelLocality).toBe('local');
    expect(locOkReceipts[0]!.receipt.providerId).toBe('ollama/llama3');

    // 3. enterprise_only matter blocks non-enterprise cloud provider, allows Azure enterprise provider
    seedMatter('m-ent-block', GAPPED_CONTRACT, { locality: 'enterprise_only' });
    await makeCustomRunner(spyingPack, makeVaultManifest(), { provider: cloudDriver }).run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-ent-block',
    });
    expect(observed.at(-1)).toBeNull();

    seedMatter('m-ent-ok', GAPPED_CONTRACT, { locality: 'enterprise_only' });
    await makeCustomRunner(spyingPack, makeVaultManifest(), { provider: enterpriseDriver }).run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-ent-ok',
    });
    expect(observed.at(-1)).toBe('azure/gpt-5');
    const entReceipts = verifyMatterProvenance(workspace, 'm-ent-ok').receipts.filter(r =>
      r.receipt.tool.includes('generator:gen-remediation-memo'),
    );
    expect(entReceipts[0]!.receipt.modelLocality).toBe('cloud');
    expect(entReceipts[0]!.receipt.providerId).toBe('azure/gpt-5');

    // 4. standard matter allows cloud provider and records true modelLocality: 'cloud'
    seedMatter('m-std-cloud', GAPPED_CONTRACT, { locality: 'standard' });
    await makeCustomRunner(spyingPack, makeVaultManifest(), { provider: cloudDriver }).run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-std-cloud',
    });
    expect(observed.at(-1)).toBe('openai/gpt-5');
    const stdReceipts = verifyMatterProvenance(workspace, 'm-std-cloud').receipts.filter(r =>
      r.receipt.tool.includes('generator:gen-remediation-memo'),
    );
    expect(stdReceipts[0]!.receipt.modelLocality).toBe('cloud');
    expect(stdReceipts[0]!.receipt.providerId).toBe('openai/gpt-5');
  });

  test('blocks L3 auto-execution when source evidence drifts after run_verifiers', async () => {
    seedMatter('m-drift', CLEAN_CONTRACT);
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));

    const partial = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-drift',
      stopAfterStage: 'run_verifiers',
    });
    expect(partial.run.verifierPolicyPassed).toBe(true);

    // Mutate source agreement after verification
    workspace.writeText('matters/m-drift/agreement.md', GAPPED_CONTRACT);

    const resumed = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-drift',
      runId: partial.run.runId,
    });
    expect(resumed.run.status).toBe('awaiting_approval');
    expect(resumed.run.gate?.status).toBe('pending');
    expect(resumed.run.gate?.reason).toBe('evidence_drifted');
    expect(resumed.run.gate?.rationale).toContain('matters/m-drift/agreement.md');
    expect(kernel.listJudgments({ matterId: 'm-drift' })).toHaveLength(0);
  });

  test('rejects contradictory verifier output (passed:false with status:pass or passed:true with status:fail)', async () => {
    seedMatter('m-contra-pass', CLEAN_CONTRACT);
    const badPassPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map((v, idx) =>
        idx === 0
          ? {
              ...v,
              run: async ctx => ({
                ...(await v.run(ctx)),
                passed: false,
                status: 'pass' as const,
              }),
            }
          : v,
      ),
    };
    const r1 = makeCustomRunner(badPassPack, makeVaultManifest({ autonomyCeiling: 'L3' }));
    await expect(
      r1.run({ processId: 'synthetic.compliance_review', matterId: 'm-contra-pass' }),
    ).rejects.toThrow(/contradiction.*pass/i);
    expect(kernel.listJudgments({ matterId: 'm-contra-pass' })).toHaveLength(0);

    seedMatter('m-contra-fail', GAPPED_CONTRACT);
    const badFailPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map((v, idx) =>
        idx === 0
          ? {
              ...v,
              run: async ctx => ({
                ...(await v.run(ctx)),
                passed: true,
                status: 'fail' as const,
              }),
            }
          : v,
      ),
    };
    const r2 = makeCustomRunner(badFailPack, makeVaultManifest({ autonomyCeiling: 'L3' }));
    await expect(
      r2.run({ processId: 'synthetic.compliance_review', matterId: 'm-contra-fail' }),
    ).rejects.toThrow(/contradiction.*fail/i);
  });

  test('resumes cleanly after draft_remediations failure for both binary and varying text artifacts without EEXIST, stale errors, or broken receipts', async () => {
    // 1. Binary artifact + flaky second generator
    seedMatter('m-resume-bin', GAPPED_CONTRACT);
    let attempts = 0;
    const binGen: ArtifactGenerator = {
      id: 'gen-bin-docx',
      name: 'Binary Docx Generator',
      artifactKind: 'memo',
      actKind: 'remediation_docx',
      generate() {
        return {
          fileName: 'remediation.docx',
          artifactKind: 'memo',
          title: 'Binary Remediation',
          summary: 'Binary artifact.',
          content: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
          findingVerifierIds: ['verify-liability-cap'],
        };
      },
    };
    const flakyGen: ArtifactGenerator = {
      id: 'gen-flaky',
      name: 'Flaky Generator',
      artifactKind: 'memo',
      actKind: 'remediation_note',
      generate() {
        if (attempts++ === 0) throw new Error('transient');
        return {
          fileName: 'note.md',
          artifactKind: 'memo',
          title: 'Follow-up Note',
          summary: 'Succeeded on retry.',
          content: '# Follow-up Note\nRecovered cleanly.\n',
          findingVerifierIds: ['verify-liability-cap'],
        };
      },
    };
    const binPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        remediationGeneratorIds: [],
      })),
      artifactGenerators: [binGen, flakyGen],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          artifactGeneratorIds: ['gen-bin-docx', 'gen-flaky'],
        },
      ],
    };
    const rBin = makeCustomRunner(binPack, makeVaultManifest({ autonomyCeiling: 'L2' }));
    await expect(
      rBin.run({ processId: 'synthetic.compliance_review', matterId: 'm-resume-bin' }),
    ).rejects.toThrow('transient');
    const failedBin = rBin.listRuns({ matterId: 'm-resume-bin' })[0]!;
    expect(failedBin.status).toBe('failed');
    expect(failedBin.error).toBe('transient');

    const resumedBin = await rBin.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-resume-bin',
      runId: failedBin.runId,
    });
    expect(resumedBin.run.status).toBe('awaiting_approval');
    expect(resumedBin.run.error).toBeNull();
    const binProv = verifyMatterProvenance(workspace, 'm-resume-bin');
    for (const rec of binProv.receipts) {
      expect(rec.artifactIntegrity).toBe('verified');
      expect(rec.receiptTampered).toBe(false);
    }

    // 2. Varying text artifact + flaky generator -> writes immutable revision, clears run.error, ALL receipts stay verified
    seedMatter('m-resume-text', GAPPED_CONTRACT);
    let textAttempt = 0;
    const varyingGen: ArtifactGenerator = {
      id: 'gen-varying',
      name: 'Varying Text Generator',
      artifactKind: 'memo',
      actKind: 'remediation_memo',
      generate() {
        return {
          fileName: 'varying.md',
          artifactKind: 'memo',
          title: 'Varying Memo',
          summary: 'Content changes across retries.',
          content: `# Varying Draft ${textAttempt}\n`,
          findingVerifierIds: ['verify-liability-cap'],
        };
      },
    };
    const flakyNullGen: ArtifactGenerator = {
      id: 'gen-flaky-null',
      name: 'Flaky Null Generator',
      artifactKind: 'memo',
      actKind: 'remediation_check',
      generate() {
        if (textAttempt++ === 0) throw new Error('transient');
        return null;
      },
    };
    const textPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        remediationGeneratorIds: [],
      })),
      artifactGenerators: [varyingGen, flakyNullGen],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          artifactGeneratorIds: ['gen-varying', 'gen-flaky-null'],
        },
      ],
    };
    const rText = makeCustomRunner(textPack, makeVaultManifest({ autonomyCeiling: 'L2' }));
    await expect(
      rText.run({ processId: 'synthetic.compliance_review', matterId: 'm-resume-text' }),
    ).rejects.toThrow('transient');
    const failedText = rText.listRuns({ matterId: 'm-resume-text' })[0]!;
    expect(failedText.error).toBe('transient');

    const resumedText = await rText.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-resume-text',
      runId: failedText.runId,
    });
    expect(resumedText.run.status).toBe('awaiting_approval');
    expect(resumedText.run.error).toBeNull();
    expect(resumedText.acts[0]!.artifactPaths[0]).toMatch(/varying-r2\.md$/);

    const textProv = verifyMatterProvenance(workspace, 'm-resume-text');
    expect(textProv.receipts.length).toBeGreaterThanOrEqual(4);
    for (const rec of textProv.receipts) {
      expect(rec.artifactIntegrity).toBe('verified');
      expect(rec.receiptTampered).toBe(false);
    }
  });

  test('serializes concurrent resumes of the same runId so only one L3 execution and judgment occur', async () => {
    seedMatter('m-concurrent', CLEAN_CONTRACT);
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const partial = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-concurrent',
      stopAfterStage: 'ingest_facts',
    });

    const [a, b] = await Promise.all([
      runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-concurrent', runId: partial.run.runId }),
      runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-concurrent', runId: partial.run.runId }),
    ]);
    expect(a.run.status).toBe('completed');
    expect(b.run.status).toBe('completed');
    expect(a.run.gate?.status).toBe('auto_executed');
    expect(b.run.gate?.status).toBe('auto_executed');
    expect(kernel.listJudgments({ matterId: 'm-concurrent' })).toHaveLength(1);
  });

  test('chunks long contracts past 7,500 chars into linked Facts without dropping tail clauses at L3', async () => {
    const filler = 'Section. The parties agree to cooperate in good faith on scheduling matters.\n'.repeat(120);
    const longContract = `${CLEAN_CONTRACT}\n${filler}\nAmendment: Vendor accepts unlimited liability.\n`;
    expect(longContract.length).toBeGreaterThan(8500);
    seedMatter('m-long-l3', longContract);

    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const view = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-long-l3',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');
    expect(view.run.gate?.reason).toBe('verifier_policy_failed');
    expect(view.run.verifierOutcomes.find(v => v.verifierId === 'verify-liability-cap')?.status).toBe('fail');
    expect(kernel.listJudgments({ matterId: 'm-long-l3' })).toHaveLength(0);

    const docFacts = kernel
      .listFacts({ matterId: 'm-long-l3' })
      .filter(f => f.sourceRef.uri === 'matters/m-long-l3/agreement.md')
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(docFacts.length).toBeGreaterThanOrEqual(2);
    expect(docFacts.every(f => f.data?.['truncated'] === false)).toBe(true);
    expect(docFacts.map(f => f.content).join('\n')).toContain('Vendor accepts unlimited liability.');
  });

  test('records unreadable, corrupt, and empty documents in ingest_facts event and matrix and forces L2 gate at L3', async () => {
    seedMatter('m-bad-docs', CLEAN_CONTRACT);
    workspace.writeBytesExclusive('matters/m-bad-docs/amendment.pdf', new TextEncoder().encode('%PDF-1.4 broken'));
    workspace.writeBytesExclusive('matters/m-bad-docs/sideletter.docx', new Uint8Array([1, 2, 3, 4]));
    workspace.writeText('matters/m-bad-docs/empty-notes.md', '   \n\t\n');

    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const view = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-bad-docs',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');
    expect(view.run.gate?.reason).toBe('incomplete_evidence');
    expect(kernel.listJudgments({ matterId: 'm-bad-docs' })).toHaveLength(0);

    // Recorded in run record, ingest_facts stage event, Proof & Gap Matrix JSON, findings, and markdown
    expect(view.run.ingestionIssues).toHaveLength(3);
    const issuePaths = view.run.ingestionIssues.map(i => i.path).sort();
    expect(issuePaths).toEqual([
      'matters/m-bad-docs/amendment.pdf',
      'matters/m-bad-docs/empty-notes.md',
      'matters/m-bad-docs/sideletter.docx',
    ]);
    const pdfIssue = view.run.ingestionIssues.find(i => i.path.endsWith('amendment.pdf'));
    expect(pdfIssue?.kind).toBe('unreadable_file');
    expect(pdfIssue?.byteLength).toBe(15);

    const ingestEvent = view.events.find(e => e.type === 'stage.completed' && e.stage === 'ingest_facts');
    expect(ingestEvent?.payload['skippedFileCount']).toBe(3);
    expect(Array.isArray(ingestEvent?.payload['ingestionIssues'])).toBe(true);

    expect(view.run.matrix?.ingestionIssues).toHaveLength(3);
    const ingestFindings = view.run.matrix?.findings.filter(f => f.verifierId === 'builtin:evidence-ingestion') ?? [];
    expect(ingestFindings).toHaveLength(3);
    expect(ingestFindings.every(f => f.status === 'fail' && f.blocking)).toBe(true);

    const matrixMd = workspace.readText(view.run.matrix!.matrixMarkdownPath);
    expect(matrixMd).toContain('Incomplete / Skipped Evidence');
    expect(matrixMd).toContain('matters/m-bad-docs/amendment.pdf');
    expect(matrixMd).toContain('matters/m-bad-docs/sideletter.docx');
    expect(matrixMd).toContain('matters/m-bad-docs/empty-notes.md');
  });

  test('scopes bound norms per matter so running matter B never removes or overwrites matter A norms', async () => {
    seedMatter('m-norm-a', GAPPED_CONTRACT, { locality: 'standard' });
    seedMatter('m-norm-b', GAPPED_CONTRACT, { locality: 'local_only' });
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));

    const partialA = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-norm-a',
      stopAfterStage: 'bind_norms',
    });
    const normsABefore = kernel.listNorms({ matterId: 'm-norm-a' }).map(n => n.id).sort();
    expect(normsABefore).toHaveLength(3);

    await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-norm-b',
    });

    const normsAAfter = kernel.listNorms({ matterId: 'm-norm-a' }).map(n => n.id).sort();
    const normsB = kernel.listNorms({ matterId: 'm-norm-b' }).map(n => n.id).sort();
    expect(normsAAfter).toEqual(normsABefore);
    expect(normsB).toHaveLength(3);
    expect(normsAAfter.every(id => !normsB.includes(id))).toBe(true);

    const diskNormsA = JSON.parse(workspace.readText('matters/m-norm-a/kernel/norms.json')) as { items: unknown[] };
    const diskNormsB = JSON.parse(workspace.readText('matters/m-norm-b/kernel/norms.json')) as { items: unknown[] };
    expect(diskNormsA.items).toHaveLength(3);
    expect(diskNormsB.items).toHaveLength(3);

    // Resuming matter A after matter B ran binds all 3 norms cleanly
    const resumedA = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-norm-a',
      runId: partialA.run.runId,
    });
    expect(resumedA.run.status).toBe('awaiting_approval');
    for (const f of resumedA.run.matrix!.findings) {
      expect(f.norms.length).toBeGreaterThanOrEqual(1);
    }
  });

  test('verifies drafted artifact receipt integrity before L3 auto-execution and before L2 approve/edit', async () => {
    // 1. L3 run: tamper with draft after draft_remediations -> blocks L3 with draft_integrity_failed
    seedMatter('m-tamper-l3', CLEAN_CONTRACT);
    const alwaysDraftGen: ArtifactGenerator = {
      ...SYNTHETIC_REFERENCE_LAWPACK.artifactGenerators[0]!,
      id: 'gen-always',
      generate: () => ({
        fileName: 'clearance.md',
        artifactKind: 'memo',
        title: 'Clearance Draft',
        summary: 'Draft for L3',
        content: '# Original Clearance\n',
        findingVerifierIds: ['verify-liability-cap'],
      }),
    };
    const packAlways: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        remediationGeneratorIds: [],
      })),
      artifactGenerators: [alwaysDraftGen],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          artifactGeneratorIds: ['gen-always'],
        },
      ],
    };
    const l3Runner = makeCustomRunner(packAlways, makeVaultManifest({ autonomyCeiling: 'L3' }));
    const partial = await l3Runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-tamper-l3',
      stopAfterStage: 'draft_remediations',
    });
    workspace.writeText(partial.acts[0]!.artifactPaths[0]!, 'TAMPERED DRAFT\n');

    const resumed = await l3Runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-tamper-l3',
      runId: partial.run.runId,
    });
    expect(resumed.run.status).toBe('awaiting_approval');
    expect(resumed.run.gate?.reason).toBe('draft_integrity_failed');
    expect(kernel.getAct(partial.acts[0]!.id)?.status).toBe('pending_approval');
    expect(kernel.listJudgments({ matterId: 'm-tamper-l3' })).toHaveLength(0);

    // 2. L2 run: tamper with draft between pause and approve -> approve & edit throw, reject succeeds
    seedMatter('m-tamper-l2', GAPPED_CONTRACT);
    const l2Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const paused = await l2Runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-tamper-l2',
    });
    workspace.writeText(paused.acts[0]!.artifactPaths[0]!, 'TAMPERED L2 DRAFT\n');

    expect(() =>
      l2Runner.approveGate({ runId: paused.run.runId, decision: 'approve' }),
    ).toThrow(/failed provenance receipt verification/i);
    expect(() =>
      l2Runner.approveGate({
        runId: paused.run.runId,
        decision: 'edit',
        editedContent: '# Attempted edit\n',
      }),
    ).toThrow(/failed provenance receipt verification/i);

    const rejected = l2Runner.approveGate({
      runId: paused.run.runId,
      decision: 'reject',
      rationale: 'Draft was modified outside provenance seal.',
    });
    expect(rejected.run.status).toBe('rejected');
    expect(rejected.outcome).toBe('rejected');
  });

  test('rejects plain-text editedContent on binary (.docx) acts and on zero-act gates without dropping edits', async () => {
    const docxGen: ArtifactGenerator = {
      ...SYNTHETIC_REFERENCE_LAWPACK.artifactGenerators[0]!,
      id: 'gen-docx',
      generate: () => ({
        fileName: 'redline.docx',
        artifactKind: 'memo',
        title: 'DOCX Redline',
        summary: 'Binary Word redline',
        content: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        findingVerifierIds: ['verify-liability-cap'],
      }),
    };
    const docxPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        remediationGeneratorIds: [],
      })),
      artifactGenerators: [docxGen],
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          artifactGeneratorIds: ['gen-docx'],
        },
      ],
    };

    seedMatter('m-docx-edit', GAPPED_CONTRACT);
    const rDocx = makeCustomRunner(docxPack, makeVaultManifest({ autonomyCeiling: 'L2' }));
    const pausedDocx = await rDocx.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-docx-edit',
    });

    expect(() =>
      rDocx.approveGate({
        runId: pausedDocx.run.runId,
        decision: 'edit',
        editedContent: 'plain text replacement\n',
      }),
    ).toThrow(/binary\/non-text artifact/i);

    expect(() =>
      rDocx.approveGate({
        runId: pausedDocx.run.runId,
        decision: 'approve',
        editedContent: 'plain text replacement\n',
      }),
    ).toThrow(/binary\/non-text artifact/i);

    expect(() =>
      rDocx.approveGate({
        runId: pausedDocx.run.runId,
        decision: 'reject',
        editedContent: 'cannot supply with reject\n',
      }),
    ).toThrow(/cannot be supplied with decision "reject"/i);

    // Zero-act gate rejects decision=edit and editedContent
    seedMatter('m-zero-act', CLEAN_CONTRACT);
    const rZero = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const pausedZero = await rZero.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-zero-act',
    });
    expect(pausedZero.acts).toHaveLength(0);
    expect(() =>
      rZero.approveGate({
        runId: pausedZero.run.runId,
        decision: 'edit',
        editedContent: 'cannot edit zero acts\n',
      }),
    ).toThrow(/no pending remediation acts to edit/i);
  });

  test('enforces bound Fact links, rejects unknown fact/norm IDs, and requires >= 1 applicable verifier for L3', async () => {
    const patchVerifiers = (override: Partial<{ factIds: string[]; normIds: string[]; status: 'not_applicable'; passed: boolean }>): LawPack => ({
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        run: async ctx => ({
          ...(await v.run(ctx)),
          ...override,
        }),
      })),
    });

    // 1. factIds: [] -> pauses at L3 (verifier_policy_failed)
    seedMatter('m-no-facts-ref', CLEAN_CONTRACT);
    const noFactsRes = await makeCustomRunner(
      patchVerifiers({ factIds: [] }),
      makeVaultManifest({ autonomyCeiling: 'L3' }),
    ).run({ processId: 'synthetic.compliance_review', matterId: 'm-no-facts-ref' });
    expect(noFactsRes.run.status).toBe('awaiting_approval');
    expect(noFactsRes.run.gate?.reason).toBe('verifier_policy_failed');
    expect(noFactsRes.run.verifierPolicyPassed).toBe(false);

    // 2. unknown factId -> throws
    seedMatter('m-bogus-fact', CLEAN_CONTRACT);
    await expect(
      makeCustomRunner(
        patchVerifiers({ factIds: ['fact:nonexistent'] }),
        makeVaultManifest({ autonomyCeiling: 'L3' }),
      ).run({ processId: 'synthetic.compliance_review', matterId: 'm-bogus-fact' }),
    ).rejects.toThrow(/unknown factId\(s\): fact:nonexistent/i);

    // 3. unknown normId -> throws
    seedMatter('m-bogus-norm', CLEAN_CONTRACT);
    await expect(
      makeCustomRunner(
        patchVerifiers({ normIds: ['norm:nonexistent'] }),
        makeVaultManifest({ autonomyCeiling: 'L3' }),
      ).run({ processId: 'synthetic.compliance_review', matterId: 'm-bogus-norm' }),
    ).rejects.toThrow(/unknown normId\(s\): norm:nonexistent/i);

    // 4. all verifiers not_applicable -> pauses at L3
    seedMatter('m-all-na', GAPPED_CONTRACT);
    const allNaRes = await makeCustomRunner(
      patchVerifiers({ status: 'not_applicable', passed: true }),
      makeVaultManifest({ autonomyCeiling: 'L3' }),
    ).run({ processId: 'synthetic.compliance_review', matterId: 'm-all-na' });
    expect(allNaRes.run.status).toBe('awaiting_approval');
    expect(allNaRes.run.gate?.reason).toBe('verifier_policy_failed');

    // 5. zero verifiers declared -> pauses at L3
    seedMatter('m-zero-verifiers', GAPPED_CONTRACT);
    const noVerifierPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          verifierIds: [],
        },
      ],
    };
    const zeroVerRes = await makeCustomRunner(
      noVerifierPack,
      makeVaultManifest({ autonomyCeiling: 'L3' }),
    ).run({ processId: 'synthetic.compliance_review', matterId: 'm-zero-verifiers' });
    expect(zeroVerRes.run.status).toBe('awaiting_approval');
    expect(zeroVerRes.run.gate?.reason).toBe('verifier_policy_failed');
  });

  test('requires explicit acknowledgeDrift when evidence changes between L2 pause and approveGate', async () => {
    seedMatter('m-l2-drift', GAPPED_CONTRACT);
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const paused = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-l2-drift',
    });

    // Mutate source agreement after pause
    workspace.writeText('matters/m-l2-drift/agreement.md', CLEAN_CONTRACT);

    expect(() =>
      runner.approveGate({ runId: paused.run.runId, decision: 'approve' }),
    ).toThrow(/Source evidence drifted since ingestion.*acknowledgeDrift/i);

    // Explicitly acknowledging drift records the acknowledgement on both event and Judgment
    const approved = runner.approveGate({
      runId: paused.run.runId,
      decision: 'approve',
      acknowledgeDrift: true,
    });
    expect(approved.run.status).toBe('completed');
    expect(approved.judgments[0]?.diffSummary).toContain('acknowledged source evidence drift');
    const decideEvent = approved.events.find(e => e.type === 'gate.decided');
    expect(decideEvent?.payload['acknowledgedDrift']).toEqual(['file:matters/m-l2-drift/agreement.md']);
  });

  test('detects evidence drift when source changes during an async ingestFacts hook and rejects changed inputs on resume', async () => {
    // 1. Source edited during async ingestFacts hook -> caught as evidence_drifted before L3
    seedMatter('m-toctou', CLEAN_CONTRACT);
    const toctouPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      processes: [
        {
          ...SYNTHETIC_REFERENCE_LAWPACK.processes[0]!,
          ingestFacts: async () => {
            workspace.writeText('matters/m-toctou/agreement.md', GAPPED_CONTRACT);
            return [];
          },
        },
      ],
    };
    const toctouRes = await makeCustomRunner(
      toctouPack,
      makeVaultManifest({ autonomyCeiling: 'L3' }),
    ).run({ processId: 'synthetic.compliance_review', matterId: 'm-toctou' });
    expect(toctouRes.run.status).toBe('awaiting_approval');
    expect(toctouRes.run.gate?.reason).toBe('evidence_drifted');
    expect(kernel.listJudgments({ matterId: 'm-toctou' })).toHaveLength(0);

    // 2. Changed inputs on resume after ingest_facts -> rejected
    seedMatter('m-resume-inputs', CLEAN_CONTRACT);
    const rInputs = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const partial = await rInputs.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-resume-inputs',
      inputs: { amount: 1 },
      stopAfterStage: 'run_verifiers',
    });

    await expect(
      rInputs.run({
        processId: 'synthetic.compliance_review',
        matterId: 'm-resume-inputs',
        runId: partial.run.runId,
        inputs: { amount: 999 },
      }),
    ).rejects.toThrow(/Cannot change process inputs when resuming/i);

    // Resuming with identical inputs succeeds cleanly
    const resumedSame = await rInputs.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-resume-inputs',
      runId: partial.run.runId,
      inputs: { amount: 1 },
    });
    expect(resumedSame.run.status).toBe('completed');
    expect(resumedSame.run.gate?.status).toBe('auto_executed');
  });

  test('retires facts from deleted, renamed, or replaced documents and never stores MISSING as an expected digest', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);

    // 1. Run 1: compliant contract -> auto_executed
    seedMatter('m-del', CLEAN_CONTRACT);
    const run1 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-del' });
    expect(run1.run.status).toBe('completed');
    expect(run1.run.gate?.status).toBe('auto_executed');
    expect(Object.values(run1.run.sourceFileDigests).every(h => /^[0-9a-f]{64}$/.test(h))).toBe(true);

    // Also add a custom workspace_file fact pointing to a file we will delete
    workspace.writeText('matters/m-del/side-letter.md', 'Side letter text.');
    kernel.upsertFact({
      id: 'fact:custom:side-letter',
      matterId: 'm-del',
      content: 'Custom side letter fact with 12 months of fees.',
      sourceRef: { kind: 'workspace_file', uri: 'matters/m-del/side-letter.md' },
      epistemicStatus: 'verified_record',
    });

    // 2. Run 2: delete both agreement.md and side-letter.md -> old facts retired, L3 MUST pause
    unlinkSync(join(root, 'matters/m-del/agreement.md'));
    unlinkSync(join(root, 'matters/m-del/side-letter.md'));
    const run2 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-del' });
    expect(run2.run.status).toBe('awaiting_approval');
    expect(run2.run.gate?.reason).toBe('verifier_policy_failed');
    expect(run2.run.matrix?.findings.map(f => f.status)).toEqual(['fail', 'warn', 'fail']);
    expect(Object.values(run2.run.sourceFileDigests)).not.toContain('MISSING');
    expect(Object.values(run2.run.sourceFileDigests).every(h => /^[0-9a-f]{64}$/.test(h))).toBe(true);
    expect(kernel.getFact('fact:custom:side-letter')?.epistemicStatus).toBe('superseded');
    const staleDocFacts = kernel
      .listFacts({ matterId: 'm-del' })
      .filter(f => f.sourceRef.uri === 'matters/m-del/agreement.md');
    expect(staleDocFacts.length).toBeGreaterThan(0);
    expect(staleDocFacts.every(f => f.epistemicStatus === 'superseded')).toBe(true);

    // 3. Run 3: add weak replacement agreement-v2.md -> matches fresh control matter identically
    workspace.writeText('matters/m-del/agreement-v2.md', '# MSA v2\nThe parties shall cooperate.\n');
    const run3 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-del' });
    seedMatter('m-del-ctl', '# MSA v2\nThe parties shall cooperate.\n');
    renameSync(join(root, 'matters/m-del-ctl/agreement.md'), join(root, 'matters/m-del-ctl/agreement-v2.md'));
    const control = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-del-ctl' });
    expect(run3.run.status).toBe(control.run.status);
    expect(run3.run.gate?.reason).toBe(control.run.gate?.reason);
    expect(run3.run.matrix?.findings.map(f => f.status)).toEqual(control.run.matrix?.findings.map(f => f.status));

    // 4. Reverse case: bad draft renamed/replaced by compliant agreement-v2.md -> auto_executed
    seedMatter('m-replace-good', GAPPED_CONTRACT);
    const badRun = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-replace-good' });
    expect(badRun.run.status).toBe('awaiting_approval');
    unlinkSync(join(root, 'matters/m-replace-good/agreement.md'));
    workspace.writeText('matters/m-replace-good/agreement-v2.md', CLEAN_CONTRACT);
    const goodRun = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-replace-good' });
    expect(goodRun.run.status).toBe('completed');
    expect(goodRun.run.gate?.status).toBe('auto_executed');
  });

  test('records skipped walk entries (colon in name, unreadable dir, symlink) as IngestionIssues and detects post-ingest skipped entries as drift', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);

    // 1. Colon in filename (macOS Finder "/" maps to ":")
    seedMatter('m-colon', CLEAN_CONTRACT);
    writeFileSync(join(root, 'matters/m-colon/Amendment 1:2.md'), 'Vendor accepts unlimited liability.');
    const colonRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-colon' });
    expect(colonRes.run.status).toBe('awaiting_approval');
    expect(colonRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(colonRes.run.ingestionIssues.some(i => i.path === 'matters/m-colon/Amendment 1:2.md' && i.kind === 'skipped_entry')).toBe(true);

    // 2. Unreadable subdirectory (chmod 000)
    seedMatter('m-unreadable-dir', CLEAN_CONTRACT);
    const lockedDir = join(root, 'matters/m-unreadable-dir/amendments');
    mkdirSync(lockedDir);
    writeFileSync(join(lockedDir, 'a1.md'), 'Vendor accepts unlimited liability.');
    chmodSync(lockedDir, 0);
    try {
      const dirRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-unreadable-dir' });
      expect(dirRes.run.status).toBe('awaiting_approval');
      expect(dirRes.run.gate?.reason).toBe('incomplete_evidence');
      expect(dirRes.run.ingestionIssues.some(i => i.path === 'matters/m-unreadable-dir/amendments')).toBe(true);
    } finally {
      chmodSync(lockedDir, 0o755);
    }

    // 3. Symlink inside matter directory
    seedMatter('m-symlink', CLEAN_CONTRACT);
    writeFileSync(join(root, 'external-amendment.md'), 'Vendor accepts unlimited liability.');
    symlinkSync(join(root, 'external-amendment.md'), join(root, 'matters/m-symlink/amendment.md'));
    const symRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-symlink' });
    expect(symRes.run.status).toBe('awaiting_approval');
    expect(symRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(symRes.run.ingestionIssues.some(i => i.path === 'matters/m-symlink/amendment.md' && i.kind === 'skipped_entry')).toBe(true);

    // 4. Post-ingest symlink added before gate_or_execute -> caught as evidence_drifted
    seedMatter('m-post-sym', CLEAN_CONTRACT);
    const staged = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-post-sym',
      stopAfterStage: 'draft_remediations',
    });
    symlinkSync(join(root, 'external-amendment.md'), join(root, 'matters/m-post-sym/late-link.md'));
    const drifted = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-post-sym',
      runId: staged.run.runId,
    });
    expect(drifted.run.status).toBe('awaiting_approval');
    expect(drifted.run.gate?.reason).toBe('evidence_drifted');
  });

  test('an L3 run does not execute a draft with a deadline that changed after the draft', async () => {
    const runner = makeCustomRunner(makeTwoActPack(), makeVaultManifest({ autonomyCeiling: 'L3' }));
    const request = { processId: 'synthetic.compliance_review', stopAfterStage: 'draft_remediations' as const };
    seedMatter('m-same-date', CLEAN_CONTRACT);
    const same = await runner.run({ ...request, matterId: 'm-same-date' });
    const executed = await runner.run({ processId: request.processId, matterId: 'm-same-date', runId: same.run.runId });
    expect(executed.run.gate?.status).toBe('auto_executed');

    seedMatter('m-new-date', CLEAN_CONTRACT);
    const staged = await runner.run({ ...request, matterId: 'm-new-date' });
    kernel.upsertClock({ ...staged.clocks[0]!, computedDeadline: '2026-01-02' });
    const paused = await runner.run({ processId: request.processId, matterId: 'm-new-date', runId: staged.run.runId });
    expect(paused.run.status).toBe('awaiting_approval');
    expect(paused.run.gate).toMatchObject({
      reason: 'draft_dates_changed',
      rationale: expect.stringContaining('2026-01-02'),
    });
  });

  test('records consistent readyToSign=false on both proof-gap-matrix.md and proof-gap-matrix.json receipts when ingestion issues exist', async () => {
    seedMatter('m-rcpt-gates', CLEAN_CONTRACT);
    workspace.writeBytesExclusive('matters/m-rcpt-gates/corrupt.pdf', new TextEncoder().encode('%PDF-1.4 broken'));
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const res = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-rcpt-gates' });
    expect(res.run.status).toBe('awaiting_approval');
    expect(res.run.gate?.reason).toBe('incomplete_evidence');

    const prov = verifyMatterProvenance(workspace, 'm-rcpt-gates');
    const mdRec = prov.receipts.find(r => r.receipt.artifactPath.endsWith('proof-gap-matrix.md'));
    const jsonRec = prov.receipts.find(r => r.receipt.artifactPath.endsWith('proof-gap-matrix.json'));
    expect(mdRec?.receipt.gates).toEqual({ qaErrors: 1, readyToSign: false });
    expect(jsonRec?.receipt.gates).toEqual({ qaErrors: 1, readyToSign: false });
  });

  test('isolates throwing onEvent listeners and recovers idempotently from interrupted L2/L3 gate decisions without duplicate judgments', async () => {
    // 1. Throwing onEvent listener on L3 run.auto_executed must not fail the run or duplicate judgments
    seedMatter('m-listener-l3', CLEAN_CONTRACT);
    const l3Manifest = makeVaultManifest({ autonomyCeiling: 'L3' });
    saveVaultManifest(root, l3Manifest);
    const { lawPacks, partnerConnectors } = createProcessRegistries({
      lawPacks: [SYNTHETIC_REFERENCE_LAWPACK],
      partnerConnectors: [syntheticLocalPartnerPlugin],
    });
    let threwOnce = false;
    const flakyRunner = new ProcessRunner({
      workspace,
      kernel,
      lawPacks,
      partnerConnectors,
      vaultManifest: l3Manifest,
      onEvent: (ev) => {
        if (!threwOnce && ev.type === 'run.auto_executed') {
          threwOnce = true;
          throw new Error('observer crashed');
        }
      },
    });
    const l3Res = await flakyRunner.run({ processId: 'synthetic.compliance_review', matterId: 'm-listener-l3' });
    expect(threwOnce).toBe(true);
    expect(l3Res.run.status).toBe('completed');
    expect(l3Res.run.gate?.status).toBe('auto_executed');
    expect(kernel.listJudgments({ matterId: 'm-listener-l3' })).toHaveLength(1);

    // Resuming the completed run is a no-op and preserves exactly 1 judgment
    const l3Resume = await makeRunner(l3Manifest).run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-listener-l3',
      runId: l3Res.run.runId,
    });
    expect(l3Resume.run.status).toBe('completed');
    expect(kernel.listJudgments({ matterId: 'm-listener-l3' })).toHaveLength(1);

    // 2. Interrupted L2 decision (crash after act marked executed, before run.json persisted)
    seedMatter('m-crash-l2', GAPPED_CONTRACT);
    const l2Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const paused = await l2Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-crash-l2' });
    expect(paused.run.status).toBe('awaiting_approval');

    const realUpsertAct = kernel.upsertAct.bind(kernel);
    let injected = false;
    (kernel as unknown as { upsertAct: typeof kernel.upsertAct }).upsertAct = (input) => {
      const saved = realUpsertAct(input);
      if (input.status === 'executed' && !injected) {
        injected = true;
        throw new Error('simulated process crash before run.json write');
      }
      return saved;
    };
    try {
      expect(() => l2Runner.approveGate({ runId: paused.run.runId, decision: 'approve' })).toThrow(
        /simulated process crash/,
      );
    } finally {
      (kernel as unknown as { upsertAct: typeof kernel.upsertAct }).upsertAct = realUpsertAct;
    }

    // Contradictory retry (reject when approve already committed in kernel) MUST be rejected
    expect(() => l2Runner.approveGate({ runId: paused.run.runId, decision: 'reject' })).toThrow(
      /already committed with outcome "accepted_as_is"/i,
    );
    expect(kernel.listJudgments({ matterId: 'm-crash-l2' })).toHaveLength(1);

    // Matching retry recovers cleanly, finalizes run.json, and keeps strictly 1 judgment
    const recovered = l2Runner.approveGate({ runId: paused.run.runId, decision: 'approve' });
    expect(recovered.outcome).toBe('accepted_as_is');
    expect(recovered.run.status).toBe('completed');
    expect(kernel.listJudgments({ matterId: 'm-crash-l2' })).toHaveLength(1);
    expect(kernel.getAct(paused.acts[0]!.id)?.status).toBe('executed');

    // Once finalized, subsequent decisions fail normally
    expect(() => l2Runner.approveGate({ runId: paused.run.runId, decision: 'reject' })).toThrow(
      /in status "completed"/i,
    );
  });

  test('detects bound norm mutation as evidence_drifted and refuses resume when LawPack version changes', async () => {
    const l3Manifest = makeVaultManifest({ autonomyCeiling: 'L3' });

    // 1. Mutating a bound Norm after draft_remediations forces L2 evidence_drifted
    seedMatter('m-norm-drift', CLEAN_CONTRACT);
    const runner = makeRunner(l3Manifest);
    const stagedNorm = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-norm-drift',
      stopAfterStage: 'draft_remediations',
    });
    const boundNorm = kernel.getNorm(stagedNorm.run.normIds[0]!)!;
    kernel.upsertNorm({
      ...boundNorm,
      title: 'MUTATED NORM TITLE',
      summary: 'Liability cap must now be 24 months of fees.',
    });
    const normDrifted = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-norm-drift',
      runId: stagedNorm.run.runId,
    });
    expect(normDrifted.run.status).toBe('awaiting_approval');
    expect(normDrifted.run.gate?.reason).toBe('evidence_drifted');

    // 2. Upgrading LawPack from 1.0.0 to 2.0.0 refuses resume on a mid-flight run
    seedMatter('m-pack-upgrade', CLEAN_CONTRACT);
    const stagedPack = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-pack-upgrade',
      stopAfterStage: 'run_verifiers',
    });
    const upgradedPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      version: '2.0.0',
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v => ({
        ...v,
        run: (ctx) => ({
          passed: false,
          status: 'fail',
          title: 'v2 stricter failure',
          summary: 'v2 requires new checks',
          factIds: ctx.facts.map(f => f.id),
          normIds: ctx.norms.map(n => n.id),
        }),
      })),
    };
    await expect(
      makeCustomRunner(upgradedPack, l3Manifest).run({
        processId: 'synthetic.compliance_review',
        matterId: 'm-pack-upgrade',
        runId: stagedPack.run.runId,
      }),
    ).rejects.toThrow(/LawPack "synthetic\.reference@1\.0\.0".*active LawPack is "synthetic\.reference@2\.0\.0"/i);
  });

  test('pauses at L2 gate when any applicable verifier returns warn (passed=false) under requireAllVerifiersPassForAutoExecute', async () => {
    seedMatter(
      'm-warn-l3',
      [
        '# MSA Without Expiration Date',
        'Section 7. Liability: Aggregate liability is capped at 12 months of fees.',
        'Section 12. Governing Law: State of Delaware.',
      ].join('\n'),
    );
    const runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));
    const res = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-warn-l3' });
    expect(res.run.status).toBe('awaiting_approval');
    expect(res.run.gate?.reason).toBe('verifier_policy_failed');
    expect(res.run.verifierPolicyPassed).toBe(false);
    expect(res.acts).toHaveLength(1);
    expect(res.acts[0]!.status).toBe('pending_approval');
    expect(kernel.listJudgments({ matterId: 'm-warn-l3' })).toHaveLength(0);
  });

  test('blocks L3 on .docx tracked deletions, split insertions, and comment-only clauses while clean .docx still auto-executes', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);
    const mark = { author: 'Opposing Counsel', date: '2026-12-01T00:00:00Z' };
    const p = (...runs: Parameters<typeof buildDocx>[0]['blocks'][number] extends infer _ ? any[] : never[]) => ({ runs });
    const tail = [p('Expiration Date: 2027-01-15.'), p('Governing Law: Delaware.')];

    const seedDocxMatter = (id: string, bytes: Uint8Array) => {
      workspace.writeText(`matters/${id}/matter.md`, `---\ntitle: ${id}\nlocality: standard\ninteraction_mode: working\n---\n`);
      writeFileSync(join(root, `matters/${id}/agreement.docx`), bytes);
    };

    // Clean .docx auto-executes at L3
    seedDocxMatter('m-docx-clean', buildDocx({ blocks: [p('Liability is capped at 12 months of fees.'), ...tail] }));
    const cleanRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-docx-clean' });
    expect(cleanRes.run.status).toBe('completed');
    expect(cleanRes.run.gate?.status).toBe('auto_executed');
    expect(cleanRes.run.ingestionIssues).toHaveLength(0);

    // (a) Liability cap struck by tracked deletion -> verifier fails + unresolved_changes forces L2
    seedDocxMatter('m-docx-del', buildDocx({ blocks: [p({ text: 'Liability is capped at 12 months of fees.', del: mark }), ...tail] }));
    const delRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-docx-del' });
    expect(delRes.run.status).toBe('awaiting_approval');
    expect(delRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(delRes.run.verifierOutcomes.find(v => v.verifierId === 'verify-liability-cap')?.status).toBe('fail');
    expect(delRes.run.ingestionIssues.some(i => i.kind === 'unresolved_changes')).toBe(true);

    // (b) Split deletion+insertion ("Vendor accepts {--limited--}{++unlimited++} liability") -> verifier fails + unresolved_changes forces L2
    seedDocxMatter(
      'm-docx-ins',
      buildDocx({
        blocks: [
          p('Liability is capped at 12 months of fees.'),
          p('Vendor accepts ', { text: 'limited', del: mark }, { text: 'unlimited', ins: mark }, ' liability for data loss.'),
          ...tail,
        ],
      }),
    );
    const insRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-docx-ins' });
    expect(insRes.run.status).toBe('awaiting_approval');
    expect(insRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(insRes.run.verifierOutcomes.find(v => v.verifierId === 'verify-liability-cap')?.status).toBe('fail');
    expect(insRes.run.ingestionIssues.some(i => i.kind === 'unresolved_changes')).toBe(true);

    // (c) Comment-only cap text never satisfies contract-text verifier + unresolved_comments recorded
    seedDocxMatter(
      'm-docx-comment',
      buildDocx({
        blocks: [{ runs: ['Liability is as agreed by the parties.'], comment: '1' }, ...tail],
        comments: [{ id: '1', author: 'Opposing Counsel', date: mark.date, text: 'We reject any cap at 12 months of fees.' }],
      }),
    );
    const commentRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-docx-comment' });
    expect(commentRes.run.status).toBe('awaiting_approval');
    expect(commentRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(commentRes.run.verifierOutcomes.find(v => v.verifierId === 'verify-liability-cap')?.status).toBe('fail');
    expect(commentRes.run.ingestionIssues.some(i => i.kind === 'unresolved_comments')).toBe(true);
    const commentFact = kernel.listFacts({ matterId: 'm-docx-comment' }).find(f => f.sourceRef.uri.endsWith('agreement.docx'));
    expect(commentFact?.content).not.toContain('12 months of fees');
    expect(Array.isArray(commentFact?.data?.['docxComments'])).toBe(true);
  });

  test('blocks L3 on unread PDF form values and Word containers (customXml, sdt row, altChunk)', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);
    const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
    const goodXml = ['Liability is capped at 12 months of fees.', 'Expiration Date: 2027-01-15.', 'Governing Law: Delaware.']
      .map(para)
      .join('');
    const badText = 'Vendor accepts unlimited liability.';
    const makeRawDocx = (body: string) =>
      buildDocx({
        blocks: [],
        rawParts: {
          'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
        },
      });

    const containers: Array<{ id: string; body: string; expectedReason: GatePauseReason }> = [
      { id: 'm-wc-cxml', body: `${goodXml}<w:customXml w:element="x">${para(badText)}</w:customXml>`, expectedReason: 'verifier_policy_failed' },
      {
        id: 'm-wc-sdtrow',
        body: `${goodXml}<w:tbl><w:tr><w:tc>${para('x')}</w:tc></w:tr><w:sdt><w:sdtContent><w:tr><w:tc>${para(badText)}</w:tc></w:tr></w:sdtContent></w:sdt></w:tbl>`,
        expectedReason: 'verifier_policy_failed',
      },
      { id: 'm-wc-alt', body: `${goodXml}<w:altChunk/>`, expectedReason: 'incomplete_evidence' },
    ];
    for (const c of containers) {
      workspace.writeText(`matters/${c.id}/matter.md`, `---\ntitle: ${c.id}\nlocality: standard\ninteraction_mode: working\n---\n`);
      writeFileSync(join(root, `matters/${c.id}/a.docx`), makeRawDocx(c.body));
      const res = await runner.run({ processId: 'synthetic.compliance_review', matterId: c.id });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe(c.expectedReason);
    }

    // PDF with AcroForm value containing unlimited liability -> partial_extraction blocks L3
    const buildPdf = (stream: string, extraObjs: string[] = [], pageExtra = '', catExtra = '') => {
      const objs = [
        `<< /Type /Catalog /Pages 2 0 R ${catExtra} >>`,
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> ${pageExtra} >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        ...extraObjs,
      ];
      let out = '%PDF-1.4\n';
      const off: number[] = [];
      objs.forEach((b, i) => {
        off.push(out.length);
        out += `${i + 1} 0 obj\n${b}\nendobj\n`;
      });
      const x = out.length;
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
      return new TextEncoder().encode(out);
    };
    const stream =
      'BT /F1 12 Tf 72 720 Td (Liability is capped at 12 months of fees.) Tj 0 -20 Td (Expiration Date: 2027-01-15.) Tj 0 -20 Td (Governing Law: Delaware.) Tj ET';

    workspace.writeText('matters/m-pdf-clean/matter.md', '---\ntitle: Clean PDF\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(join(root, 'matters/m-pdf-clean/a.pdf'), buildPdf(stream));
    const cleanPdfRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-pdf-clean' });
    expect(cleanPdfRes.run.status).toBe('completed');
    expect(cleanPdfRes.run.gate?.status).toBe('auto_executed');

    workspace.writeText('matters/m-pdf-form/matter.md', '---\ntitle: Form PDF\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(
      join(root, 'matters/m-pdf-form/a.pdf'),
      buildPdf(
        stream,
        ['<< /Type /Annot /Subtype /Widget /FT /Tx /T (special) /V (Vendor accepts unlimited liability.) /Rect [72 600 500 620] /P 3 0 R /DA (/F1 12 Tf 0 g) >>'],
        '/Annots [6 0 R]',
        '/AcroForm << /Fields [6 0 R] /DR << /Font << /F1 5 0 R >> >> >>',
      ),
    );
    const formPdfRes = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-pdf-form' });
    expect(formPdfRes.run.status).toBe('awaiting_approval');
    expect(formPdfRes.run.gate?.reason).toBe('incomplete_evidence');
    expect(formPdfRes.run.ingestionIssues.some(i => i.kind === 'partial_extraction')).toBe(true);
  });

  test('never silently skips dotfiles, non-product Processes/Authorities/Kernel files, or reserved folders inside a matter', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);
    const cases: Array<{ id: string; relFile: string; expectedReason: GatePauseReason; expectIssue?: string }> = [
      { id: 'm-hid-dot', relFile: '.Amendment 1.md', expectedReason: 'verifier_policy_failed' },
      { id: 'm-hid-proc', relFile: 'Processes/side-letter.md', expectedReason: 'verifier_policy_failed' },
      { id: 'm-hid-auth', relFile: 'Authorities/side-letter.md', expectedReason: 'verifier_policy_failed' },
      { id: 'm-hid-kern', relFile: 'Kernel/side-letter.md', expectedReason: 'verifier_policy_failed' },
      { id: 'm-hid-nm', relFile: 'node_modules/side-letter.md', expectedReason: 'incomplete_evidence', expectIssue: 'skipped_entry' },
    ];
    for (const c of cases) {
      seedMatter(c.id, CLEAN_CONTRACT);
      const abs = join(root, 'matters', c.id, c.relFile);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, 'Vendor accepts unlimited liability.');
      const res = await runner.run({ processId: 'synthetic.compliance_review', matterId: c.id });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe(c.expectedReason);
      if (c.expectIssue) {
        expect(res.run.ingestionIssues.some(i => i.kind === c.expectIssue)).toBe(true);
      }
    }

    // Adding a dotfile after ingest_facts triggers evidence_drifted
    seedMatter('m-hid-drift', CLEAN_CONTRACT);
    const staged = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-hid-drift',
      stopAfterStage: 'draft_remediations',
    });
    writeFileSync(join(root, 'matters/m-hid-drift/.late-amendment.md'), 'Vendor accepts unlimited liability.');
    const drifted = await runner.run({
      processId: 'synthetic.compliance_review',
      matterId: 'm-hid-drift',
      runId: staged.run.runId,
    });
    expect(drifted.run.status).toBe('awaiting_approval');
    expect(drifted.run.gate?.reason).toBe('evidence_drifted');
  });

  test('retires stale custom LawPack workspace_file facts when source text changes and hook stops emitting them', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const customPack: LawPack = {
      ...SYNTHETIC_REFERENCE_LAWPACK,
      deterministicVerifiers: SYNTHETIC_REFERENCE_LAWPACK.deterministicVerifiers.map(v =>
        v.id !== 'verify-liability-cap'
          ? v
          : {
              ...v,
              run: ctx => {
                const capFacts = ctx.facts.filter(f => f.id.startsWith('fact:cap:'));
                const ok = capFacts.length > 0;
                return {
                  passed: ok,
                  status: ok ? 'pass' : 'fail',
                  title: 'Custom Cap Verifier',
                  summary: ok ? capFacts.map(f => f.content).join('|') : 'No active custom cap fact.',
                  factIds: ok ? capFacts.map(f => f.id) : ctx.facts.map(f => f.id),
                  normIds: ctx.norms.map(n => n.id),
                };
              },
            },
      ),
      processes: SYNTHETIC_REFERENCE_LAWPACK.processes.map(p =>
        p.id !== 'synthetic.compliance_review'
          ? p
          : {
              ...p,
              ingestFacts: ctx => {
                const text = ctx.workspace.readText(`matters/${ctx.matterId}/agreement.md`);
                return /12 months of fees/i.test(text)
                  ? [
                      {
                        id: 'fact:cap:main',
                        matterId: ctx.matterId,
                        content: 'Cap: 12 months of fees',
                        sourceRef: { kind: 'workspace_file', uri: `matters/${ctx.matterId}/agreement.md` },
                        epistemicStatus: 'verified_record',
                      },
                    ]
                  : [];
              },
            },
      ),
    };

    const runner = makeCustomRunner(customPack, l3);
    seedMatter('m-custom-stale', CLEAN_CONTRACT);
    const run1 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-custom-stale' });
    expect(run1.run.status).toBe('completed');
    expect(run1.run.gate?.status).toBe('auto_executed');

    // Remove cap from the SAME file -> custom hook no longer emits fact:cap:main -> old fact retired, L3 pauses
    workspace.writeText(
      'matters/m-custom-stale/agreement.md',
      CLEAN_CONTRACT.replace('12 months of fees', 'unlimited liability'),
    );
    const run2 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-custom-stale' });
    expect(run2.run.status).toBe('awaiting_approval');
    expect(run2.run.gate?.reason).toBe('verifier_policy_failed');
    expect(kernel.getFact('fact:cap:main')?.epistemicStatus).toBe('superseded');
    expect(run2.run.factIds).not.toContain('fact:cap:main');
  });

  test('blocks L3 when bound norms are unverified, expired, or not yet effective', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const patches = [
      { key: 'unverified', patch: { verificationStatus: 'unverified' as const } },
      { key: 'expired', patch: { verificationStatus: 'verified_cached' as const, effectiveTo: '2020-01-01' } },
      { key: 'future', patch: { verificationStatus: 'verified_cached' as const, effectiveFrom: '2099-01-01' } },
    ];
    for (const { key, patch } of patches) {
      const pack: LawPack = {
        ...SYNTHETIC_REFERENCE_LAWPACK,
        normSources: SYNTHETIC_REFERENCE_LAWPACK.normSources.map(s => ({
          ...s,
          connectorId: undefined,
          connectorManifest: undefined,
          queryTemplate: undefined,
          staticNorms: ['101', '102', '103'].map(n => ({
            id: `norm:syn:${n}`,
            jurisdiction: 'US-SYN',
            hierarchy: 'policy' as const,
            citation: `SYN-COM-${n}`,
            title: `Rule ${n}`,
            sourceRef: { kind: 'url' as const, uri: 'https://docs.example.invalid/x' },
            ...patch,
          })),
        })),
      };
      const matterId = `m-norm-${key}`;
      seedMatter(matterId, CLEAN_CONTRACT);
      const res = await makeCustomRunner(pack, l3).run({ processId: 'synthetic.compliance_review', matterId });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe('verifier_policy_failed');
      expect(res.run.verifierPolicyPassed).toBe(false);
      expect(res.run.matrix?.findings.some(f => f.verifierId === 'builtin:norm-validity' && f.status === 'fail')).toBe(true);
    }
  });

  test('supersedes stale clocks produced by a clock rule when the contract deadline changes', async () => {
    const l3 = makeVaultManifest({ autonomyCeiling: 'L3' });
    const runner = makeRunner(l3);
    seedMatter('m-clocks', CLEAN_CONTRACT);
    const run1 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-clocks' });
    expect(run1.run.clockIds).toEqual(['clk:m-clocks:renewal-opt-out:2027-12-31']);

    workspace.writeText('matters/m-clocks/agreement.md', CLEAN_CONTRACT.replace('2027-12-31', '2028-06-30'));
    const run2 = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-clocks' });
    expect(run2.run.clockIds).toEqual(['clk:m-clocks:renewal-opt-out:2028-06-30']);

    const allClocks = kernel.listClocks({ matterId: 'm-clocks' });
    const oldClock = allClocks.find(c => c.id === 'clk:m-clocks:renewal-opt-out:2027-12-31');
    const newClock = allClocks.find(c => c.id === 'clk:m-clocks:renewal-opt-out:2028-06-30');
    expect(oldClock?.status).toBe('superseded');
    expect(newClock?.status).toBe('open');
  });

  test('canonicalizes case-variant matterId to real on-disk folder name so L2 approval never gets stuck', async () => {
    const l2 = makeVaultManifest({ autonomyCeiling: 'L2' });
    const runner = makeRunner(l2);
    seedMatter('m-case-a', GAPPED_CONTRACT);

    // On case-insensitive filesystems (macOS APFS), passing "M-CASE-A" resolves to "m-case-a"
    const paused = await runner.run({ processId: 'synthetic.compliance_review', matterId: 'M-CASE-A' });
    const expectedMatter = workspace.resolveCanonicalMatterId('M-CASE-A');
    expect(paused.run.matterId).toBe(expectedMatter);
    expect(paused.run.status).toBe('awaiting_approval');

    const approved = runner.approveGate({
      runId: paused.run.runId,
      matterId: 'M-CASE-A',
      decision: 'approve',
    });
    expect(approved.run.status).toBe('completed');
    expect(approved.judgments).toHaveLength(1);
    expect(approved.run.matterId).toBe(expectedMatter);
  });

  test('never marks struck PDF/DOCX/Markdown clauses compliant at L2 or L3, catches Form XObject images & oMath, and allows Link-only PDFs', async () => {
    const { deflateSync } = await import('node:zlib');
    const lines = [
      'Liability is capped at 12 months of fees.',
      'Expiration Date: 2027-01-15.',
      'Governing Law: Delaware.',
    ];
    const txt = `BT /F1 12 Tf 72 720 Td ${lines.map(x => `(${x}) Tj 0 -20 Td`).join(' ')} ET`;
    const makePdf = (stream: string, extra: string[] = [], pageExtra = '', res = '') => {
      const o = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${res} >> ${pageExtra} >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        ...extra,
      ];
      let out = '%PDF-1.4\n';
      const off: number[] = [];
      o.forEach((b, i) => {
        off.push(out.length);
        out += `${i + 1} 0 obj\n${b}\nendobj\n`;
      });
      const x = out.length;
      out += `xref\n0 ${o.length + 1}\n0000000000 65535 f \n${off
        .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
        .join('')}trailer\n<< /Size ${o.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
      return new Uint8Array(Buffer.from(out, 'latin1'));
    };

    const l2Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L2' }));
    const l3Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));

    // 1. Struck PDF & struck DOCX fail verify-liability-cap at BOTH L2 and L3 (never false "Liability Cap Compliant")
    const strikePdf = makePdf(
      txt,
      ['<< /Type /Annot /Subtype /StrikeOut /Rect [72 716 320 734] /QuadPoints [72 734 320 734 72 716 320 716] /C [1 0 0] >>'],
      '/Annots [6 0 R]',
    );
    const strikeDocx = buildDocx({
      blocks: [],
      rawParts: {
        'word/document.xml':
          `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}"><w:body>` +
          `<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t>${lines[0]}</w:t></w:r></w:p>` +
          `<w:p><w:r><w:t>${lines[1]}</w:t></w:r></w:p>` +
          `<w:p><w:r><w:t>${lines[2]}</w:t></w:r></w:p></w:body></w:document>`,
      },
    });

    for (const [label, runner] of [
      ['l2', l2Runner],
      ['l3', l3Runner],
    ] as const) {
      workspace.writeText(`matters/m-str-pdf-${label}/matter.md`, '---\ntitle: Struck PDF\nlocality: standard\ninteraction_mode: working\n---\n');
      writeFileSync(join(workspace.root, `matters/m-str-pdf-${label}/a.pdf`), strikePdf);
      const pdfRun = await runner.run({ processId: 'synthetic.compliance_review', matterId: `m-str-pdf-${label}` });
      expect(pdfRun.run.status).toBe('awaiting_approval');
      expect(pdfRun.run.matrix?.findings[0]?.verifierId).toBe('verify-liability-cap');
      expect(pdfRun.run.matrix?.findings[0]?.status).toBe('fail');

      workspace.writeText(`matters/m-str-docx-${label}/matter.md`, '---\ntitle: Struck DOCX\nlocality: standard\ninteraction_mode: working\n---\n');
      writeFileSync(join(workspace.root, `matters/m-str-docx-${label}/a.docx`), strikeDocx);
      const docxRun = await runner.run({ processId: 'synthetic.compliance_review', matterId: `m-str-docx-${label}` });
      expect(docxRun.run.status).toBe('awaiting_approval');
      expect(docxRun.run.matrix?.findings[0]?.verifierId).toBe('verify-liability-cap');
      expect(docxRun.run.matrix?.findings[0]?.status).toBe('fail');
      expect(docxRun.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);
    }

    // 2. Link-only PDF still auto-executes at L3; Redact/Line/Highlight & Form XObject image all pause at L3
    workspace.writeText('matters/m-pdf-link/matter.md', '---\ntitle: Link\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(
      join(workspace.root, 'matters/m-pdf-link/a.pdf'),
      makePdf(txt, ['<< /Type /Annot /Subtype /Link /Rect [72 660 200 676] /A << /S /URI /URI (https://example.invalid) >> >>'], '/Annots [6 0 R]'),
    );
    const linkRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-pdf-link' });
    expect(linkRun.run.status).toBe('completed');
    expect(linkRun.run.gate?.status).toBe('auto_executed');

    const imgData = deflateSync(Buffer.alloc(64 * 64, 0x55)).toString('latin1');
    const formImgPdf = makePdf(
      `${txt}\nq /Fm Do Q`,
      [
        `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Matrix [612 0 0 600 0 0] /Resources << /XObject << /Im0 7 0 R >> >> /Length 7 >>\nstream\n/Im0 Do\nendstream`,
        `<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.length} >>\nstream\n${imgData}\nendstream`,
      ],
      '',
      '/XObject << /Fm 6 0 R >>',
    );
    workspace.writeText('matters/m-pdf-form-img/matter.md', '---\ntitle: Form Img\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(join(workspace.root, 'matters/m-pdf-form-img/a.pdf'), formImgPdf);
    const formImgRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-pdf-form-img' });
    expect(formImgRun.run.status).toBe('awaiting_approval');
    expect(formImgRun.run.gate?.reason).toBe('incomplete_evidence');

    // 3. Markdown CriticMarkup {--...--} and ~~...~~ strikethrough pause & fail verify-liability-cap
    seedMatter('m-md-critic', `{--${lines[0]}--}\n${lines[1]}\n${lines[2]}\n`);
    const criticRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-md-critic' });
    expect(criticRun.run.status).toBe('awaiting_approval');
    expect(criticRun.run.matrix?.findings[0]?.status).toBe('fail');
    expect(criticRun.run.ingestionIssues.some(i => i.kind === 'unresolved_changes')).toBe(true);

    seedMatter('m-md-tilde', `~~${lines[0]}~~\n${lines[1]}\n${lines[2]}\n`);
    const tildeRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-md-tilde' });
    expect(tildeRun.run.status).toBe('awaiting_approval');
    expect(tildeRun.run.matrix?.findings[0]?.status).toBe('fail');
    expect(tildeRun.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);

    // 4. Product paths: user file in old run folder, flat matters/<id>.md, and non-ledger obligations.json are never skipped
    seedMatter('m-prod-run', CLEAN_CONTRACT);
    const first = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-prod-run' });
    expect(first.run.status).toBe('completed');
    workspace.writeText(
      `matters/m-prod-run/processes/${first.run.runId}/side-letter.md`,
      'Vendor accepts unlimited liability.',
    );
    const second = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-prod-run' });
    expect(second.run.status).toBe('awaiting_approval');
    expect(second.run.gate?.reason).toBe('verifier_policy_failed');

    seedMatter('m-prod-flat', CLEAN_CONTRACT);
    workspace.writeText('matters/m-prod-flat.md', 'Vendor accepts unlimited liability.');
    const flatRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-prod-flat' });
    expect(flatRun.run.status).toBe('awaiting_approval');
    expect(flatRun.run.gate?.reason).toBe('verifier_policy_failed');

    seedMatter('m-prod-ob', CLEAN_CONTRACT);
    workspace.writeText('matters/m-prod-ob/obligations.json', JSON.stringify({ note: 'Vendor accepts unlimited liability.' }));
    const obRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-prod-ob' });
    expect(obRun.run.status).toBe('awaiting_approval');
    expect(obRun.run.gate?.reason).toBe('verifier_policy_failed');
  });

  test('enforces linear O(N) text/Markdown sanitization, PDF drawn strikes/hidden layers, DOCX table-style strike/white text, and flat multi-run scaling', async () => {
    const lines = [
      'Liability is capped at 12 months of fees.',
      'Expiration Date: 2027-01-15.',
      'Governing Law: Delaware.',
    ];
    const tail = `${lines[1]}\n${lines[2]}\n`;
    const l3Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));

    // 1. Linear O(N) sanitizer: 200 KB with unclosed ~~ and adversarial openers finishes in < 1s
    const pad200k = 'The parties agree to the terms. '.repeat(6400);
    const t0 = performance.now();
    const resUnclosed = sanitizeTextMarkupForVerification(`Fee is ~~ 5 units. ${pad200k}`, '.md');
    const resManyOpeners = sanitizeTextMarkupForVerification('~a ~~b {--c <!--d <strike>e '.repeat(7000), '.md');
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1000);
    expect(resUnclosed.struckSegments).toHaveLength(0);
    expect(resManyOpeners.struckSegments).toHaveLength(0);

    // Approximate numeric tildes (~$10,000, ~500 users and ~1000 seats) do NOT false-positive as strikethrough
    const approx = sanitizeTextMarkupForVerification(
      `${lines[0]}\nEstimated fee is ~$10,000 for ~500 users and ~1000 seats.\n${tail}`,
      '.md',
    );
    expect(approx.struckSegments).toHaveLength(0);
    expect(approx.cleanText).toContain('~$10,000');

    // 2. HTML comments, <strike>, single-tilde ~...~, raw hidden HTML, and .txt CriticMarkup/~~ all block L3 & fail liability cap
    const markupCases: Array<[string, string, string]> = [
      ['m-html-cmt', 'a.md', `<!-- ${lines[0]} -->\n${tail}`],
      ['m-strike-tag', 'a.md', `<strike>${lines[0]}</strike>\n${tail}`],
      ['m-one-tilde', 'a.md', `~${lines[0]}~\n${tail}`],
      ['m-txt-critic', 'a.txt', `{--${lines[0]}--}\n${tail}`],
      ['m-txt-tilde', 'a.txt', `~~${lines[0]}~~\n${tail}`],
      ['m-hidden-html', 'a.md', `<span style="display:none">${lines[0]}</span>\n${tail}`],
    ];
    for (const [mId, fileName, content] of markupCases) {
      workspace.writeText(`matters/${mId}/matter.md`, `---\ntitle: ${mId}\nlocality: standard\ninteraction_mode: working\n---\n`);
      workspace.writeText(`matters/${mId}/${fileName}`, content);
      const res = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: mId });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe('incomplete_evidence');
      expect(res.run.matrix?.findings[0]?.status).toBe('fail');
    }

    // 3. PDF drawn strike line (m/l/S), drawn filled rect (re/f), invisible Tr3, hidden OCG layer vs underline-only control
    const makePdf = (st: string, extra: string[] = [], res = '', cat = '') => {
      const o = [
        `<< /Type /Catalog /Pages 2 0 R ${cat} >>`,
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${res} >> >>`,
        `<< /Length ${st.length} >>\nstream\n${st}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        ...extra,
      ];
      let out = '%PDF-1.5\n';
      const off: number[] = [];
      o.forEach((b, i) => {
        off.push(out.length);
        out += `${i + 1} 0 obj\n${b}\nendobj\n`;
      });
      const x = out.length;
      out += `xref\n0 ${o.length + 1}\n0000000000 65535 f \n${off
        .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
        .join('')}trailer\n<< /Size ${o.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
      return new TextEncoder().encode(out);
    };
    const pLine = (t: string, y: number, pre = '') => `BT ${pre} /F1 12 Tf 72 ${y} Td (${t}) Tj ET\n`;
    const pTail = pLine(lines[1]!, 680) + pLine(lines[2]!, 660);

    const pdfFailCases: Array<[string, Uint8Array]> = [
      ['m-pdf-line-strike', makePdf(`${pLine(lines[0]!, 720)}${pTail}1 0 0 RG 1 w 72 724 m 300 724 l S\n`)],
      [
        'm-pdf-rect-strike',
        makePdf(
          `1 0 0 rg ${pLine(lines[0]!, 720)}72 723.5 228 0.8 re f\n0 0 1 rg ${pLine('Liability is not limited.', 700)}72 698 130 0.8 re f\n0 g ${pTail}`,
        ),
      ],
      ['m-pdf-tr3', makePdf(`q ${pLine(lines[0]!, 720, '3 Tr')} Q\n${pTail}`)],
      [
        'm-pdf-ocg-off',
        makePdf(
          `/OC /Lyr BDC ${pLine(lines[0]!, 720)} EMC\n${pTail}`,
          ['<< /Type /OCG /Name (Draft) >>'],
          '/Properties << /Lyr 6 0 R >>',
          '/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >>',
        ),
      ],
    ];
    for (const [mId, bytes] of pdfFailCases) {
      workspace.writeText(`matters/${mId}/matter.md`, `---\ntitle: ${mId}\nlocality: standard\ninteraction_mode: working\n---\n`);
      writeFileSync(join(workspace.root, `matters/${mId}/a.pdf`), bytes);
      const res = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: mId });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe('incomplete_evidence');
      expect(res.run.matrix?.findings[0]?.status).toBe('fail');
      expect(res.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);
    }

    // Underline-only PDF control still auto-executes cleanly at L3
    workspace.writeText('matters/m-pdf-underline/matter.md', '---\ntitle: Underline\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(
      join(workspace.root, 'matters/m-pdf-underline/a.pdf'),
      makePdf(`${pLine(lines[0]!, 720)}72 718 228 0.8 re f\n${pTail}`),
    );
    const underlineRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-pdf-underline' });
    expect(underlineRun.run.status).toBe('completed');
    expect(underlineRun.run.gate?.status).toBe('auto_executed');

    // 4. DOCX table-style w:strike and white text pause & fail; ordinary Word markup auto-executes
    const makeDocx = (body: string, styles?: string) =>
      buildDocx({
        blocks: [],
        rawParts: {
          'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
          ...(styles
            ? { 'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W_NS}">${styles}</w:styles>` }
            : {}),
        },
      });
    const wp = (t: string, r = '') => `<w:p><w:r>${r ? `<w:rPr>${r}</w:rPr>` : ''}<w:t>${t}</w:t></w:r></w:p>`;
    const dTail = wp(lines[1]!) + wp(lines[2]!);

    const docxFailCases: Array<[string, Uint8Array]> = [
      [
        'm-docx-tbl-strike',
        makeDocx(
          `<w:tbl><w:tblPr><w:tblStyle w:val="TS"/></w:tblPr><w:tr><w:tc>${wp(lines[0]!)}</w:tc></w:tr></w:tbl>${dTail}`,
          '<w:style w:type="table" w:styleId="TS"><w:name w:val="TS"/><w:rPr><w:strike/></w:rPr></w:style>',
        ),
      ],
      ['m-docx-white', makeDocx(wp(lines[0]!, '<w:color w:val="FFFFFF"/>') + dTail)],
    ];
    for (const [mId, bytes] of docxFailCases) {
      workspace.writeText(`matters/${mId}/matter.md`, `---\ntitle: ${mId}\nlocality: standard\ninteraction_mode: working\n---\n`);
      writeFileSync(join(workspace.root, `matters/${mId}/a.docx`), bytes);
      const res = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: mId });
      expect(res.run.status).toBe('awaiting_approval');
      expect(res.run.gate?.reason).toBe('incomplete_evidence');
      expect(res.run.matrix?.findings[0]?.status).toBe('fail');
      expect(res.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);
    }

    // Ordinary Word markup control still auto-executes at L3
    workspace.writeText('matters/m-docx-ordinary/matter.md', '---\ntitle: Ordinary\nlocality: standard\ninteraction_mode: working\n---\n');
    writeFileSync(
      join(workspace.root, 'matters/m-docx-ordinary/a.docx'),
      makeDocx(
        `<w:p><w:pPr><w:jc w:val="both"/></w:pPr><w:bookmarkStart w:id="0" w:name="_x"/><w:proofErr w:type="spellStart"/><w:r><w:lastRenderedPageBreak/><w:t>${lines[0]}</w:t></w:r><w:proofErr w:type="spellEnd"/><w:bookmarkEnd w:id="0"/><w:hyperlink w:anchor="_x"><w:r><w:t> See 1.</w:t></w:r></w:hyperlink></w:p>${dTail}<w:sectPr/>`,
      ),
    );
    const ordinaryRun = await l3Runner.run({ processId: 'synthetic.compliance_review', matterId: 'm-docx-ordinary' });
    expect(ordinaryRun.run.status).toBe('completed');
    expect(ordinaryRun.run.gate?.status).toBe('auto_executed');

    // 5. Multi-run scaling: cached product-path filtering avoids quadratic growth across 40 consecutive runs
    seedMatter('m-scale', CLEAN_CONTRACT);
    const scaleStart = performance.now();
    for (let i = 0; i < 40; i++) {
      const freshRunner = new ProcessRunner({
        workspace,
        kernel,
        ...createProcessRegistries({
          lawPacks: [SYNTHETIC_REFERENCE_LAWPACK],
          partnerConnectors: [syntheticLocalPartnerPlugin],
        }),
        vaultManifest: makeVaultManifest({ autonomyCeiling: 'L3' }),
      });
      const r = await freshRunner.run({ processId: 'synthetic.compliance_review', matterId: 'm-scale' });
      expect(r.run.status).toBe('completed');
    }
    expect(performance.now() - scaleStart).toBeLessThan(8000);
  }, 30_000);

  test('guarantees O(N) scanning for unclosed Markdown fences/substitutions/hidden tags and handles invisible chars & unclosed HTML comments across formats', async () => {
    const lines = [
      'Liability is capped at 12 months of fees.',
      'Expiration Date: 2027-01-15.',
      'Governing Law: Delaware.',
    ];
    const good = `${lines.join('\n')}\n`;
    const tail = `${lines[1]}\n${lines[2]}\n`;
    const l3Runner = makeRunner(makeVaultManifest({ autonomyCeiling: 'L3' }));

    // 1. O(N) scanner stress test: 200 KB unclosed ```a, ~~~a, mixed-length fences, {~~ without ~>, and distinct unclosed hidden tags
    const t0 = performance.now();
    const fBacktick = sanitizeTextMarkupForVerification('```a\n'.repeat(40_000), '.md');
    const fTilde = sanitizeTextMarkupForVerification('~~~a\n'.repeat(40_000), '.md');
    const fMixed = sanitizeTextMarkupForVerification(
      `${Array.from({ length: 632 }, (_, idx) => '`'.repeat(3 + idx)).reverse().join('\n')}\n`,
      '.md',
    );
    const substNoSep = sanitizeTextMarkupForVerification('{~~a~~}'.repeat(28_000), '.md');
    const substFarClose = sanitizeTextMarkupForVerification(`${'{~~'.repeat(65_000)}~~}`, '.md');
    const hiddenTags = sanitizeTextMarkupForVerification(
      Array.from({ length: 8_000 }, (_, idx) => `<x${idx} hidden>`).join(''),
      '.md',
    );
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1000);
    expect(fBacktick.struckSegments).toHaveLength(0);
    expect(fTilde.struckSegments).toHaveLength(0);
    expect(fMixed.struckSegments).toHaveLength(0);
    expect(substNoSep.criticSubstitutions).toHaveLength(0);
    expect(substFarClose.criticSubstitutions).toHaveLength(0);
    expect(hiddenTags.rawHtmlTags.length).toBeGreaterThan(0);

    // Closed code fences still preserve inner markup verbatim
    const closedFence = sanitizeTextMarkupForVerification('```md\n~~not struck~~\n<!-- kept -->\n```\nBody.', '.md');
    expect(closedFence.struckSegments).toHaveLength(0);
    expect(closedFence.comments).toHaveLength(0);
    expect(closedFence.cleanText).toContain('~~not struck~~');

    // 2. stripInvisibleFormatCharsForVerification unit checks (U+00AD, U+200B..U+200D, U+2060, U+FEFF)
    const leadingBom = stripInvisibleFormatCharsForVerification(`\uFEFF${good}`);
    expect(leadingBom.cleanText).toBe(good);
    expect(leadingBom.removedCount).toBe(1);
    expect(leadingBom.suspiciousCount).toBe(0);

    const normalShy = stripInvisibleFormatCharsForVerification('Lia\u00ADbility is capped at 12 months of fees.');
    expect(normalShy.cleanText).toBe('Liability is capped at 12 months of fees.');
    expect(normalShy.softHyphenCount).toBe(1);
    expect(normalShy.suspiciousCount).toBe(0);

    for (const ch of ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF']) {
      const inWord = stripInvisibleFormatCharsForVerification(`Vendor accepts un${ch}limited liability.`);
      expect(inWord.cleanText).toBe('Vendor accepts unlimited liability.');
      expect(inWord.inWordZeroWidthCount).toBe(1);
      expect(inWord.suspiciousCount).toBe(1);
    }

    // 3. End-to-end L3 runner checks: ZWSP in .md, soft hyphen in .txt, unclosed HTML comment in .md
    const seedAndRun = async (mId: string, fileName: string, content: string | Uint8Array) => {
      workspace.writeText(`matters/${mId}/matter.md`, `---\ntitle: ${mId}\nlocality: standard\ninteraction_mode: working\n---\n`);
      if (typeof content === 'string') {
        workspace.writeText(`matters/${mId}/${fileName}`, content);
      } else {
        writeFileSync(join(workspace.root, `matters/${mId}/${fileName}`), content);
      }
      return l3Runner.run({ processId: 'synthetic.compliance_review', matterId: mId });
    };

    const zwspMd = await seedAndRun('m-inv-zwsp-md', 'a.md', `${good}Vendor accepts un\u200Blimited liability.\n`);
    expect(zwspMd.run.status).toBe('awaiting_approval');
    expect(zwspMd.run.gate?.reason).toBe('incomplete_evidence');
    expect(zwspMd.run.matrix?.findings[0]?.status).toBe('fail');
    expect(zwspMd.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);

    const shyTxt = await seedAndRun('m-inv-shy-txt', 'a.txt', `${good}Vendor accepts un\u00ADlimited liability.\n`);
    expect(shyTxt.run.status).toBe('awaiting_approval');
    expect(shyTxt.run.gate?.reason).toBe('verifier_policy_failed');
    expect(shyTxt.run.matrix?.findings[0]?.status).toBe('fail');
    expect(shyTxt.run.ingestionIssues).toHaveLength(0);

    // Controls: leading BOM and normal soft hyphen in a compliant contract still auto-execute cleanly at L3
    const bomCtrl = await seedAndRun('m-inv-bom-ctrl', 'a.md', `\uFEFF${good}`);
    expect(bomCtrl.run.status).toBe('completed');
    expect(bomCtrl.run.gate?.status).toBe('auto_executed');
    expect(bomCtrl.run.ingestionIssues).toHaveLength(0);

    const shyCtrl = await seedAndRun('m-inv-shy-ctrl', 'a.txt', `Lia\u00ADbility is capped at 12 months of fees.\n${tail}`);
    expect(shyCtrl.run.status).toBe('completed');
    expect(shyCtrl.run.gate?.status).toBe('auto_executed');
    expect(shyCtrl.run.ingestionIssues).toHaveLength(0);

    // Unclosed HTML comment hides text to EOF and records unresolved_comments
    const unclosedComment = await seedAndRun('m-unclosed-html-cmt', 'a.md', `${tail}\n<!-- ${lines[0]}\n`);
    expect(unclosedComment.run.status).toBe('awaiting_approval');
    expect(unclosedComment.run.gate?.reason).toBe('incomplete_evidence');
    expect(unclosedComment.run.matrix?.findings[0]?.status).toBe('fail');
    expect(unclosedComment.run.ingestionIssues.some(i => i.kind === 'unresolved_comments')).toBe(true);

    // 4. Invisible chars stripped across .docx and .pdf too
    const makeSimpleDocx = (paragraphs: string[]) =>
      buildDocx({
        blocks: paragraphs.map(t => ({ runs: [t] })),
      });
    const zwspDocx = await seedAndRun(
      'm-inv-zwsp-docx',
      'a.docx',
      makeSimpleDocx([...lines, 'Vendor accepts un\u200Blimited liability.']),
    );
    expect(zwspDocx.run.status).toBe('awaiting_approval');
    expect(zwspDocx.run.gate?.reason).toBe('incomplete_evidence');
    expect(zwspDocx.run.matrix?.findings[0]?.status).toBe('fail');
    expect(zwspDocx.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);

    const shyDocx = await seedAndRun(
      'm-inv-shy-docx',
      'a.docx',
      makeSimpleDocx([...lines, 'Vendor accepts un\u00ADlimited liability.']),
    );
    expect(shyDocx.run.status).toBe('awaiting_approval');
    expect(shyDocx.run.gate?.reason).toBe('verifier_policy_failed');
    expect(shyDocx.run.matrix?.findings[0]?.status).toBe('fail');

    // PDF with Type0 CIDFont ToUnicode CMap mapping glyphs to U+200B (ZWSP) and U+00AD (soft hyphen) inside "unlimited"
    const makeToUnicodePdf = (textLines: string[]) => {
      const cmap =
        '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapType 2 def\n' +
        '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
        '2 beginbfchar\n<0001> <200B>\n<0002> <00AD>\nendbfchar\n' +
        '1 beginbfrange\n<0020> <007A> <0020>\nendbfrange\n' +
        'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
      const enc = (s: string) =>
        `<${[...s]
          .map(c => {
            const cp = c.charCodeAt(0);
            const cid = cp === 0x200b ? 1 : cp === 0x00ad ? 2 : cp;
            return cid.toString(16).toUpperCase().padStart(4, '0');
          })
          .join('')}>`;
      const stream = textLines
        .map((line, idx) => `BT /F1 12 Tf 72 ${720 - idx * 20} Td ${enc(line)} Tj ET\n`)
        .join('');
      const o = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>',
        '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Helvetica /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 /W [1 [0] 2 [0]] >>',
        `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
      ];
      let out = '%PDF-1.5\n';
      const off: number[] = [];
      o.forEach((b, idx) => {
        off.push(out.length);
        out += `${idx + 1} 0 obj\n${b}\nendobj\n`;
      });
      const x = out.length;
      out += `xref\n0 ${o.length + 1}\n0000000000 65535 f \n${off
        .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
        .join('')}trailer\n<< /Size ${o.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
      return new TextEncoder().encode(out);
    };
    const invPdf = await seedAndRun(
      'm-inv-pdf',
      'a.pdf',
      makeToUnicodePdf([...lines, 'Vendor accepts un\u200Blimited and un\u00ADlimited liability.']),
    );
    expect(invPdf.run.status).toBe('awaiting_approval');
    expect(invPdf.run.matrix?.findings[0]?.status).toBe('fail');

    // Non-md/txt structured text (.json) also strips in-word ZWSP and records struck_or_hidden_text
    const invJson = await seedAndRun(
      'm-inv-json',
      'terms.json',
      JSON.stringify({ cap: lines[0], expiration: lines[1], governingLaw: lines[2], extra: 'Vendor accepts un\u200Blimited liability.' }),
    );
    expect(invJson.run.status).toBe('awaiting_approval');
    expect(invJson.run.gate?.reason).toBe('incomplete_evidence');
    expect(invJson.run.matrix?.findings[0]?.status).toBe('fail');
    expect(invJson.run.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);
  }, 30_000);
});
