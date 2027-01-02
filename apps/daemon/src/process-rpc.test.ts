import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryStore, saveVaultManifest } from '@counsel-os/platform';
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

describe('Daemon K3 Compiled Process RPCs (process.list, process.run, process.status, process.approve)', () => {
  let root: string;
  let home: string;
  let daemon: RunningDaemon;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-process-'));
    home = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-process-home-'));
    saveVaultManifest(root, {
      version: 1,
      id: 'synth-proc-co',
      name: 'Synthetic Process Co',
      kind: 'company',
      principal: 'Synthetic Process Co Inc.',
      defaultLocality: 'standard',
      autonomyCeiling: 'L2',
      defaultActor: {
        name: 'Morgan Chen',
        role: 'Deputy General Counsel',
        jurisdiction: 'US-CA',
      },
      credentialScope: 'isolated',
      connectors: {},
      mcpServers: [],
    });
    daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      secrets: memoryStore(),
      env: { ...process.env, COUNSEL_OS_HOME: home },
    });
  });

  afterEach(async () => {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  test('runs synthetic LawPack over HTTP & WebSocket RPC, streams process events, pauses at L2 gate, and captures Disengagement on edit', async () => {
    const matter = daemon.engine.createMatter({
      title: 'Synthetic MSA Audit',
      counterparty: 'Northstar Systems',
      locality: 'standard',
    });
    daemon.engine.workspace.writeText(
      `matters/${matter.id}/msa.md`,
      [
        '# Northstar Synthetic MSA',
        'Liability: Vendor assumes unlimited liability.',
        'Expiration Date: 2027-09-30',
        'Governing Law: [INSERT JURISDICTION]',
      ].join('\n'),
    );

    // 1. process.list returns registered reference LawPack & partner manifests
    const listed = await rpc<{
      processes: Array<{ processId: string }>;
      partnerConnectors: Array<{ id: string }>;
      runs: unknown[];
    }>(daemon, 'process.list', { matterId: matter.id });
    expect(listed.ok).toBe(true);
    expect(listed.result?.processes.some(p => p.processId === 'synthetic.compliance_review')).toBe(true);
    expect(listed.result?.partnerConnectors.some(c => c.id === 'synthetic-standards-local')).toBe(true);

    // Connect a WebSocket subscriber to verify real-time process.event & process.updated broadcasts
    const wsEvents: string[] = [];
    const ws = new WebSocket(daemon.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: daemon.token }));
      ws.onerror = () => reject(new Error('ws error'));
      ws.onmessage = ev => {
        const msg = JSON.parse(String(ev.data)) as { event?: string };
        if (msg.event === 'auth.ok') resolve();
        else if (msg.event) wsEvents.push(msg.event);
      };
    });

    try {
      // 2. process.run executes up to L2 gate pause
      const ran = await rpc<{
        run: {
          runId: string;
          status: string;
          matrix: { findings: Array<{ provenanceReceiptHash: string; remediationActs: Array<{ actId: string }> }> };
          gate: { status: string; reason: string };
        };
      }>(daemon, 'process.run', {
        processId: 'synthetic.compliance_review',
        matterId: matter.id,
      });
      expect(ran.ok).toBe(true);
      expect(ran.result?.run.status).toBe('awaiting_approval');
      expect(ran.result?.run.gate.reason).toBe('autonomy_ceiling_below_L3');
      expect(ran.result?.run.matrix.findings).toHaveLength(3);
      const runId = ran.result!.run.runId;

      // 3. process.status returns full persisted run view
      const status = await rpc<{ run: { runId: string; status: string }; events: unknown[]; acts: unknown[] }>(
        daemon,
        'process.status',
        { runId, matterId: matter.id },
      );
      expect(status.ok).toBe(true);
      expect(status.result?.run.runId).toBe(runId);
      expect(status.result?.acts.length).toBe(1);

      // 4. process.approve with edit records named Actor Disengagement in @counsel-os/kernel
      const approved = await rpc<{
        run: { status: string };
        outcome: string;
        actor: { name: string };
        judgments: Array<{ id: string; outcome: string; autonomyLevel: string; disengagementCategory: string }>;
      }>(daemon, 'process.approve', {
        runId,
        matterId: matter.id,
        decision: 'edit',
        editedContent: '# Remediation Memo (Edited via Daemon RPC)\nLiability capped at 12 months fees.\n',
        disengagementCategory: 'commercial_posture',
        rationale: 'Updated clause wording for commercial posture.',
      });
      expect(approved.ok).toBe(true);
      expect(approved.result?.outcome).toBe('edited');
      expect(approved.result?.run.status).toBe('completed');
      expect(approved.result?.actor.name).toBe('Morgan Chen');
      expect(approved.result?.judgments[0]?.autonomyLevel).toBe('L2');
      expect(approved.result?.judgments[0]?.disengagementCategory).toBe('commercial_posture');

      // 5. Verify Disengagement Ledger RPC reflects the recorded L2 edit
      const dis = await rpc<{ totalJudgments: number; edited: number; disengagements: number }>(
        daemon,
        'kernel.disengagementRate',
        { taskClass: 'process.synthetic.compliance_review', matterId: matter.id },
      );
      expect(dis.ok).toBe(true);
      expect(dis.result?.totalJudgments).toBe(1);
      expect(dis.result?.edited).toBe(1);
      expect(dis.result?.disengagements).toBe(1);

      await new Promise(r => setTimeout(r, 30));
      expect(wsEvents).toContain('process.event');
      expect(wsEvents).toContain('process.updated');
    } finally {
      ws.close();
    }
  });

  test('honors live vault.update autonomyCeiling change to L3 for auto-execution when verifiers pass', async () => {
    const matter = daemon.engine.createMatter({
      title: 'Clean L3 MSA',
      counterparty: 'Clearline Corp',
      locality: 'standard',
    });
    daemon.engine.workspace.writeText(
      `matters/${matter.id}/msa.md`,
      [
        '# Clearline Synthetic MSA',
        'Liability is capped at 12 months of fees paid.',
        'Expiration Date: 2027-11-30.',
        'Governing Law: State of Delaware.',
      ].join('\n'),
    );

    // Upgrade vault autonomyCeiling live to L3
    const updatedVault = await rpc(daemon, 'vault.update', { autonomyCeiling: 'L3', confirmPrivacyDowngrade: true });
    expect(updatedVault.ok).toBe(true);

    const ran = await rpc<{
      run: { status: string; gate: { status: string; vaultAutonomyCeiling: string } };
      judgments: Array<{ autonomyLevel: string; outcome: string }>;
    }>(daemon, 'process.run', {
      processId: 'synthetic.compliance_review',
      matterId: matter.id,
    });
    expect(ran.ok).toBe(true);
    expect(ran.result?.run.status).toBe('completed');
    expect(ran.result?.run.gate.status).toBe('auto_executed');
    expect(ran.result?.run.gate.vaultAutonomyCeiling).toBe('L3');
    expect(ran.result?.judgments[0]?.autonomyLevel).toBe('L3');
    expect(ran.result?.judgments[0]?.outcome).toBe('accepted_as_is');
  });

  test('rejects unknown/cross-matter actId and missing editedContent over process.approve RPC', async () => {
    const matterA = daemon.engine.createMatter({ title: 'Matter A', locality: 'standard' });
    const matterB = daemon.engine.createMatter({ title: 'Matter B', locality: 'local_only' });
    const gapped = '# MSA\nLiability: unlimited liability.\nExpiration Date: 2027-09-30\nGoverning Law: Delaware.\n';
    daemon.engine.workspace.writeText(`matters/${matterA.id}/msa.md`, gapped);
    daemon.engine.workspace.writeText(`matters/${matterB.id}/msa.md`, gapped);

    const runA = await rpc<{ run: { runId: string; remediationActIds: string[] } }>(daemon, 'process.run', {
      processId: 'synthetic.compliance_review',
      matterId: matterA.id,
    });
    const runB = await rpc<{ run: { runId: string; remediationActIds: string[] } }>(daemon, 'process.run', {
      processId: 'synthetic.compliance_review',
      matterId: matterB.id,
    });
    expect(runA.ok && runB.ok).toBe(true);

    const crossMatter = await rpc(daemon, 'process.approve', {
      runId: runA.result!.run.runId,
      matterId: matterA.id,
      actId: runB.result!.run.remediationActIds[0]!,
      decision: 'edit',
      editedContent: 'cross-matter edit attempt\n',
    });
    expect(crossMatter.ok).toBe(false);
    expect(crossMatter.message).toMatch(/not pending approval/);

    const missingEdit = await rpc(daemon, 'process.approve', {
      runId: runA.result!.run.runId,
      matterId: matterA.id,
      decision: 'edit',
    });
    expect(missingEdit.ok).toBe(false);
    expect(missingEdit.message).toMatch(/requires non-empty editedContent/);
  });

  test('enforces draft integrity and acknowledgeDrift over process.approve RPC', async () => {
    const matter = daemon.engine.createMatter({ title: 'RPC Drift & Tamper', locality: 'standard' });
    const gapped = '# MSA\nLiability: unlimited liability.\nExpiration Date: 2027-09-30\nGoverning Law: Delaware.\n';
    daemon.engine.workspace.writeText(`matters/${matter.id}/msa.md`, gapped);

    const ran = await rpc<{ run: { runId: string }; acts: Array<{ artifactPaths: string[] }> }>(
      daemon,
      'process.run',
      { processId: 'synthetic.compliance_review', matterId: matter.id },
    );
    expect(ran.ok).toBe(true);

    // 1. Source evidence drifts after pause -> blocked until acknowledgeDrift: true
    daemon.engine.workspace.writeText(
      `matters/${matter.id}/msa.md`,
      '# MSA\nLiability is capped at 12 months of fees.\nExpiration Date: 2027-09-30\nGoverning Law: Delaware.\n',
    );
    const blockedDrift = await rpc(daemon, 'process.approve', {
      runId: ran.result!.run.runId,
      matterId: matter.id,
      decision: 'approve',
    });
    expect(blockedDrift.ok).toBe(false);
    expect(blockedDrift.message).toMatch(/Source evidence drifted/i);

    // 2. Tampering with drafted remediation blocks approval even with acknowledgeDrift: true
    const draftPath = ran.result!.acts[0]!.artifactPaths[0]!;
    const originalDraft = daemon.engine.workspace.readText(draftPath);
    daemon.engine.workspace.writeText(draftPath, 'TAMPERED OVER RPC\n');
    const blockedTamper = await rpc(daemon, 'process.approve', {
      runId: ran.result!.run.runId,
      matterId: matter.id,
      decision: 'approve',
      acknowledgeDrift: true,
    });
    expect(blockedTamper.ok).toBe(false);
    expect(blockedTamper.message).toMatch(/failed provenance receipt verification/i);

    // 3. Restoring authentic draft + passing acknowledgeDrift: true succeeds
    daemon.engine.workspace.writeText(draftPath, originalDraft);
    const approved = await rpc<{ run: { status: string }; outcome: string }>(daemon, 'process.approve', {
      runId: ran.result!.run.runId,
      matterId: matter.id,
      decision: 'approve',
      acknowledgeDrift: true,
    });
    expect(approved.ok).toBe(true);
    expect(approved.result?.run.status).toBe('completed');
    expect(approved.result?.outcome).toBe('accepted_as_is');
  });
});
