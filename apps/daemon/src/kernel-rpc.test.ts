import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyRedlines, createSampleMutualNdaDocx, openDocx } from '@counsel-os/documents';
import { buildEngineTools } from '@counsel-os/engine';
import { memoryStore, saveVaultManifest } from '@counsel-os/platform';
import { recordExecutedContract } from '@counsel-os/storage';
import { dispatchRpc, startDaemon, type RunningDaemon } from './index';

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
  let home: string;
  let env: NodeJS.ProcessEnv;
  let daemon: RunningDaemon;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-kernel-'));
    home = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-kernel-home-'));
    env = { ...process.env, COUNSEL_OS_HOME: home };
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
    daemon = await startDaemon({ workspaceRoot: root, port: 0, secrets: memoryStore(), env });
  });

  afterEach(async () => {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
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

  test('regression: corrupt kernel/actors.json never blocks startup or skips vault.update privacy/credential aborts', async () => {
    // 1. Startup resilience with corrupt kernel/actors.json
    const corruptRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-corrupt-start-'));
    try {
      saveVaultManifest(corruptRoot, {
        version: 1,
        id: 'corrupt-vault',
        name: 'Corrupt Test Vault',
        kind: 'company',
        defaultLocality: 'standard',
        autonomyCeiling: 'L2',
        defaultActor: { name: 'Jordan Lee', email: 'jordan@example.com' },
        credentialScope: 'shared_local_only',
        connectors: {},
        mcpServers: [],
      });
      mkdirSync(join(corruptRoot, 'kernel'), { recursive: true });
      writeFileSync(join(corruptRoot, 'kernel/actors.json'), '{ bad');

      const d = await startDaemon({ workspaceRoot: corruptRoot, port: 0, secrets: memoryStore(), env });
      try {
        // Corrupt file must NOT be overwritten
        expect(readFileSync(join(corruptRoot, 'kernel/actors.json'), 'utf8')).toBe('{ bad');

        // kernel.actors read RPC must succeed and report malformedFiles
        const actorsRes = await rpc<{
          actors: unknown[];
          malformedFiles: Array<{ path: string; error: string }>;
        }>(d, 'kernel.actors');
        expect(actorsRes.ok).toBe(true);
        expect(actorsRes.result?.malformedFiles.some(f => f.path === 'kernel/actors.json')).toBe(true);

        // vault.update tightening defaultLocality must abort activePlaybookImports even with corrupt actors.json
        const importAc = new AbortController();
        const activePlaybookImports = new Map([['sess-1', importAc]]);
        const vaultState = {
          manifest: {
            version: 1 as const,
            id: 'corrupt-vault',
            name: 'Corrupt Test Vault',
            kind: 'company' as const,
            defaultLocality: 'standard' as const,
            autonomyCeiling: 'L2' as const,
            defaultActor: { name: 'Jordan Lee' },
            credentialScope: 'shared_local_only' as const,
            connectors: {},
            mcpServers: [],
          },
          existsOnDisk: true,
          corrupt: false,
        };
        const privRes = (await dispatchRpc(
          { id: 'v1', method: 'vault.update', params: { defaultLocality: 'local_only' } },
          {
            engine: d.engine,
            kernel: d.kernel,
            connectors: d.connectors,
            mcpManager: d.mcpManager,
            oauthStates: {} as never,
            activeBatches: new Map(),
            activeEvalRuns: new Map(),
            activePlaybookImports,
            broadcast: () => {},
            getBaseUrl: () => d.url,
            secrets: { get: () => null, set() {}, delete() {}, where: () => 'memory' } as never,
            env,
            vaultState,
          },
        )) as { ok: boolean; result?: { kernelWarning?: string } };
        expect(privRes.ok).toBe(true);
        expect(importAc.signal.aborted).toBe(true);
        expect(d.engine.getWorkspaceLocality()).toBe('local_only');
        expect(privRes.result?.kernelWarning).toContain('Malformed');

        // vault.update changing credentialScope shared_local_only -> isolated must abort active batches
        const batchAc = new AbortController();
        const scopeRes = (await dispatchRpc(
          { id: 'v2', method: 'vault.update', params: { credentialScope: 'isolated' } },
          {
            engine: d.engine,
            kernel: d.kernel,
            connectors: d.connectors,
            mcpManager: d.mcpManager,
            oauthStates: {} as never,
            activeBatches: new Map([['batch-1', batchAc]]),
            activeEvalRuns: new Map(),
            activePlaybookImports: new Map(),
            broadcast: () => {},
            getBaseUrl: () => d.url,
            secrets: { get: () => null, set() {}, delete() {}, where: () => 'memory' } as never,
            env,
            vaultState,
          },
        )) as { ok: boolean };
        expect(scopeRes.ok).toBe(true);
        expect(batchAc.signal.aborted).toBe(true);
        expect(readFileSync(join(corruptRoot, 'kernel/actors.json'), 'utf8')).toBe('{ bad');
      } finally {
        await d.stop();
      }
    } finally {
      rmSync(corruptRoot, { recursive: true, force: true });
    }
  });

  test('regression: matters.learnFromEdit handles >152-char docx paths and deduplicates repeat calls', async () => {
    const matter = daemon.engine.createMatter({ title: 'Long Path Deal', locality: 'standard' });
    const longName =
      'Second Amended and Restated Master Services and Mutual Confidentiality Agreement - Northstar Systems International Holdings - Counterparty Draft v7 (2026-12-15)';
    const origPath = `matters/${matter.id}/originals/${longName}.docx`;
    daemon.engine.workspace.writeBytesExclusive(origPath, createSampleMutualNdaDocx());

    const redlineRes = await rpc<{ output: string }>(daemon, 'documents.redline', {
      original: origPath,
      items: [{ current: 'five (5) years', proposed: 'three (3) years' }],
    });
    expect(redlineRes.ok).toBe(true);
    const outPath = redlineRes.result!.output;
    expect(outPath.length).toBeGreaterThan(180);

    const pkg = openDocx(daemon.engine.workspace.readBytes(outPath));
    applyRedlines(pkg, [{ current: 'three (3) years', proposed: 'two (2) years' }], {
      track: false,
      defaultAuthor: 'Jordan Lee',
    });
    await Bun.write(daemon.engine.workspace.resolveSafe(outPath).abs, pkg.save());

    // Call learnFromEdit 3x on the exact same document -> must succeed every time & record 1 deduplicated judgment
    for (let i = 0; i < 3; i++) {
      const l = await rpc<{ judgment: { id: string; proposalId: string } }>(daemon, 'matters.learnFromEdit', {
        matterId: matter.id,
        lawyerFinalPath: outPath,
        proposePracticeUpdate: i === 0,
        saveToBenchmarks: false,
      });
      expect(l.ok).toBe(true);
      expect(l.result?.judgment.proposalId.length).toBeLessThanOrEqual(160);
    }

    const rate = await rpc<{ totalJudgments: number }>(daemon, 'kernel.disengagementRate', {
      matterId: matter.id,
      taskClass: 'redline',
    });
    expect(rate.ok).toBe(true);
    expect(rate.result?.totalJudgments).toBe(1);
  });

  test('regression: approvals.decide commits cleanly with corrupt judgments.json, rejects editedContent on tool_call, and keeps ledger honest', async () => {
    const matter = daemon.engine.createMatter({ title: 'Approval Integrity', locality: 'standard' });
    const thread = daemon.engine.createThread({ matterId: matter.id, title: 'T' });

    // 1. Corrupt matter judgments.json -> approvals.decide still returns ok:true + visible judgmentError
    mkdirSync(join(root, 'matters', matter.id, 'kernel'), { recursive: true });
    writeFileSync(join(root, 'matters', matter.id, 'kernel/judgments.json'), '{ bad');

    const a1 = daemon.engine.db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Update practice rule',
      proposedContent: '# Practice\n- ORIGINAL RULE\n',
      expectedVersion: daemon.engine.workspace.version('practice/practice.md'),
    });
    const d1 = await rpc<{
      approval: { status: string; proposedContent?: string };
      judgmentError?: string;
    }>(daemon, 'approvals.decide', {
      id: a1.id,
      decision: 'approve',
      editedContent: '# Practice\n- EDITED RULE\n',
    });
    expect(d1.ok).toBe(true);
    expect(d1.result?.approval.status).toBe('approved');
    expect(d1.result?.approval.proposedContent).toBe('# Practice\n- EDITED RULE\n');
    expect(d1.result?.judgmentError).toContain('Malformed');
    expect(daemon.engine.workspace.readText('practice/practice.md')).toContain('EDITED RULE');
    expect(readFileSync(join(root, 'matters', matter.id, 'kernel/judgments.json'), 'utf8')).toBe('{ bad');

    // kernel.disengagementRate must surface malformedFiles and verifierPassRate=null (not 100%)
    const rate = await rpc<{
      totalJudgments: number;
      verifierPassRate: number | null;
      malformedFiles: Array<{ path: string; error: string }>;
    }>(daemon, 'kernel.disengagementRate', { matterId: matter.id, sync: true });
    expect(rate.ok).toBe(true);
    expect(rate.result?.totalJudgments).toBe(0);
    expect(rate.result?.verifierPassRate).toBeNull();
    expect(rate.result?.malformedFiles.some(f => f.path === `matters/${matter.id}/kernel/judgments.json`)).toBe(true);

    // 2. Rejecting a normal approval must NOT record a passed verifier (verifierPassRate stays null)
    const cleanMatter = daemon.engine.createMatter({ title: 'Clean Approval', locality: 'standard' });
    const cleanThread = daemon.engine.createThread({ matterId: cleanMatter.id, title: 'T2' });
    const a2 = daemon.engine.db.createApproval({
      threadId: cleanThread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Unwanted rule',
      proposedContent: '# Practice\n- BAD RULE\n',
      expectedVersion: daemon.engine.workspace.version('practice/practice.md'),
    });
    const d2 = await rpc<{ judgment: { outcome: string; verifierResults: unknown[] } }>(
      daemon,
      'approvals.decide',
      { id: a2.id, decision: 'reject' },
    );
    expect(d2.ok).toBe(true);
    expect(d2.result?.judgment.outcome).toBe('rejected');
    expect(d2.result?.judgment.verifierResults).toEqual([]);

    const cleanRate = await rpc<{ verifierPassRate: number | null }>(daemon, 'kernel.disengagementRate', {
      matterId: cleanMatter.id,
    });
    expect(cleanRate.ok).toBe(true);
    expect(cleanRate.result?.verifierPassRate).toBeNull();

    // 3. tool_call approval MUST reject editedContent before claiming it, leaving neither ORIGINAL nor EDITED authorized
    const toolApproval = daemon.engine.db.createApproval({
      threadId: cleanThread.id,
      kind: 'tool_call',
      rationale: 'Supervised tool execution',
      proposedContent: '{"tool":"ORIGINAL"}',
    });
    const dTool = await rpc(daemon, 'approvals.decide', {
      id: toolApproval.id,
      decision: 'approve',
      editedContent: '{"tool":"EDITED"}',
    });
    expect(dTool.ok).toBe(false);
    expect(daemon.engine.db.getApproval(toolApproval.id)?.status).toBe('pending');
    expect(daemon.engine.db.consumeApprovedToolCall(cleanThread.id, '{"tool":"ORIGINAL"}')).toBe(false);
    expect(daemon.engine.db.consumeApprovedToolCall(cleanThread.id, '{"tool":"EDITED"}')).toBe(false);
  });

  test('regression: PII email omitted from kernel/actors.json, kernel.actors read RPC does not rewrite, and kernel/ is isolated from cloud workspace tools', async () => {
    // Re-save manifest with an email and verify ensureVaultActor never writes email to actors.json
    const updated = await rpc(daemon, 'vault.update', {
      defaultActor: { name: 'Jordan Lee', role: 'General Counsel', email: 'jordan@example.com', jurisdiction: 'US-DE' },
    });
    expect(updated.ok).toBe(true);
    expect(daemon.engine.workspace.readText('kernel/actors.json')).not.toContain('jordan@example.com');

    // kernel.actors read RPC must NOT rewrite actors.json or bump updatedAt
    const u0 = daemon.kernel.getActor('actor:vault:synth-co')!.updatedAt;
    await Bun.sleep(10);
    const readRes = await rpc(daemon, 'kernel.actors');
    expect(readRes.ok).toBe(true);
    expect(daemon.kernel.getActor('actor:vault:synth-co')!.updatedAt).toBe(u0);

    // Seed a matter-scoped kernel file as well
    const matter = daemon.engine.createMatter({ title: 'Kernel Isolation', locality: 'standard' });
    daemon.kernel.upsertFact({
      matterId: matter.id,
      content: 'CANARYKERNELFACT999',
      sourceRef: { kind: 'manual', uri: 'note' },
      epistemicStatus: 'asserted',
    });
    await daemon.engine.reindex();

    // Generic workspace tools for a cloud driver MUST block kernel/ and matters/<id>/kernel/
    const thread = daemon.engine.createThread({ title: 'General' });
    const cloudDriver = {
      id: 'openai/gpt-test',
      vendor: 'openai',
      kind: 'direct',
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 128_000,
        auth: 'apikey',
        locality: 'cloud',
      },
      async *runTurn() {},
    } as const;
    const tools = buildEngineTools({
      workspace: daemon.engine.workspace,
      db: daemon.engine.db,
      driver: cloudDriver,
      threadId: thread.id,
      runId: 'test-run',
      activeMatterId: null,
      policy: { locality: 'standard', interactionMode: 'working', source: 'workspace' },
      workspaceLocality: 'standard',
    });
    const ctx = { signal: new AbortController().signal };

    const readTool = tools.find(t => t.name === 'workspace_read')!;
    const listTool = tools.find(t => t.name === 'workspace_list')!;
    const searchTool = tools.find(t => t.name === 'workspace_search')!;

    await expect(readTool.execute({ path: 'kernel/actors.json' }, ctx)).rejects.toThrow(/kernel\//i);
    await expect(readTool.execute({ path: 'kernel/actors.md' }, ctx)).rejects.toThrow(/kernel\//i);
    await expect(readTool.execute({ path: `matters/${matter.id}/kernel/facts.json` }, ctx)).rejects.toThrow(/kernel\//i);
    await expect(listTool.execute({ dir: 'kernel' }, ctx)).rejects.toThrow(/kernel\//i);
    await expect(listTool.execute({ dir: `matters/${matter.id}/kernel` }, ctx)).rejects.toThrow(/kernel\//i);

    const rootList = (await listTool.execute({ dir: '.' }, ctx)) as Array<{ path: string }>;
    expect(rootList.some(e => e.path === 'kernel')).toBe(false);

    const matterList = (await listTool.execute({ dir: `matters/${matter.id}` }, ctx)) as Array<{ path: string }>;
    expect(matterList.some(e => e.path.endsWith('/kernel'))).toBe(false);

    const searchHits = (await searchTool.execute({ query: 'CANARYKERNELFACT999' }, ctx)) as unknown[];
    expect(searchHits).toHaveLength(0);
  });
});
