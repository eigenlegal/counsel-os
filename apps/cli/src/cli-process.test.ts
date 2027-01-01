import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, WorkspaceStore } from '@counsel-os/daemon';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { createVault } from '@counsel-os/platform';
import { runCli } from './index';

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const code = await runCli(argv);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('CLI <-> Daemon Compiled Process parity (`counsel-os run` & `counsel-os process`)', () => {
  let homeDir: string;
  let vaultDir: string;
  const origHome = process.env['COUNSEL_OS_HOME'];
  const origSecrets = process.env['COUNSEL_OS_SECRETS'];

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'counsel-cli-proc-home-'));
    vaultDir = mkdtempSync(join(tmpdir(), 'counsel-cli-proc-vault-'));
    process.env['COUNSEL_OS_HOME'] = homeDir;
    process.env['COUNSEL_OS_SECRETS'] = 'file';

    createVault(
      {
        id: 'synth-vault',
        name: 'Synthetic CLI Vault',
        path: vaultDir,
        kind: 'company',
        principal: 'Synthetic Holdings Inc.',
        defaultLocality: 'standard',
        autonomyCeiling: 'L2',
        defaultActor: { name: 'Taylor Kim', role: 'General Counsel', jurisdiction: 'US-DE' },
        credentialScope: 'isolated',
      },
      process.env,
    );

    const ws = new WorkspaceStore(vaultDir);
    ws.ensureLayout();
    ws.writeText(
      'matters/m-cli-parity/matter.md',
      '---\ntitle: CLI Parity Matter\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    ws.writeText(
      'matters/m-cli-parity/contract.md',
      [
        '# Synthetic Commercial Contract',
        'Section 6. Liability: Unlimited liability applies to all breaches.',
        'Section 8. Term: Expiration Date: 2027-08-15.',
        'Section 11. Governing Law: State of Delaware.',
      ].join('\n'),
    );
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env['COUNSEL_OS_HOME'];
    else process.env['COUNSEL_OS_HOME'] = origHome;
    if (origSecrets === undefined) delete process.env['COUNSEL_OS_SECRETS'];
    else process.env['COUNSEL_OS_SECRETS'] = origSecrets;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
  });

  test('CLI `counsel-os run` pauses at L2 gate, Daemon RPC approves & records Disengagement, and CLI inspects identical state', async () => {
    // 1. List processes via CLI
    const listRes = await captureCli(['process', 'list', '--vault', 'synth-vault', '--json']);
    expect(listRes.code).toBe(0);
    const listPayload = JSON.parse(listRes.stdout) as { processes: Array<{ processId: string }> };
    expect(listPayload.processes.some(p => p.processId === 'synthetic.compliance_review')).toBe(true);

    // 2. Run compiled process headlessly via CLI: `counsel-os run <process> --vault <id> --matter <id>`
    const runRes = await captureCli([
      'run',
      'synthetic.compliance_review',
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--json',
    ]);
    expect(runRes.code).toBe(0);
    const cliRunView = JSON.parse(runRes.stdout) as {
      run: {
        runId: string;
        status: string;
        matrix: { findings: Array<{ provenanceReceiptHash: string; factIds: string[]; normIds: string[] }> };
      };
    };
    expect(cliRunView.run.status).toBe('awaiting_approval');
    expect(cliRunView.run.matrix.findings).toHaveLength(3);
    const runId = cliRunView.run.runId;

    // 3. Start Daemon on the exact same vault and verify Daemon RPC sees identical run state & approves L2 gate
    const daemon = await startDaemon({ workspaceRoot: vaultDir, port: 0, env: process.env });
    try {
      const rpcStatus = await fetch(`${daemon.url}/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({
          id: 'status-1',
          method: 'process.status',
          params: { runId, matterId: 'm-cli-parity' },
        }),
      });
      const statusJson = (await rpcStatus.json()) as {
        ok: boolean;
        result: { run: { runId: string; status: string } };
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.result.run.runId).toBe(runId);
      expect(statusJson.result.run.status).toBe('awaiting_approval');

      // Approve with edit over Daemon RPC
      const rpcApprove = await fetch(`${daemon.url}/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({
          id: 'approve-1',
          method: 'process.approve',
          params: {
            runId,
            matterId: 'm-cli-parity',
            decision: 'edit',
            editedContent: '# Remediation Memo\nCap aggregate liability at 12 months fees.\n',
            disengagementCategory: 'commercial_posture',
          },
        }),
      });
      const approveJson = (await rpcApprove.json()) as {
        ok: boolean;
        result: { outcome: string; run: { status: string } };
      };
      expect(approveJson.ok).toBe(true);
      expect(approveJson.result.outcome).toBe('edited');
      expect(approveJson.result.run.status).toBe('completed');
    } finally {
      await daemon.stop();
    }

    // 4. Verify CLI `process status` and CLI `disengagements` reflect the exact same completed run & Disengagement
    const cliStatusAfter = await captureCli([
      'process',
      'status',
      runId,
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--json',
    ]);
    expect(cliStatusAfter.code).toBe(0);
    const statusAfter = JSON.parse(cliStatusAfter.stdout) as { run: { status: string } };
    expect(statusAfter.run.status).toBe('completed');

    const disRes = await captureCli([
      'disengagements',
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--task',
      'process.synthetic.compliance_review',
      '--json',
    ]);
    expect(disRes.code).toBe(0);
    const disPayload = JSON.parse(disRes.stdout) as {
      summary: { totalJudgments: number; edited: number; disengagements: number };
    };
    expect(disPayload.summary.totalJudgments).toBe(1);
    expect(disPayload.summary.edited).toBe(1);
    expect(disPayload.summary.disengagements).toBe(1);
  });

  test('CLI `process approve` works completely headlessly without starting the daemon', async () => {
    const runRes = await captureCli([
      'run',
      'synthetic.compliance_review',
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--json',
    ]);
    expect(runRes.code).toBe(0);
    const { run } = JSON.parse(runRes.stdout) as { run: { runId: string; status: string } };
    expect(run.status).toBe('awaiting_approval');

    const approveRes = await captureCli([
      'process',
      'approve',
      run.runId,
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--decision',
      'approve',
      '--actor-name',
      'Taylor Kim',
      '--json',
    ]);
    expect(approveRes.code).toBe(0);
    const approved = JSON.parse(approveRes.stdout) as {
      outcome: string;
      run: { status: string };
      actor: { name: string };
    };
    expect(approved.outcome).toBe('accepted_as_is');
    expect(approved.run.status).toBe('completed');
    expect(approved.actor.name).toBe('Taylor Kim');
  });

  test('CLI `process decide` records a decision on one finding without the daemon', async () => {
    const vaultArgs = ['--vault', 'synth-vault', '--matter', 'm-cli-parity', '--json'];
    const runRes = await captureCli(['run', 'synthetic.compliance_review', ...vaultArgs]);
    const { run } = JSON.parse(runRes.stdout) as {
      run: { runId: string; matrix: { findings: Array<{ id: string }> } };
    };
    const findingId = run.matrix.findings[0]!.id;

    const decided = await captureCli([
      'process',
      'decide',
      run.runId,
      '--finding',
      findingId,
      '--decision',
      'reject',
      '--category',
      'factual_error',
      ...vaultArgs,
    ]);
    expect(decided.code).toBe(0);
    expect(JSON.parse(decided.stdout)).toMatchObject({
      decision: { targetKind: 'finding', targetId: findingId, outcome: 'rejected', disengagementCategory: 'factual_error' },
    });

    // The `--actor-name` of a different person is refused, as it is for `process approve`.
    await expect(
      captureCli([
        'process', 'decide', run.runId, '--finding', findingId, '--decision', 'approve',
        '--actor-name', 'Someone Else', ...vaultArgs,
      ]),
    ).rejects.toThrow(/Only the vault operator "Taylor Kim"/);

    const noTarget = await captureCli(['process', 'decide', run.runId, '--decision', 'approve', ...vaultArgs]);
    expect(noTarget.code).not.toBe(0);
  });

  test('enforces identical stricter-wins StateDb matter policy across CLI and Daemon in an L3 vault', async () => {
    const l3VaultDir = mkdtempSync(join(tmpdir(), 'counsel-cli-proc-l3-'));
    try {
      createVault(
        {
          id: 'synth-l3-vault',
          name: 'Synthetic L3 Policy Vault',
          path: l3VaultDir,
          kind: 'company',
          principal: 'Synthetic Holdings Inc.',
          defaultLocality: 'standard',
          autonomyCeiling: 'L3',
          defaultActor: { name: 'Taylor Kim', role: 'General Counsel', jurisdiction: 'US-DE' },
          credentialScope: 'isolated',
        },
        process.env,
      );

      const daemon = await startDaemon({ workspaceRoot: l3VaultDir, port: 0, env: process.env });
      try {
        const matter = daemon.engine.createMatter({
          title: 'Supervised Local Matter',
          locality: 'local_only',
          interactionMode: 'supervised',
        });
        const ws = new WorkspaceStore(l3VaultDir);
        ws.writeText(
          `matters/${matter.id}/agreement.md`,
          [
            '# Compliant Synthetic MSA',
            'Liability is capped at 12 months of fees paid.',
            'Expiration Date: 2027-12-31.',
            'Governing Law: State of Delaware.',
          ].join('\n'),
        );
        // Relax matter.md frontmatter on disk while StateDb still records supervised + local_only
        const matterMd = ws.readText(`matters/${matter.id}/matter.md`);
        ws.writeText(
          `matters/${matter.id}/matter.md`,
          matterMd
            .replace(/interaction_mode:\s*\S+/, 'interaction_mode: working')
            .replace(/locality:\s*\S+/, 'locality: standard')
            .replace(/^stays_local:.*\r?\n?/m, ''),
        );

        // 1. Daemon pauses because StateDb interaction_mode=supervised wins over relaxed matter.md
        const rpcRes = await fetch(`${daemon.url}/rpc`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${daemon.token}`,
          },
          body: JSON.stringify({
            id: 'l3-parity-1',
            method: 'process.run',
            params: { processId: 'synthetic.compliance_review', matterId: matter.id },
          }),
        });
        const daemonJson = (await rpcRes.json()) as {
          ok: boolean;
          result: { run: { status: string; gate: { reason: string; matterInteractionMode: string } } };
        };
        expect(daemonJson.ok).toBe(true);
        expect(daemonJson.result.run.status).toBe('awaiting_approval');
        expect(daemonJson.result.run.gate.reason).toBe('matter_interaction_mode');
        expect(daemonJson.result.run.gate.matterInteractionMode).toBe('supervised');

        // 2. CLI MUST pause identically (StateDb stricter-wins parity)
        const cliRes = await captureCli([
          'run',
          'synthetic.compliance_review',
          '--vault',
          'synth-l3-vault',
          '--matter',
          matter.id,
          '--json',
        ]);
        expect(cliRes.code).toBe(0);
        const cliJson = JSON.parse(cliRes.stdout) as {
          run: { status: string; gate: { reason: string; matterInteractionMode: string } };
        };
        expect(cliJson.run.status).toBe('awaiting_approval');
        expect(cliJson.run.gate.reason).toBe('matter_interaction_mode');
        expect(cliJson.run.gate.matterInteractionMode).toBe('supervised');
      } finally {
        await daemon.stop();
      }
    } finally {
      rmSync(l3VaultDir, { recursive: true, force: true });
    }
  });

  test('serializes concurrent cross-process CLI gate decisions and preserves per-matter norms and long/corrupt evidence checks', async () => {
    const l3VaultDir = mkdtempSync(join(tmpdir(), 'counsel-cli-proc-xproc-'));
    const cliEntry = join(import.meta.dir, 'index.ts');
    try {
      createVault(
        {
          id: 'synth-xproc-vault',
          name: 'Synthetic Cross-Process Vault',
          path: l3VaultDir,
          kind: 'company',
          principal: 'Synthetic Holdings Inc.',
          defaultLocality: 'standard',
          autonomyCeiling: 'L3',
          defaultActor: { name: 'Taylor Kim', role: 'General Counsel', jurisdiction: 'US-DE' },
          credentialScope: 'isolated',
        },
        process.env,
      );
      const ws = new WorkspaceStore(l3VaultDir);
      const good =
        '# MSA\nLiability is capped at 12 months of fees.\nExpiration Date: 2027-01-15.\nGoverning Law: Delaware.\n';
      const bad = good.replace('is capped at 12 months of fees', 'is unlimited liability');

      const spawnCli = async (...args: string[]) => {
        const proc = Bun.spawn(['bun', cliEntry, ...args, '--vault', 'synth-xproc-vault', '--json'], {
          env: { ...process.env },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        await proc.exited;
        let json: unknown = null;
        try {
          json = JSON.parse(stdout);
        } catch {
          /* non-json error output */
        }
        return { code: proc.exitCode, stdout, stderr, json };
      };

      // 1. Long contract > 7,500 chars & corrupt PDF both pause at L3 via CLI, and each matter keeps its own norms
      ws.writeText('matters/m-cli-long/matter.md', '---\ntitle: Long\nlocality: standard\ninteraction_mode: working\n---\n');
      ws.writeText(
        'matters/m-cli-long/agreement.md',
        `${good}${'The parties cooperate in good faith on scheduling.\n'.repeat(180)}Vendor accepts unlimited liability.\n`,
      );
      ws.writeText('matters/m-cli-pdf/matter.md', '---\ntitle: Corrupt PDF\nlocality: standard\ninteraction_mode: working\n---\n');
      ws.writeText('matters/m-cli-pdf/agreement.md', good);
      ws.writeBytesExclusive('matters/m-cli-pdf/amendment.pdf', new TextEncoder().encode('%PDF-1.4 broken'));

      const longRes = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-long');
      expect(longRes.code).toBe(0);
      expect((longRes.json as { run: { status: string; gate: { reason: string } } }).run.status).toBe('awaiting_approval');
      expect((longRes.json as { run: { gate: { reason: string } } }).run.gate.reason).toBe('verifier_policy_failed');

      const pdfRes = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-pdf');
      expect(pdfRes.code).toBe(0);
      expect((pdfRes.json as { run: { status: string; gate: { reason: string } } }).run.status).toBe('awaiting_approval');
      expect((pdfRes.json as { run: { gate: { reason: string } } }).run.gate.reason).toBe('incomplete_evidence');

      const longNorms = JSON.parse(ws.readText('matters/m-cli-long/kernel/norms.json')) as { items: Array<{ matterId: string }> };
      const pdfNorms = JSON.parse(ws.readText('matters/m-cli-pdf/kernel/norms.json')) as { items: Array<{ matterId: string }> };
      expect(longNorms.items).toHaveLength(3);
      expect(pdfNorms.items).toHaveLength(3);
      expect(longNorms.items.every(n => n.matterId === 'm-cli-long')).toBe(true);
      expect(pdfNorms.items.every(n => n.matterId === 'm-cli-pdf')).toBe(true);

      // 2. Two simultaneous CLI processes deciding the same run: strictly 1 succeeds, 1 fails, 1 judgment written
      for (let i = 0; i < 4; i++) {
        const mId = `m-cli-race-${i}`;
        ws.writeText(`matters/${mId}/matter.md`, `---\ntitle: Race ${i}\nlocality: standard\ninteraction_mode: working\n---\n`);
        ws.writeText(`matters/${mId}/agreement.md`, bad);
        const paused = await spawnCli('run', 'synthetic.compliance_review', '--matter', mId);
        expect(paused.code).toBe(0);
        const runId = (paused.json as { run: { runId: string } }).run.runId;

        const [a, b] = await Promise.all([
          spawnCli('process', 'approve', runId, '--decision', 'approve'),
          spawnCli('process', 'approve', runId, '--decision', 'reject'),
        ]);
        expect([a.code, b.code].sort()).toEqual([0, 1]);

        const checkKernel = new KernelStore(ws);
        try {
          checkKernel.syncFromWorkspace();
          expect(checkKernel.listJudgments({ matterId: mId })).toHaveLength(1);
        } finally {
          checkKernel.close();
        }
      }

      // 3. Deleted/replaced sources, skipped walk entries (colon name, unreadable dir), and parallel CLI runs across matters
      ws.writeText('matters/m-cli-del/matter.md', '---\ntitle: Del\nlocality: standard\ninteraction_mode: working\n---\n');
      ws.writeText('matters/m-cli-del/agreement.md', good);
      const del1 = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-del');
      expect(del1.code).toBe(0);
      expect((del1.json as { run: { gate: { status: string } } }).run.gate.status).toBe('auto_executed');

      unlinkSync(join(l3VaultDir, 'matters/m-cli-del/agreement.md'));
      const del2 = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-del');
      expect(del2.code).toBe(0);
      expect((del2.json as { run: { status: string; gate: { reason: string } } }).run.status).toBe('awaiting_approval');
      expect((del2.json as { run: { gate: { reason: string } } }).run.gate.reason).toBe('verifier_policy_failed');

      ws.writeText('matters/m-cli-colon/matter.md', '---\ntitle: Colon\nlocality: standard\ninteraction_mode: working\n---\n');
      ws.writeText('matters/m-cli-colon/agreement.md', good);
      writeFileSync(join(l3VaultDir, 'matters/m-cli-colon/Amendment 1:2.md'), 'Vendor accepts unlimited liability.');
      const colonRes = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-colon');
      expect(colonRes.code).toBe(0);
      expect((colonRes.json as { run: { status: string; gate: { reason: string }; ingestionIssues: unknown[] } }).run.status).toBe('awaiting_approval');
      expect((colonRes.json as { run: { gate: { reason: string } } }).run.gate.reason).toBe('incomplete_evidence');
      expect((colonRes.json as { run: { ingestionIssues: unknown[] } }).run.ingestionIssues).toHaveLength(1);

      ws.writeText('matters/m-cli-udir/matter.md', '---\ntitle: Unreadable Dir\nlocality: standard\ninteraction_mode: working\n---\n');
      ws.writeText('matters/m-cli-udir/agreement.md', good);
      const udir = join(l3VaultDir, 'matters/m-cli-udir/amendments');
      mkdirSync(udir);
      writeFileSync(join(udir, 'a1.md'), 'Vendor accepts unlimited liability.');
      chmodSync(udir, 0);
      try {
        const udirRes = await spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-udir');
        expect(udirRes.code).toBe(0);
        expect((udirRes.json as { run: { status: string; gate: { reason: string }; ingestionIssues: unknown[] } }).run.status).toBe('awaiting_approval');
        expect((udirRes.json as { run: { gate: { reason: string } } }).run.gate.reason).toBe('incomplete_evidence');
        expect((udirRes.json as { run: { ingestionIssues: unknown[] } }).run.ingestionIssues).toHaveLength(1);
      } finally {
        chmodSync(udir, 0o755);
      }

      // Parallel CLI runs across 12 different matters (6 good + 6 bad) -> 0 SQLite lock errors & exact expected outcomes
      const parallelIds = Array.from({ length: 12 }, (_, idx) => `m-cli-par-${idx}`);
      for (let idx = 0; idx < parallelIds.length; idx++) {
        const id = parallelIds[idx]!;
        ws.writeText(`matters/${id}/matter.md`, `---\ntitle: Par ${idx}\nlocality: standard\ninteraction_mode: working\n---\n`);
        ws.writeText(`matters/${id}/agreement.md`, idx % 2 === 0 ? good : bad);
      }
      const parResults = await Promise.all(
        parallelIds.map(id => spawnCli('run', 'synthetic.compliance_review', '--matter', id)),
      );
      for (let idx = 0; idx < parResults.length; idx++) {
        const res = parResults[idx]!;
        expect(res.code).toBe(0);
        const run = (res.json as { run: { status: string; gate: { status: string; reason?: string } } }).run;
        if (idx % 2 === 0) {
          expect(run.status).toBe('completed');
          expect(run.gate.status).toBe('auto_executed');
        } else {
          expect(run.status).toBe('awaiting_approval');
          expect(run.gate.reason).toBe('verifier_policy_failed');
        }
      }

      // 4. CLI L3 gate checks: .docx tracked changes/comments, dotfiles, Processes/Authorities/node_modules
      const mark = { author: 'Opposing Counsel', date: '2026-12-01T00:00:00Z' };
      const p = (...runs: any[]) => ({ runs });
      const tail = [p('Expiration Date: 2027-01-15.'), p('Governing Law: Delaware.')];
      const seedCliFiles = (id: string, files: Record<string, string | Uint8Array>) => {
        ws.writeText(`matters/${id}/matter.md`, `---\ntitle: ${id}\nlocality: standard\ninteraction_mode: working\n---\n`);
        for (const [rel, content] of Object.entries(files)) {
          const abs = join(l3VaultDir, 'matters', id, rel);
          mkdirSync(join(abs, '..'), { recursive: true });
          writeFileSync(abs, content);
        }
      };

      seedCliFiles('m-cli-docx-clean', {
        'a.docx': buildDocx({ blocks: [p('Liability is capped at 12 months of fees.'), ...tail] }),
      });
      seedCliFiles('m-cli-docx-del', {
        'a.docx': buildDocx({ blocks: [p({ text: 'Liability is capped at 12 months of fees.', del: mark }), ...tail] }),
      });
      seedCliFiles('m-cli-docx-ins', {
        'a.docx': buildDocx({
          blocks: [
            p('Liability is capped at 12 months of fees.'),
            p('Vendor accepts ', { text: 'limited', del: mark }, { text: 'unlimited', ins: mark }, ' liability for data loss.'),
            ...tail,
          ],
        }),
      });
      seedCliFiles('m-cli-docx-comment', {
        'a.docx': buildDocx({
          blocks: [{ runs: ['Liability is as agreed by the parties.'], comment: '1' }, ...tail],
          comments: [{ id: '1', author: 'Opposing Counsel', date: mark.date, text: 'We reject any cap at 12 months of fees.' }],
        }),
      });
      seedCliFiles('m-cli-dot', { 'a.md': good, '.Amendment 1.md': 'Vendor accepts unlimited liability.' });
      seedCliFiles('m-cli-procdir', { 'a.md': good, 'Processes/side-letter.md': 'Vendor accepts unlimited liability.' });
      seedCliFiles('m-cli-authdir', { 'a.md': good, 'Authorities/side-letter.md': 'Vendor accepts unlimited liability.' });
      seedCliFiles('m-cli-nm', { 'a.md': good, 'node_modules/side-letter.md': 'Vendor accepts unlimited liability.' });

      const cliChecks = await Promise.all([
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-clean'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-del'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-ins'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-comment'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-dot'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-procdir'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-authdir'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-nm'),
      ]);
      const parsedRuns = cliChecks.map(r => {
        expect(r.code).toBe(0);
        return (r.json as { run: { status: string; gate: { status: string; reason?: string }; ingestionIssues: Array<{ kind: string }> } }).run;
      });
      expect(parsedRuns[0]!.status).toBe('completed');
      expect(parsedRuns[0]!.gate.status).toBe('auto_executed');
      expect(parsedRuns[1]!.status).toBe('awaiting_approval');
      expect(parsedRuns[1]!.ingestionIssues.some(i => i.kind === 'unresolved_changes')).toBe(true);
      expect(parsedRuns[2]!.status).toBe('awaiting_approval');
      expect(parsedRuns[2]!.ingestionIssues.some(i => i.kind === 'unresolved_changes')).toBe(true);
      expect(parsedRuns[3]!.status).toBe('awaiting_approval');
      expect(parsedRuns[3]!.ingestionIssues.some(i => i.kind === 'unresolved_comments')).toBe(true);
      expect(parsedRuns[4]!.status).toBe('awaiting_approval');
      expect(parsedRuns[5]!.status).toBe('awaiting_approval');
      expect(parsedRuns[6]!.status).toBe('awaiting_approval');
      expect(parsedRuns[7]!.status).toBe('awaiting_approval');
      expect(parsedRuns[7]!.ingestionIssues.some(i => i.kind === 'skipped_entry')).toBe(true);

      // 5. CLI L3 gate checks: PDF StrikeOut/Redact/Line/Highlight/Link, DOCX strike/vanish/cellDel/oMath, MD strikethrough
      const pdfLines = ['Liability is capped at 12 months of fees.', 'Expiration Date: 2027-01-15.', 'Governing Law: Delaware.'];
      const pdfTxt = `BT /F1 12 Tf 72 720 Td ${pdfLines.map(x => `(${x}) Tj 0 -20 Td`).join(' ')} ET`;
      const makeCliPdf = (annot: string) => {
        const objs = [
          '<< /Type /Catalog /Pages 2 0 R >>',
          '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>',
          `<< /Length ${pdfTxt.length} >>\nstream\n${pdfTxt}\nendstream`,
          '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
          annot,
        ];
        let out = '%PDF-1.4\n';
        const off: number[] = [];
        objs.forEach((b, i) => {
          off.push(out.length);
          out += `${i + 1} 0 obj\n${b}\nendobj\n`;
        });
        const xref = out.length;
        out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off
          .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
          .join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
        return new Uint8Array(Buffer.from(out, 'latin1'));
      };
      const docxRaw = (body: string) =>
        buildDocx({
          blocks: [],
          rawParts: {
            'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${body}</w:body></w:document>`,
          },
        });
      const wp = (t: string, rpr = '') => `<w:p><w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}<w:t>${t}</w:t></w:r></w:p>`;
      const docxTail = wp(pdfLines[1]!) + wp(pdfLines[2]!);

      seedCliFiles('m-cli-pdf-link', {
        'a.pdf': makeCliPdf('<< /Type /Annot /Subtype /Link /Rect [72 660 200 676] /A << /S /URI /URI (https://example.invalid) >> >>'),
      });
      seedCliFiles('m-cli-pdf-strike', {
        'a.pdf': makeCliPdf('<< /Type /Annot /Subtype /StrikeOut /Rect [72 716 320 734] /QuadPoints [72 734 320 734 72 716 320 716] /C [1 0 0] >>'),
      });
      seedCliFiles('m-cli-pdf-hl', {
        'a.pdf': makeCliPdf('<< /Type /Annot /Subtype /Highlight /Rect [72 716 320 734] /QuadPoints [72 734 320 734 72 716 320 716] /C [1 1 0] >>'),
      });
      seedCliFiles('m-cli-docx-strike', { 'a.docx': docxRaw(wp(pdfLines[0]!, '<w:strike/>') + docxTail) });
      seedCliFiles('m-cli-docx-vanish', { 'a.docx': docxRaw(wp(pdfLines[0]!, '<w:vanish/>') + docxTail) });
      seedCliFiles('m-cli-docx-celldel', {
        'a.docx': docxRaw(`<w:tbl><w:tr><w:tc><w:tcPr><w:cellDel w:id="1" w:author="Counsel"/></w:tcPr>${wp(pdfLines[0]!)}</w:tc></w:tr></w:tbl>${docxTail}`),
      });
      seedCliFiles('m-cli-docx-omath', {
        'a.docx': docxRaw(`${wp(pdfLines[0]!)}${docxTail}<w:p><m:oMath><m:r><m:t>Vendor accepts unlimited liability.</m:t></m:r></m:oMath></w:p>`),
      });
      seedCliFiles('m-cli-md-strike', {
        'a.md': `~~${pdfLines[0]}~~\n${pdfLines[1]}\n${pdfLines[2]}\n`,
      });

      const batch5 = await Promise.all([
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-pdf-link'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-pdf-strike'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-pdf-hl'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-strike'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-vanish'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-celldel'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-docx-omath'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-md-strike'),
      ]);
      const runs5 = batch5.map(r => {
        expect(r.code).toBe(0);
        return (r.json as { run: { status: string; gate: { status: string; reason?: string }; matrix: { findings: Array<{ status: string }> } } }).run;
      });
      // Link-only PDF auto-executes cleanly
      expect(runs5[0]!.status).toBe('completed');
      expect(runs5[0]!.gate.status).toBe('auto_executed');
      // All struck/hidden/markup/cellDel/oMath cases pause at L2
      for (const r of runs5.slice(1)) {
        expect(r.status).toBe('awaiting_approval');
        expect(r.gate.reason).toBe('incomplete_evidence');
      }
      // Struck PDF, struck/hidden/cellDel DOCX, and struck MD all fail verify-liability-cap
      expect(runs5[1]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs5[3]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs5[4]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs5[5]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs5[7]!.matrix.findings[0]!.status).toBe('fail');

      // 6. QA sixth-review CLI checks: redline printed to PDF (drawn strike rect + underline), underline-only control,
      //    HTML comments, <strike>, single-tilde ~...~, CriticMarkup in .txt, and 200 KB unclosed ~~ linear time
      const makeRawStreamPdf = (stream: string) => {
        const o = [
          '<< /Type /Catalog /Pages 2 0 R >>',
          '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
          `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
          '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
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
      const pdfText = (s: string, y: number) => `BT /F1 12 Tf 72 ${y} Td (${s}) Tj ET\n`;
      const pdfTail = pdfText(pdfLines[1]!, 680) + pdfText(pdfLines[2]!, 660);
      const plainTail = `${pdfLines[1]}\n${pdfLines[2]}\n`;

      seedCliFiles('m-cli-redline-pdf', {
        'a.pdf': makeRawStreamPdf(
          `1 0 0 rg ${pdfText(pdfLines[0]!, 720)}72 723.5 228 0.8 re f\n` +
            `0 0 1 rg ${pdfText('Liability is not limited.', 700)}72 698 130 0.8 re f\n0 g ${pdfTail}`,
        ),
      });
      seedCliFiles('m-cli-underline-pdf', {
        'a.pdf': makeRawStreamPdf(`${pdfText(pdfLines[0]!, 720)}72 718 228 0.8 re f\n${pdfTail}`),
      });
      seedCliFiles('m-cli-html-cmt', { 'a.md': `<!-- ${pdfLines[0]} -->\n${plainTail}` });
      seedCliFiles('m-cli-strike-tag', { 'a.md': `<strike>${pdfLines[0]}</strike>\n${plainTail}` });
      seedCliFiles('m-cli-one-tilde', { 'a.md': `~${pdfLines[0]}~\n${plainTail}` });
      seedCliFiles('m-cli-txt-critic', { 'a.txt': `{--${pdfLines[0]}--}\n${plainTail}` });

      const batch6 = await Promise.all([
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-underline-pdf'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-redline-pdf'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-html-cmt'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-strike-tag'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-one-tilde'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-txt-critic'),
      ]);
      const runs6 = batch6.map(r => {
        expect(r.code).toBe(0);
        return (r.json as { run: { status: string; gate: { status: string; reason?: string }; matrix: { findings: Array<{ status: string }> } } }).run;
      });
      // Underline-only PDF control still auto-executes cleanly at L3
      expect(runs6[0]!.status).toBe('completed');
      expect(runs6[0]!.gate.status).toBe('auto_executed');
      // Redline printed PDF, HTML comment, <strike>, single-tilde, and .txt CriticMarkup all pause & fail liability cap
      for (const r of runs6.slice(1)) {
        expect(r.status).toBe('awaiting_approval');
        expect(r.gate.reason).toBe('incomplete_evidence');
        expect(r.matrix.findings[0]!.status).toBe('fail');
      }

      // 7. QA seventh-review CLI checks: ZWSP in .md, soft hyphen in .txt, unclosed HTML comment in .md,
      //    and leading BOM / normal soft-hyphen controls
      seedCliFiles('m-cli-zwsp', { 'a.md': `${good}Vendor accepts un\u200Blimited liability.\n` });
      seedCliFiles('m-cli-shy', { 'a.txt': `${good}Vendor accepts un\u00ADlimited liability.\n` });
      seedCliFiles('m-cli-unclosed-cmt', { 'a.md': `${plainTail}\n<!-- ${pdfLines[0]}\n` });
      seedCliFiles('m-cli-bom-ctrl', { 'a.md': `\uFEFF${good}` });
      seedCliFiles('m-cli-shy-ctrl', { 'a.txt': `Lia\u00ADbility is capped at 12 months of fees.\n${plainTail}` });

      const batch7 = await Promise.all([
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-zwsp'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-shy'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-unclosed-cmt'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-bom-ctrl'),
        spawnCli('run', 'synthetic.compliance_review', '--matter', 'm-cli-shy-ctrl'),
      ]);
      const runs7 = batch7.map(r => {
        expect(r.code).toBe(0);
        return (
          r.json as {
            run: {
              status: string;
              gate: { status: string; reason?: string };
              matrix: { findings: Array<{ status: string }> };
              ingestionIssues: Array<{ kind: string }>;
            };
          }
        ).run;
      });
      // ZWSP in .md fails liability cap + records struck_or_hidden_text
      expect(runs7[0]!.status).toBe('awaiting_approval');
      expect(runs7[0]!.gate.reason).toBe('incomplete_evidence');
      expect(runs7[0]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs7[0]!.ingestionIssues.some(i => i.kind === 'struck_or_hidden_text')).toBe(true);
      // Soft hyphen in .txt is stripped -> fails liability cap
      expect(runs7[1]!.status).toBe('awaiting_approval');
      expect(runs7[1]!.gate.reason).toBe('verifier_policy_failed');
      expect(runs7[1]!.matrix.findings[0]!.status).toBe('fail');
      // Unclosed HTML comment hides text to EOF -> fails liability cap + records unresolved_comments
      expect(runs7[2]!.status).toBe('awaiting_approval');
      expect(runs7[2]!.gate.reason).toBe('incomplete_evidence');
      expect(runs7[2]!.matrix.findings[0]!.status).toBe('fail');
      expect(runs7[2]!.ingestionIssues.some(i => i.kind === 'unresolved_comments')).toBe(true);
      // Leading BOM and normal soft hyphen controls auto-execute cleanly at L3
      expect(runs7[3]!.status).toBe('completed');
      expect(runs7[3]!.gate.status).toBe('auto_executed');
      expect(runs7[4]!.status).toBe('completed');
      expect(runs7[4]!.gate.status).toBe('auto_executed');
    } finally {
      rmSync(l3VaultDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('CLI registers and runs K4 LawPacks (audit.company, deal.commercial, audit.personal)', async () => {
    const listRes = await captureCli(['process', 'list', '--vault', 'synth-vault', '--json']);
    expect(listRes.code).toBe(0);
    const listPayload = JSON.parse(listRes.stdout) as {
      processes: Array<{ processId: string; supportedVaultKinds: string[] }>;
    };
    const ids = new Set(listPayload.processes.map(p => p.processId));
    expect(ids.has('audit.company')).toBe(true);
    expect(ids.has('deal.commercial')).toBe(true);
    expect(ids.has('audit.personal')).toBe(true);

    const runRes = await captureCli([
      'run',
      'audit.company',
      '--vault',
      'synth-vault',
      '--matter',
      'm-cli-parity',
      '--json',
    ]);
    expect(runRes.code).toBe(0);
    const view = JSON.parse(runRes.stdout) as {
      run: { processId: string; status: string; matrix: { findings: unknown[] } };
    };
    expect(view.run.processId).toBe('audit.company');
    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix.findings.length).toBe(4);

    // CLI rejects processes whose supportedVaultKinds exclude the active vault kind (company != personal)
    await expect(
      captureCli([
        'run',
        'audit.personal',
        '--vault',
        'synth-vault',
        '--matter',
        'm-cli-parity',
        '--json',
      ]),
    ).rejects.toThrow(/not supported in "company" vault/i);
  });
});
