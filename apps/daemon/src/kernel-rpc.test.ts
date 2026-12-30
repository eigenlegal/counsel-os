import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyRedlines, createSampleMutualNdaDocx, openDocx } from '@counsel-os/documents';
import { saveVaultManifest } from '@counsel-os/platform';
import { recordExecutedContract } from '@counsel-os/storage';
import { startDaemon, type RunningDaemon } from './index';

async function rpc<T = unknown>(
  daemon: RunningDaemon,
  method: string,
  params?: unknown,
): Promise<{ ok: boolean; result?: T; code?: string; message?: string }> {
  const res = await fetch(`${daemon.url}/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
}

describe('Daemon K2 Kernel RPCs & Disengagement Hooks', () => {
  let root: string;
  let daemon: RunningDaemon;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-kernel-'));
    saveVaultManifest(root, {
      version: 1,
      id: 'synth-co',
      name: 'Synthetic Co',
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
    });
    daemon = await startDaemon({ workspaceRoot: root, port: 0 });
  });

  afterEach(async () => {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test('hooks Review Slip approvals (accepted_as_is, edited, rejected) into Disengagement Ledger and exposes kernel.* RPCs', async () => {
    const matter = daemon.engine.createMatter({
      title: 'Synthetic SaaS Deal',
      counterparty: 'Northstar Systems',
      locality: 'standard',
    });
    const thread = daemon.engine.createThread({ matterId: matter.id, title: 'Review' });

    // Seed an executed contract & a frontmatter deadline so adapter RPCs surface live data
    recordExecutedContract(daemon.engine.workspace, matter.id, {
      title: 'Northstar SaaS MSA',
      counterparty: 'Northstar Systems',
      documentType: 'MSA',
      status: 'active',
      effectiveDate: '2026-01-01',
      expirationDate: '2027-01-01',
      autoRenew: true,
      renewalNoticeDays: 45,
      obligations: [
        {
          id: 'ob-1',
          description: 'Annual security review attestation',
          dueDate: '2026-08-15',
          owner: 'us',
          category: 'compliance',
        },
      ],
    });

    // 1. Approval accepted as-is
    const practiceVer = daemon.engine.workspace.version('practice/practice.md');
    const a1 = daemon.engine.db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Update liability cap posture',
      proposedContent: '# Practice\n- Cap liability at 12 months fees.\n',
      expectedVersion: practiceVer,
    });
    const d1 = await rpc<{ approval: { status: string }; judgment: { outcome: string; taskClass: string } }>(
      daemon,
      'approvals.decide',
      { id: a1.id, decision: 'approve' },
    );
    expect(d1.ok).toBe(true);
    expect(d1.result?.approval.status).toBe('approved');
    expect(d1.result?.judgment.outcome).toBe('accepted_as_is');
    expect(d1.result?.judgment.taskClass).toBe('review_slip');

    // 2. Approval edited before accepting -> disengagement (outcome: 'edited')
    const practiceVer2 = daemon.engine.workspace.version('practice/practice.md');
    const a2 = daemon.engine.db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Learn Word edits from redline review',
      proposedContent: '# Practice\n- Cap liability at 12 months fees.\n- Never accept auto-renewal.\n',
      expectedVersion: practiceVer2,
    });
    const d2 = await rpc<{ approval: { status: string }; judgment: { outcome: string; taskClass: string; disengagementCategory: string } }>(
      daemon,
      'approvals.decide',
      {
        id: a2.id,
        decision: 'approve',
        editedContent: '# Practice\n- Cap liability at 12 months fees.\n- Allow auto-renewal only with 60-day opt-out.\n',
        disengagementCategory: 'commercial_posture',
      },
    );
    expect(d2.ok).toBe(true);
    expect(d2.result?.judgment.outcome).toBe('edited');
    expect(d2.result?.judgment.taskClass).toBe('review_slip.redline');
    expect(d2.result?.judgment.disengagementCategory).toBe('commercial_posture');
    expect(daemon.engine.workspace.readText('practice/practice.md')).toContain('60-day opt-out');

    // 3. Approval rejected -> disengagement (outcome: 'rejected')
    const a3 = daemon.engine.db.createApproval({
      threadId: thread.id,
      kind: 'counterparty_update',
      targetPath: 'counterparties/northstar.md',
      rationale: 'Playbook extraction note for counterparty',
      proposedContent: '# Northstar\n- Push back hard.\n',
      expectedVersion: null,
    });
    const d3 = await rpc<{ approval: { status: string }; judgment: { outcome: string; taskClass: string } }>(
      daemon,
      'approvals.decide',
      { id: a3.id, decision: 'reject' },
    );
    expect(d3.ok).toBe(true);
    expect(d3.result?.approval.status).toBe('rejected');
    expect(d3.result?.judgment.outcome).toBe('rejected');
    expect(d3.result?.judgment.taskClass).toBe('review_slip.playbook');

    // 4. Query all kernel.* read/query RPCs
    const actorsRes = await rpc<{ defaultActor: { name: string }; actors: Array<{ id: string }> }>(
      daemon,
      'kernel.actors',
    );
    expect(actorsRes.ok).toBe(true);
    expect(actorsRes.result?.defaultActor.name).toBe('Jordan Lee');

    const policyRes = await rpc<{ matterId: string; locality: string }>(daemon, 'kernel.matterPolicy', {
      matterId: matter.id,
    });
    expect(policyRes.ok).toBe(true);
    expect(policyRes.result?.matterId).toBe(matter.id);

    const posRes = await rpc<{ positions: Array<{ summary: string }> }>(daemon, 'kernel.positions', {
      matterId: matter.id,
    });
    expect(posRes.ok).toBe(true);
    expect(posRes.result?.positions.some(p => p.summary.includes('Annual security review'))).toBe(true);

    const clkRes = await rpc<{ clocks: Array<{ consequenceSeverity: string }> }>(daemon, 'kernel.clocks', {
      matterId: matter.id,
    });
    expect(clkRes.ok).toBe(true);
    expect(clkRes.result?.clocks.some(c => c.consequenceSeverity === 'auto_renew')).toBe(true);

    const judgmentsRes = await rpc<{ judgments: Array<{ outcome: string }> }>(daemon, 'kernel.judgments', {
      matterId: matter.id,
    });
    expect(judgmentsRes.ok).toBe(true);
    expect(judgmentsRes.result?.judgments).toHaveLength(3);

    const rateRes = await rpc<{
      totalJudgments: number;
      acceptedAsIs: number;
      edited: number;
      rejected: number;
      disengagements: number;
      per100Runs: number;
    }>(daemon, 'kernel.disengagementRate', { matterId: matter.id });
    expect(rateRes.ok).toBe(true);
    expect(rateRes.result?.totalJudgments).toBe(3);
    expect(rateRes.result?.acceptedAsIs).toBe(1);
    expect(rateRes.result?.edited).toBe(1);
    expect(rateRes.result?.rejected).toBe(1);
    expect(rateRes.result?.disengagements).toBe(2);
    expect(rateRes.result?.per100Runs).toBeCloseTo(66.67, 1);
  });

  test('hooks documents.redline provenance actor/disengagementRef and matters.learnFromEdit redline disengagements', async () => {
    const matter = daemon.engine.createMatter({ title: 'NDA Negotiation', locality: 'standard' });
    const origPath = `matters/${matter.id}/originals/Sample-NDA.docx`;
    daemon.engine.workspace.writeBytesExclusive(origPath, createSampleMutualNdaDocx());

    // 1. Apply redline via daemon RPC -> records ProvenanceReceipt with vault actor
    const redlineRes = await rpc<{ output: string; applied: number }>(daemon, 'documents.redline', {
      original: origPath,
      items: [
        {
          current: 'five (5) years',
          proposed: 'three (3) years',
          comment: 'Standard 3-year confidentiality term',
        },
      ],
      author: 'Jordan Lee',
      disengagementRef: 'jdg-prelinked-1',
    });
    expect(redlineRes.ok).toBe(true);
    const redlinePath = redlineRes.result!.output;

    // Provenance receipt carries K2 actor + disengagementRef and surfaces via kernel.acts!
    const actsRes = await rpc<{ acts: Array<{ executedByActorId?: string; disengagementRef?: string; receiptHash?: string }> }>(
      daemon,
      'kernel.acts',
      { matterId: matter.id },
    );
    expect(actsRes.ok).toBe(true);
    expect(actsRes.result?.acts).toHaveLength(1);
    expect(actsRes.result?.acts[0]?.executedByActorId).toBe('actor:vault:synth-co');
    expect(actsRes.result?.acts[0]?.disengagementRef).toBe('jdg-prelinked-1');
    expect(actsRes.result?.acts[0]?.receiptHash).toMatch(/^[0-9a-f]{64}$/);

    // 2. Simulate lawyer editing the AI redline in Word and calling matters.learnFromEdit
    const pkg = openDocx(daemon.engine.workspace.readBytes(redlinePath));
    applyRedlines(pkg, [{ current: 'three (3) years', proposed: 'two (2) years' }], {
      track: false,
      defaultAuthor: 'Jordan Lee',
    });
    daemon.engine.workspace.writeText(redlinePath, ''); // replace via exclusive not needed; write raw bytes directly
    const finalBytes = pkg.save();
    await Bun.write(daemon.engine.workspace.resolveSafe(redlinePath).abs, finalBytes);

    const learnRes = await rpc<{
      report: { overrideCount: number };
      judgment: { taskClass: string; outcome: string; decidedByActorId: string };
    }>(daemon, 'matters.learnFromEdit', {
      matterId: matter.id,
      lawyerFinalPath: redlinePath,
      proposePracticeUpdate: false,
      saveToBenchmarks: false,
    });
    expect(learnRes.ok).toBe(true);
    expect(learnRes.result?.report.overrideCount).toBeGreaterThan(0);
    expect(learnRes.result?.judgment.taskClass).toBe('redline');
    expect(learnRes.result?.judgment.outcome).toBe('edited');
    expect(learnRes.result?.judgment.decidedByActorId).toBe('actor:vault:synth-co');

    // Verify disengagement rate RPC reflects the redline disengagement
    const rateRes = await rpc<{ totalJudgments: number; disengagements: number }>(
      daemon,
      'kernel.disengagementRate',
      { taskClass: 'redline' },
    );
    expect(rateRes.ok).toBe(true);
    expect(rateRes.result?.totalJudgments).toBe(1);
    expect(rateRes.result?.disengagements).toBe(1);
  });
});
