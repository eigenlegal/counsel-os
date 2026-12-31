import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VaultManifest } from '@counsel-os/contracts';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import { validateLawPack, type LawPack } from './lawpack';
import {
  SYNTHETIC_REFERENCE_LAWPACK,
  syntheticLocalPartnerPlugin,
} from './reference-lawpack';
import {
  createProcessRegistries,
  PROCESS_STAGES,
  ProcessRunner,
  replayProcessEvents,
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
});
