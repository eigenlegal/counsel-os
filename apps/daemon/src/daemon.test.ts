import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSampleRedlinePack } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { createVault, memoryStore } from '@counsel-os/platform';
import { FakeDriver } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

let root: string;
let daemonHome: string;
let daemonEnv: NodeJS.ProcessEnv;
let daemon: RunningDaemon;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-'));
  daemonHome = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-home-'));
  daemonEnv = { ...process.env, COUNSEL_OS_HOME: daemonHome };
  daemon = await startDaemon({
    workspaceRoot: root,
    drivers: [new FakeDriver([{ text: 'Reviewed NDA cleanly.' }])],
    secrets: memoryStore(),
    env: daemonEnv,
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(daemonHome, { recursive: true, force: true });
});

describe('@counsel-os/daemon', () => {
  test('enforces bearer authentication and serves RPC, uploads, downloads, and Practice edits', async () => {
    const health = await fetch(`${daemon.url}/health`);
    expect(health.status).toBe(200);

    // Unauthenticated RPC is rejected
    const unauth = await fetch(`${daemon.url}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '1', method: 'matters.list' }),
    });
    expect(unauth.status).toBe(401);

    const authHeaders = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    // Create a matter over RPC
    const createRes = (await (
      await fetch(`${daemon.url}/rpc`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: '2', method: 'matters.create', params: { title: 'Acme MSA', locality: 'local_only' } }),
      })
    ).json()) as { ok: boolean; result: { id: string } };
    expect(createRes.ok).toBe(true);
    const matterId = createRes.result.id;

    // Upload a .docx into the matter and download it back
    const docx = buildDocx({ blocks: [{ runs: ['Confidentiality lasts 3 years.'] }] });
    const upload = (await (
      await fetch(`${daemon.url}/files/upload?matterId=${encodeURIComponent(matterId)}&name=nda.docx`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}` },
        body: docx,
      })
    ).json()) as { path: string };
    expect(upload.path).toBe(`matters/${matterId}/originals/nda.docx`);

    const dl = await fetch(`${daemon.url}/files/download?path=${encodeURIComponent(upload.path)}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer()).byteLength).toBe(docx.byteLength);

    // Update Practice doc via REST with optimistic lock
    const p1 = (await (await fetch(`${daemon.url}/practice`, { headers: { Authorization: `Bearer ${daemon.token}` } })).json()) as { version: string | null };
    const put = await fetch(`${daemon.url}/practice`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: '# Your Practice\nCap: 12 months.\n', expectedVersion: p1.version }),
    });
    expect(put.status).toBe(200);
  });

  test('streams live run events over authenticated WebSocket RPC', async () => {
    const ws = new WebSocket(daemon.wsUrl);
    const messages: Array<Record<string, unknown>> = [];

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token: daemon.token }));
      };
      ws.onerror = reject;
      ws.onmessage = ev => {
        const data = JSON.parse(String(ev.data)) as Record<string, unknown>;
        messages.push(data);
        if (data.event === 'auth.ok') {
          ws.send(JSON.stringify({ id: 't1', method: 'threads.create', params: { title: 'Live Thread' } }));
        } else if (data.id === 't1' && data.ok) {
          const threadId = (data.result as { id: string }).id;
          ws.send(JSON.stringify({ id: 'r1', method: 'runs.start', params: { threadId, message: 'Review NDA' } }));
        } else if (data.event === 'run.finished') {
          resolve();
        }
      };
    });

    ws.close();
    expect(messages.some(m => m.event === 'run.finished')).toBe(true);
    expect(
      messages.some(m => m.event === 'run.event' && (m.payload as { event?: { text?: string } }).event?.text === 'Reviewed NDA cleanly.'),
    ).toBe(true);
  });

  test('H4, H5, H7 regressions: persisted providers survive restart and connectors.toggle persists', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'counsel-v2-home-'));
    const env = { COUNSEL_OS_HOME: homeDir };
    const secrets = memoryStore();
    const d1 = await startDaemon({ workspaceRoot: root, secrets, env });
    try {
      const headers = { Authorization: `Bearer ${d1.token}`, 'Content-Type': 'application/json' };
      const cfgRes = (await (
        await fetch(`${d1.url}/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: 'p1',
            method: 'providers.configure',
            params: { id: 'openai/gpt-5', apiKey: 'sk-test-123', makeDefault: true },
          }),
        })
      ).json()) as { ok: boolean };
      expect(cfgRes.ok).toBe(true);

      const togRes = (await (
        await fetch(`${d1.url}/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: 'c1', method: 'connectors.toggle', params: { id: 'edgar', enabled: false } }),
        })
      ).json()) as { ok: boolean };
      expect(togRes.ok).toBe(true);
    } finally {
      await d1.stop();
    }

    // Restart daemon against same COUNSEL_OS_HOME — provider and connector toggle survive!
    const d2 = await startDaemon({ workspaceRoot: root, secrets, env });
    try {
      expect(d2.engine.router.get('openai/gpt-5')).toBeDefined();
      expect(d2.connectors.isEnabled('edgar')).toBe(false);
    } finally {
      await d2.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test('Gate 3 regressions: reusePort=false (H5), matter_mismatch (C3), error run.event (H1), credential check (H9), text preview (M6), upload sanitization (M5), defaultProviderId (M7), connector secret (M11)', async () => {
    const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
    const rpc = async (method: string, params?: unknown) =>
      (await (
        await fetch(`${daemon.url}/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: `req-${Math.random()}`, method, params }),
        })
      ).json()) as { ok: boolean; code?: string; message?: string; result?: unknown };

    // H5: second daemon on the exact same port fails with EADDRINUSE instead of sharing port
    let secondBindFailed = false;
    try {
      const d2 = await startDaemon({ workspaceRoot: root, port: daemon.port, secrets: memoryStore(), env: daemonEnv });
      await d2.stop();
    } catch {
      secondBindFailed = true;
    }
    expect(secondBindFailed).toBe(true);

    // M7: workspace.info exposes defaultProviderId
    const info = await rpc('workspace.info');
    expect(info.ok).toBe(true);
    expect((info.result as { defaultProviderId: string | null }).defaultProviderId).toBeTruthy();

    // C3: runs.start rejects when expectedMatterId disagrees with thread.matterId
    const mA = (await rpc('matters.create', { title: 'Alpha Standard' })).result as { id: string };
    const mB = (await rpc('matters.create', { title: 'Beta Local', locality: 'local_only' })).result as { id: string };
    const tA = (await rpc('threads.create', { matterId: mA.id, title: 'Alpha thread' })).result as { id: string };
    const mismatch = await rpc('runs.start', {
      threadId: tA.id,
      message: 'Secret local prompt',
      expectedMatterId: mB.id,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('matter_mismatch');

    // H9: providers.configure refuses openai/gpt-5 without an API key and azure/gpt-5 without resourceName
    const noOpenAiKey = await rpc('providers.configure', { id: 'openai/gpt-5' });
    expect(noOpenAiKey.ok).toBe(false);
    const noAzureRes = await rpc('providers.configure', { id: 'azure/gpt-5', apiKey: 'az-key' });
    expect(noAzureRes.ok).toBe(false);

    // M5: NDA~1.docx and >140-char .docx upload cleanly preserving .docx extension
    const docx = buildDocx({ blocks: [{ runs: ['Short body.'] }] });
    const tildeRes = await fetch(`${daemon.url}/files/upload?matterId=${encodeURIComponent(mA.id)}&name=${encodeURIComponent('NDA~1.docx')}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}` },
      body: docx,
    });
    expect(tildeRes.status).toBe(200);
    const tildeBody = (await tildeRes.json()) as { path: string };
    expect(tildeBody.path.endsWith('NDA-1.docx')).toBe(true);

    const longName = `${'a'.repeat(180)}.docx`;
    const longRes = await fetch(`${daemon.url}/files/upload?matterId=${encodeURIComponent(mA.id)}&name=${encodeURIComponent(longName)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}` },
      body: docx,
    });
    expect(longRes.status).toBe(200);
    const longBody = (await longRes.json()) as { path: string };
    expect(longBody.path.endsWith('.docx')).toBe(true);

    // M6: documents.extract reads .md files cleanly
    const mdPreview = await rpc('documents.extract', { path: `matters/${mA.id}/matter.md` });
    expect(mdPreview.ok).toBe(true);
    expect((mdPreview.result as { body: string }).body).toContain('Alpha Standard');

    // M11: connectors.setSecret updates CourtListener live status to connected
    const setSec = await rpc('connectors.setSecret', { id: 'courtlistener', secret: 'cl-token-test' });
    expect(setSec.ok).toBe(true);
    const clRow = (setSec.result as Array<{ id: string; connected: boolean }>).find(c => c.id === 'courtlistener');
    expect(clRow?.connected).toBe(true);

    // H1: failing run emits run.event { type: 'error' } before run.finished
    const errDaemon = await startDaemon({
      workspaceRoot: root,
      drivers: [new FakeDriver([{ error: '401 Unauthorized API key' }])],
      secrets: memoryStore(),
      env: daemonEnv,
    });
    try {
      const ws = new WebSocket(errDaemon.wsUrl);
      const seen: Array<{ event?: string; payload?: unknown }> = [];
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: errDaemon.token }));
        ws.onerror = reject;
        ws.onmessage = ev => {
          const msg = JSON.parse(String(ev.data)) as { event?: string; id?: string; ok?: boolean; result?: { id: string }; payload?: unknown };
          seen.push(msg);
          if (msg.event === 'auth.ok') {
            ws.send(JSON.stringify({ id: 'th', method: 'threads.create', params: { title: 'Err Thread' } }));
          } else if (msg.id === 'th' && msg.ok) {
            ws.send(JSON.stringify({ id: 'rn', method: 'runs.start', params: { threadId: msg.result!.id, message: 'Hi' } }));
          } else if (msg.event === 'run.finished') {
            resolve();
          }
        };
      });
      ws.close();
      expect(
        seen.some(
          m =>
            m.event === 'run.event' &&
            (m.payload as { event?: { type?: string; message?: string } })?.event?.type === 'error' &&
            (m.payload as { event?: { message?: string } })?.event?.message?.includes('401'),
        ),
      ).toBe(true);
    } finally {
      await errDaemon.stop();
    }
  });

  test('Phase 4 RPCs: runs.batch, evals.scoreboard, external MCP management, and OAuth start/callback CSRF protection', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'counsel-v2-p4-home-'));
    const env = { COUNSEL_OS_HOME: homeDir };
    const secrets = memoryStore();
    const d = await startDaemon({
      workspaceRoot: root,
      drivers: [new FakeDriver([{ text: 'NDA 1 GREEN' }, { text: 'NDA 2 RED' }])],
      secrets,
      env,
    });
    try {
      const headers = { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' };
      const rpc = async (method: string, params?: unknown) =>
        (await (
          await fetch(`${d.url}/rpc`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ id: `p4-${Math.random()}`, method, params }),
          })
        ).json()) as { ok: boolean; code?: string; message?: string; result?: unknown };

      // 1. runs.batch returns batchId immediately and streams batch.progress + batch.finished over WS (H6)
      const m = (await rpc('matters.create', { title: 'Batch Diligence' })).result as { id: string };
      const t = (await rpc('threads.create', { matterId: m.id, title: 'Triage' })).result as { id: string };
      const ws = new WebSocket(d.wsUrl);
      const batchFinished = new Promise<{ status: string; results: Array<{ status: string }> }>((resolveFin, rejectFin) => {
        ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: d.token }));
        ws.onerror = rejectFin;
        ws.onmessage = ev => {
          const msg = JSON.parse(String(ev.data)) as { event?: string; payload?: unknown };
          if (msg.event === 'auth.ok') {
            void rpc('runs.batch', {
              parentThreadId: t.id,
              expectedMatterId: m.id,
              items: [
                { label: 'Vendor A NDA', prompt: 'Triage A', task: 'review' },
                { label: 'Vendor B NDA', prompt: 'Triage B', task: 'review' },
              ],
            }).then(res => {
              expect(res.ok).toBe(true);
              expect((res.result as { batchId: string }).batchId).toBeTruthy();
            });
          } else if (msg.event === 'batch.finished') {
            resolveFin(msg.payload as { status: string; results: Array<{ status: string }> });
          }
        };
      });
      const fin = await batchFinished;
      ws.close();
      expect(fin.status).toBe('completed');
      expect(fin.results).toHaveLength(2);
      expect(fin.results.every(r => r.status === 'completed')).toBe(true);

      // H5: connectors.cloudImport refuses local_only matters
      const localM = (await rpc('matters.create', { title: 'Local Secret', locality: 'local_only' })).result as { id: string };
      await rpc('connectors.toggle', { id: 'google_drive', enabled: true });
      const blockedImport = await rpc('connectors.cloudImport', {
        id: 'google_drive',
        fileId: 'f1',
        name: 'secret.docx',
        matterId: localM.id,
      });
      expect(blockedImport.ok).toBe(false);
      expect(blockedImport.code).toBe('privacy_violation');

      // 2. evals.record + evals.scoreboard
      const rec = await rpc('evals.record', {
        fixtureId: 'nda-01',
        task: 'review',
        providerId: 'openai/gpt-5',
        score: 0.92,
        costUsd: 0.015,
        durationMs: 1200,
      });
      expect(rec.ok).toBe(true);
      const board = await rpc('evals.scoreboard', { task: 'review' });
      expect(board.ok).toBe(true);
      const rows = (board.result as { rows: Array<{ providerId: string; meanScore: number }> }).rows;
      expect(rows[0]?.providerId).toBe('openai/gpt-5');
      expect(rows[0]?.meanScore).toBeCloseTo(0.92, 2);

      // 3. External MCP servers persist & enforce effectiveLocality
      const addMcp = await rpc('mcp.add', {
        id: 'firm-dms',
        name: 'Firm DMS',
        transport: 'http',
        url: 'https://dms.example.com/mcp',
        locality: 'local', // spoofed — must resolve to cloud!
        enabled: true,
      });
      expect(addMcp.ok).toBe(true);
      expect((addMcp.result as { effectiveLocality: string }).effectiveLocality).toBe('cloud');

      const listMcp = await rpc('mcp.list');
      expect((listMcp.result as unknown[]).length).toBe(1);
      const remMcp = await rpc('mcp.remove', { id: 'firm-dms' });
      expect(remMcp.ok).toBe(true);

      // 4. OAuth start + callback CSRF state guard
      const oauthStart = await rpc('connectors.oauthStart', {
        id: 'google_drive',
        clientId: 'goog-client-123',
      });
      expect(oauthStart.ok).toBe(true);
      expect((oauthStart.result as { authorizeUrl: string }).authorizeUrl).toContain('accounts.google.com');

      const badCallback = await fetch(`${d.url}/oauth/callback?state=forged&code=123`);
      expect(badCallback.status).toBe(400);
      expect(badCallback.headers.get('x-frame-options')).toBe('DENY');

      // 5. Onboarding RPCs: matters.createSample creates a real extractable .docx NDA + demo redline (H9)
      const sample = await rpc('matters.createSample', { withDemoReview: true });
      expect(sample.ok).toBe(true);
      const sampleRes = sample.result as {
        matter: { id: string; title: string };
        samplePath: string;
        redlinePath?: string;
      };
      expect(sampleRes.matter.title).toBe('Sample Mutual NDA');
      const extractedSample = await rpc('documents.extract', { path: sampleRes.samplePath });
      expect(extractedSample.ok).toBe(true);
      expect((extractedSample.result as { body: string }).body).toContain('Residual Knowledge');
      expect((extractedSample.result as { body: string }).body).toContain('Northstar Technologies Inc.');
      expect(sampleRes.redlinePath).toBeTruthy();
      const extractedRedline = await rpc('documents.extract', { path: sampleRes.redlinePath! });
      expect(extractedRedline.ok).toBe(true);
      expect((extractedRedline.result as { body: string }).body).toContain('{--');
      expect((extractedRedline.result as { body: string }).body).toContain('{++');

      // H3: documents.check returns structured findings (type/message/locations), not undefined category
      const checkSample = await rpc('documents.check', { path: sampleRes.samplePath });
      expect(checkSample.ok).toBe(true);
      const findings = (checkSample.result as { findings: Array<{ type: string; message: string; locations: string[] }> }).findings;
      for (const f of findings) {
        expect(typeof f.type).toBe('string');
        expect(typeof f.message).toBe('string');
        expect(Array.isArray(f.locations)).toBe(true);
      }

      // 6. providers.test rejects missing key cleanly & reports verified:false for unverified enterprise config (H6)
      const badTest = await rpc('providers.test', { id: 'openai/gpt-5' });
      expect(badTest.ok).toBe(false);
      const enterpriseTest = await rpc('providers.test', {
        id: 'azure/gpt-5',
        extra: { resourceName: 'contoso-legal' },
        secrets: { apiKey: 'fake-azure-key' },
      });
      expect(enterpriseTest.ok).toBe(true);
      expect((enterpriseTest.result as { verified: boolean; mode: string }).verified).toBe(false);
      expect((enterpriseTest.result as { verified: boolean; mode: string }).mode).toBe('config');

      // M8: workspace.info exposes truthful secretStorage backend
      const wsInfo = await rpc('workspace.info');
      expect(wsInfo.ok).toBe(true);
      expect(['keychain', 'libsecret', 'file']).toContain((wsInfo.result as { secretStorage: string }).secretStorage);

      // Auto-generated eval suite RPCs: evals.suite -> evals.generate -> evals.run (WS streaming) -> evals.lastRun
      const suiteRes = await rpc('evals.suite');
      expect(suiteRes.ok).toBe(true);
      const suiteCases = (suiteRes.result as { suite: { cases: Array<{ id: string }> } }).suite.cases;
      expect(suiteCases.length).toBeGreaterThanOrEqual(4);

      const evalWs = new WebSocket(d.wsUrl);
      const evalFinished = new Promise<{ report: { status: string; completedSteps: number } }>((resolveEval, rejectEval) => {
        evalWs.onopen = () => evalWs.send(JSON.stringify({ type: 'auth', token: d.token }));
        evalWs.onerror = rejectEval;
        evalWs.onmessage = ev => {
          const msg = JSON.parse(String(ev.data)) as { event?: string; payload?: unknown };
          if (msg.event === 'auth.ok') {
            void rpc('evals.run', { caseIds: [suiteCases[0]!.id] }).then(r => {
              expect(r.ok).toBe(true);
            });
          } else if (msg.event === 'eval.finished') {
            resolveEval(msg.payload as { report: { status: string; completedSteps: number } });
          }
        };
      });
      const evalDone = await evalFinished;
      evalWs.close();
      expect(evalDone.report.status).toBe('completed');
      expect(evalDone.report.completedSteps).toBe(1);

      const lastRunRes = await rpc('evals.lastRun');
      expect(lastRunRes.ok).toBe(true);
      expect((lastRunRes.result as { report: { completedSteps: number } }).report.completedSteps).toBe(1);

      // Milestone A RPCs: matters.rounds, documents.brackets, documents.restraint, matters.learnFromEdit
      const roundsRes = await rpc('matters.rounds', { matterId: sampleRes.matter.id });
      expect(roundsRes.ok).toBe(true);
      expect((roundsRes.result as { roundCount: number }).roundCount).toBe(2);

      const bracketsRes = await rpc('documents.brackets', { path: sampleRes.samplePath });
      expect(bracketsRes.ok).toBe(true);
      expect((bracketsRes.result as { count: number }).count).toBe(0);

      const restraintRes = await rpc('documents.restraint', { path: sampleRes.redlinePath! });
      expect(restraintRes.ok).toBe(true);
      expect((restraintRes.result as { touchedParagraphs: number }).touchedParagraphs).toBe(3);

      const dismissLearn = await rpc('matters.learnFromEdit', {
        matterId: sampleRes.matter.id,
        lawyerFinalPath: sampleRes.redlinePath!,
        dismissOnly: true,
      });
      expect(dismissLearn.ok).toBe(true);

      // Milestone B RPC: documents.executionPackage (supports match anchor M3, strips comments C1, refuses pre-existing redline)
      const originalSamplePath = `matters/${sampleRes.matter.id}/originals/Sample-Mutual-NDA.docx`;
      const execPkgRes = await rpc('documents.executionPackage', {
        original: originalSamplePath,
        items: [
          {
            current: 'five (5) years following expiration or termination of this Agreement.',
            proposed: 'three (3) years following expiration or termination of this Agreement.',
            comment: 'PRIVILEGED INTERNAL: standard 3-year survival.',
            match: { section: '2. Confidentiality Obligations and Survival.' },
          },
        ],
      });
      expect(execPkgRes.ok).toBe(true);
      const execPkg = execPkgRes.result as {
        redlinePath: string;
        cleanPath: string;
        applied: number;
        cleanCommentsCount: number;
        redlineCommentsCount: number;
        readyToSign: boolean;
      };
      expect(execPkg.applied).toBe(1);
      expect(execPkg.redlinePath).toContain('Redline');
      expect(execPkg.cleanPath).toContain('Clean Execution');
      expect(execPkg.redlineCommentsCount).toBe(1);
      expect(execPkg.cleanCommentsCount).toBe(0);
      expect(execPkg.readyToSign).toBe(true);

      // Refuses pre-existing third-party tracked revisions
      const refuseDirtyExec = await rpc('documents.executionPackage', {
        original: sampleRes.redlinePath!,
        items: [{ current: 'State of New York', proposed: 'State of Delaware' }],
      });
      expect(refuseDirtyExec.ok).toBe(false);

      // Milestone C RPCs: ledger.record -> ledger.list / ledger.query -> docket.sweep -> ledger.updateObligation -> documents.exportBrief
      const recLedger = await rpc('ledger.record', {
        matterId: sampleRes.matter.id,
        title: 'Sample Mutual NDA',
        counterparty: 'Acme Innovations Inc.',
        documentType: 'NDA',
        executedPath: execPkg.cleanPath,
        expirationDate: '2027-06-30',
        autoRenew: true,
        renewalNoticeDays: 60,
        liabilityCap: 'Uncapped for confidentiality breach',
        governingLaw: 'New York',
        obligations: [
          {
            id: 'ob-return',
            description: 'Destroy or return confidential materials upon termination',
            dueDate: '2027-01-15',
            category: 'compliance',
            owner: 'mutual',
          },
        ],
      });
      expect(recLedger.ok).toBe(true);
      const ledgerRecord = (recLedger.result as { record: { id: string; renewalNoticeDeadline?: string } }).record;
      expect(ledgerRecord.renewalNoticeDeadline).toBe('2027-05-01');

      const ledgerList = await rpc('ledger.list');
      expect(ledgerList.ok).toBe(true);
      expect((ledgerList.result as { contracts: unknown[] }).contracts.length).toBeGreaterThanOrEqual(1);

      const ledgerQuery = await rpc('ledger.query', { autoRenew: true, governingLaw: 'New York' });
      expect(ledgerQuery.ok).toBe(true);
      expect((ledgerQuery.result as { contracts: Array<{ counterparty: string }> }).contracts[0]?.counterparty).toBe(
        'Acme Innovations Inc.',
      );

      const docketSweep = await rpc('docket.sweep', { windowDays: 60 });
      expect(docketSweep.ok).toBe(true);
      const allDocketEntries = [
        ...(docketSweep.result as { overdue: Array<{ action: string }> }).overdue,
        ...(docketSweep.result as { dueSoon: Array<{ action: string }> }).dueSoon,
        ...(docketSweep.result as { upcoming: Array<{ action: string }> }).upcoming,
      ];
      expect(allDocketEntries.some(e => e.action.includes('Destroy or return'))).toBe(true);

      const toggleOb = await rpc('ledger.updateObligation', {
        matterId: sampleRes.matter.id,
        contractId: ledgerRecord.id,
        obligationId: 'ob-return',
        status: 'completed',
      });
      expect(toggleOb.ok).toBe(true);

      const exportBriefRes = await rpc('documents.exportBrief', {
        matterId: sampleRes.matter.id,
        brief: {
          title: 'Acme Mutual NDA — Executive Decision Brief',
          counterparty: 'Acme Innovations Inc.',
          recommendation: 'Sign with minor edits',
          dealSummary: 'Standard mutual NDA once the $5,000 confidentiality cap is removed.',
          keyCommercialTerms: [{ label: 'Survival', value: '3 years' }],
          decisions: [
            {
              topic: 'Liability Cap',
              impact: 'high',
              plainEnglishRisk: '$5k cap leaves trade secrets unprotected.',
              ourRecommendation: 'Uncap breach of confidentiality.',
            },
          ],
        },
      });
      expect(exportBriefRes.ok).toBe(true);
      const exportedPdf = exportBriefRes.result as { path: string; fileName: string; bytes: number };
      expect(exportedPdf.path.endsWith('.pdf')).toBe(true);
      expect(exportedPdf.bytes).toBeGreaterThan(500);
      const extractedBrief = await rpc('documents.extract', { path: exportedPdf.path });
      expect(extractedBrief.ok).toBe(true);
      expect((extractedBrief.result as { body: string }).body).toContain('SIGN WITH MINOR EDITS');

      // Milestone D RPCs: documents.redline & documents.compare record receipts (M3), documents.provenance verifies all, documents.dealsetCheck
      const redRpc = await rpc('documents.redline', {
        original: originalSamplePath,
        items: [{ current: 'State of New York', proposed: 'State of Delaware' }],
      });
      expect(redRpc.ok).toBe(true);
      const cmpRpc = await rpc('documents.compare', {
        original: originalSamplePath,
        revised: execPkg.cleanPath,
      });
      expect(cmpRpc.ok).toBe(true);

      const provList = await rpc('documents.provenance', { matterId: sampleRes.matter.id });
      expect(provList.ok).toBe(true);
      const provReceipts = (provList.result as { receipts: Array<{ artifactIntegrity: string; receiptTampered: boolean; receipt: { tool: string } }> }).receipts;
      expect(provReceipts.length).toBeGreaterThanOrEqual(5); // executionPackage (2) + exportBrief (1) + redline (1) + compare (1)
      expect(provReceipts.some(r => r.receipt.tool === 'documents.redline')).toBe(true);
      expect(provReceipts.some(r => r.receipt.tool === 'documents.compare')).toBe(true);
      expect(provReceipts.every(r => r.artifactIntegrity === 'verified' && !r.receiptTampered)).toBe(true);

      const dealsetRes = await rpc('documents.dealsetCheck', {
        paths: [originalSamplePath, execPkg.cleanPath],
      });
      expect(dealsetRes.ok).toBe(true);
      expect((dealsetRes.result as { documentCount: number }).documentCount).toBe(2);
    } finally {
      await d.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test('supports playbook import HTTP upload, stays_local enforcement, async WS extraction, Review Slip approval, and staging wipe', async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-playbook-'));
    const cloudDriver = new FakeDriver([{ text: '{}' }], {
      id: 'openai/gpt-4o',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });

    // Local driver that parses supplied refIds from each prompt and emits valid Phase A + Phase B JSON
    const localDriver = {
      id: 'ollama/legal-local',
      vendor: 'ollama',
      kind: 'direct' as const,
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 32_000,
        auth: 'local' as const,
        locality: 'local' as const,
      },
      async *runTurn(req: { messages: Array<{ content: string }>; signal: AbortSignal }) {
        const prompt = req.messages[0]?.content ?? '';
        const parsed = JSON.parse(prompt) as {
          snippets?: Array<{ refId: string; section: string }>;
          observations?: Array<{ topic: string; refIds: string[] }>;
        };
        if (parsed.snippets) {
          const first = parsed.snippets[0]!;
          const out = JSON.stringify({
            observations: [
              {
                topic: 'data_privacy',
                clauseTitle: 'Breach Notification',
                ourPosture: '48-hour written notice of confirmed security breaches.',
                counterpartyAsk: 'Vague or slow notice window.',
                tierSignal: 'green',
                refIds: [first.refId],
              },
            ],
          });
          yield { type: 'text' as const, text: out };
          yield { type: 'done' as const, output: out, usage: { inputTokens: 80, outputTokens: 40, costUsd: 0 } };
          return;
        }
        const refs = (parsed.observations ?? []).flatMap(o => o.refIds);
        const out = JSON.stringify({
          candidates: [
            {
              topic: 'data_privacy',
              title: 'Security Breach Notification',
              action: 'add',
              green: '48-hour written notice of confirmed security incidents.',
              yellow: '72-hour notice for low-risk non-PII systems.',
              red: 'Vague "commercially reasonable time" notice.',
              evidenceRefIds: refs,
            },
          ],
        });
        yield { type: 'text' as const, text: out };
        yield { type: 'done' as const, output: out, usage: { inputTokens: 80, outputTokens: 40, costUsd: 0 } };
      },
    };

    const d = await startDaemon({
      workspaceRoot: wsRoot,
      drivers: [cloudDriver, localDriver],
      defaultProviderId: 'ollama/legal-local',
      secrets: memoryStore(),
      env: daemonEnv,
    });

    try {
      const authHeaders = { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' };
      const rpc = async (method: string, params?: unknown) =>
        (await (
          await fetch(`${d.url}/rpc`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ id: Math.random().toString(36).slice(2), method, params }),
          })
        ).json()) as { ok: boolean; code?: string; message?: string; result?: unknown };

      // 1. Create session (defaults keepLocalOnly=true because local provider exists)
      const created = await rpc('playbook.importCreate', {});
      expect(created.ok).toBe(true);
      const sessionId = (created.result as { sessionId: string; config: { keepLocalOnly: boolean } }).sessionId;
      expect((created.result as { config: { keepLocalOnly: boolean } }).config.keepLocalOnly).toBe(true);

      // 2. Unauthenticated upload rejected (401)
      const samples = createSampleRedlinePack();
      const unauthUp = await fetch(
        `${d.url}/playbook-import/upload?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(samples[0]!.name)}`,
        { method: 'POST', body: samples[0]!.bytes },
      );
      expect(unauthUp.status).toBe(401);

      // 3. Authenticated upload of 2 synthetic redlines + duplicate detection
      for (const sample of samples.slice(0, 2)) {
        const up = await fetch(
          `${d.url}/playbook-import/upload?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(sample.name)}`,
          { method: 'POST', headers: { Authorization: `Bearer ${d.token}` }, body: sample.bytes },
        );
        expect(up.status).toBe(200);
      }
      const dupUp = await fetch(
        `${d.url}/playbook-import/upload?sessionId=${encodeURIComponent(sessionId)}&name=dup.docx`,
        { method: 'POST', headers: { Authorization: `Bearer ${d.token}` }, body: samples[0]!.bytes },
      );
      expect(dupUp.status).toBe(200);
      expect(((await dupUp.json()) as { duplicate: boolean }).duplicate).toBe(true);

      // 4. Non-.docx upload rejected with 400
      const badExt = await fetch(
        `${d.url}/playbook-import/upload?sessionId=${encodeURIComponent(sessionId)}&name=notes.pdf`,
        { method: 'POST', headers: { Authorization: `Bearer ${d.token}` }, body: samples[0]!.bytes },
      );
      expect(badExt.status).toBe(400);

      // 5. Attempting to run with cloud provider while keepLocalOnly=true fails closed with privacy_violation
      const blocked = await rpc('playbook.importStart', {
        sessionId,
        config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true, providerId: 'openai/gpt-4o' },
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.code).toBe('privacy_violation');

      // 6. Run async extraction over WS with local model & await playbook.import.finished
      const ws = new WebSocket(d.wsUrl);
      const events: Array<{ event: string; payload: unknown }> = [];
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WS playbook extraction timed out')), 10_000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: d.token }));
        ws.onerror = err => {
          clearTimeout(timeout);
          reject(err);
        };
        ws.onmessage = ev => {
          const msg = JSON.parse(String(ev.data)) as { event?: string; payload?: unknown; id?: string; ok?: boolean };
          if (msg.event === 'auth.ok') {
            ws.send(
              JSON.stringify({
                id: 'start-1',
                method: 'playbook.importStart',
                params: {
                  sessionId,
                  config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true, providerId: 'ollama/legal-local' },
                },
              }),
            );
          } else if (msg.event === 'playbook.import.progress') {
            events.push({ event: msg.event, payload: msg.payload });
          } else if (msg.event === 'playbook.import.finished') {
            events.push({ event: msg.event, payload: msg.payload });
            clearTimeout(timeout);
            resolve();
          }
        };
      });
      ws.close();

      expect(events.some(e => e.event === 'playbook.import.progress')).toBe(true);
      const finished = events.find(e => e.event === 'playbook.import.finished')!.payload as {
        session: { status: string; candidates: Array<{ id: string; topic: string; title: string; action: 'add' | 'update_existing'; green: string; yellow: string; red: string }> };
      };
      expect(finished.session.status).toBe('ready');
      expect(finished.session.candidates).toHaveLength(1);

      // 7. Create Review Slip upgrading practice.md to stays_local: true, then approve -> writes practice.md + wipes staging
      const slip = await rpc('playbook.importCreateSlip', {
        sessionId,
        candidates: finished.session.candidates,
        localityResolution: 'upgrade_practice_local_only',
      });
      expect(slip.ok).toBe(true);
      const approvalId = (slip.result as { approval: { id: string } }).approval.id;
      expect(existsSync(join(wsRoot, '.counsel', 'playbook-imports', sessionId))).toBe(true);

      const approved = await rpc('approvals.decide', { id: approvalId, decision: 'approve' });
      expect(approved.ok).toBe(true);

      // Verify practice/practice.md updated & indexed and ephemeral staging wiped immediately
      const practiceRes = (await (
        await fetch(`${d.url}/practice`, { headers: { Authorization: `Bearer ${d.token}` } })
      ).json()) as { content: string };
      expect(practiceRes.content).toContain('stays_local: true');
      expect(practiceRes.content).toContain('### Security Breach Notification');
      expect(existsSync(join(wsRoot, '.counsel', 'playbook-imports', sessionId))).toBe(false);
    } finally {
      await d.stop();
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  test('playbook import QA regressions: discard mid-run, voice-note leak gate, counterparty-only drop, and post-approval local_only Practice isolation', async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-playbook-qa-'));
    const cloudReqs: Array<{ system: string }> = [];
    const cloudToolOut: string[] = [];

    const cloudDriver = {
      id: 'openai/gpt-4o',
      vendor: 'openai',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: true,
        contextTokens: 128_000, auth: 'apikey' as const, locality: 'cloud' as const,
      },
      async *runTurn(req: { system: string; tools: Array<{ name: string; execute: Function }>; signal: AbortSignal }) {
        cloudReqs.push({ system: req.system });
        const readTool = req.tools.find(t => t.name === 'workspace_read')!;
        for (const p of ['practice/practice.md', 'practice/library/qa.md']) {
          try {
            cloudToolOut.push(JSON.stringify(await readTool.execute({ path: p }, { signal: req.signal })));
          } catch (err) {
            cloudToolOut.push(`DENIED:${p}:${(err as Error).message}`);
          }
        }
        yield { type: 'text' as const, text: 'ok' };
        yield { type: 'done' as const, output: 'ok', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };

    const slowLocalDriver = {
      id: 'ollama/qa-local',
      vendor: 'ollama',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
      },
      async *runTurn(req: { messages: Array<{ content: string }> }) {
        await new Promise(r => setTimeout(r, 150));
        const p = JSON.parse(req.messages[0]!.content) as {
          snippets?: Array<{ refId: string; authorRole: string }>;
          observations?: Array<{ refIds: string[] }>;
        };
        const out = p.snippets
          ? JSON.stringify({
              observations: [{ topic: 't', clauseTitle: 'c', ourPosture: 'p', tierSignal: 'green', refIds: [p.snippets[0]!.refId] }],
            })
          : JSON.stringify({
              candidates: [{ topic: 't', title: 'Pos', action: 'add', green: 'g', yellow: 'y', red: 'r', evidenceRefIds: p.observations!.flatMap(o => o.refIds) }],
              draftingVoiceNote: 'Write as we did for Meridian AI Ltd.',
            });
        yield { type: 'text' as const, text: out };
        yield { type: 'done' as const, output: out, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };

    const d = await startDaemon({
      workspaceRoot: wsRoot,
      drivers: [cloudDriver, slowLocalDriver],
      defaultProviderId: 'ollama/qa-local',
      secrets: memoryStore(),
      env: daemonEnv,
    });
    const rpc = async (method: string, params?: unknown) =>
      (await (await fetch(`${d.url}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
      })).json()) as { ok: boolean; code?: string; result?: Record<string, unknown> };

    try {
      // 1. P2 / F3: Discard during a running extraction leaves no staged directory or session.json
      const sDisc = ((await rpc('playbook.importCreate', { defaultKeepLocalOnly: true })).result as { sessionId: string }).sessionId;
      await rpc('playbook.importLoadSample', { sessionId: sDisc });
      await rpc('playbook.importStart', {
        sessionId: sDisc,
        config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true, providerId: 'ollama/qa-local' },
      });
      await new Promise(r => setTimeout(r, 50));
      const disc = await rpc('playbook.importDiscard', { sessionId: sDisc });
      expect(disc.ok).toBe(true);
      await new Promise(r => setTimeout(r, 300));
      expect(existsSync(join(wsRoot, '.counsel', 'playbook-imports', sDisc, 'session.json'))).toBe(false);

      // 2. P7 / F1 (library + practice): After approving a Local Only slip, cloud chat turns never receive the canary
      const sLib = ((await rpc('playbook.importCreate', { defaultKeepLocalOnly: true })).result as { sessionId: string }).sessionId;
      await rpc('playbook.importLoadSample', { sessionId: sLib });
      const libSlip = await rpc('playbook.importCreateSlip', {
        sessionId: sLib,
        candidates: [{ id: '1', topic: 't', title: 'Local Lib Rule', action: 'add', green: 'CANARY_LIB_ONLY', yellow: 'y', red: 'r' }],
        localityResolution: 'upgrade_practice_local_only',
        targetMode: 'library',
        librarySlug: 'qa',
      });
      expect(libSlip.ok).toBe(true);
      await rpc('approvals.decide', { id: (libSlip.result!.approval as { id: string }).id, decision: 'approve' });

      const sPrac = ((await rpc('playbook.importCreate', { defaultKeepLocalOnly: true })).result as { sessionId: string }).sessionId;
      await rpc('playbook.importLoadSample', { sessionId: sPrac });
      const pracSlip = await rpc('playbook.importCreateSlip', {
        sessionId: sPrac,
        candidates: [{ id: '2', topic: 't', title: 'Local Practice Rule', action: 'add', green: 'CANARY_PRAC_ONLY', yellow: 'y', red: 'r' }],
        localityResolution: 'upgrade_practice_local_only',
        targetMode: 'practice',
      });
      expect(pracSlip.ok).toBe(true);
      await rpc('approvals.decide', { id: (pracSlip.result!.approval as { id: string }).id, decision: 'approve' });

      const th = d.engine.createThread({ title: 'General' });
      const evs = [];
      for await (const ev of d.engine.runTurn({ threadId: th.id, message: 'What are our standards?', providerId: 'openai/gpt-4o' })) {
        evs.push(ev);
      }
      expect(cloudReqs.some(r => r.system.includes('CANARY_PRAC_ONLY') || r.system.includes('CANARY_LIB_ONLY'))).toBe(false);
      expect(cloudToolOut.some(t => t.includes('CANARY_PRAC_ONLY') || t.includes('CANARY_LIB_ONLY'))).toBe(false);
      expect(evs.some(e => e.type === 'warning' && /Local Only/i.test(e.message))).toBe(true);

      // 3. G1 (daemon RPC runs.start): local turn loads Local Only Practice -> subsequent cloud runs.start fails synchronously!
      const lockedThread = d.engine.createThread({ title: 'Local Then Cloud' });
      const localDriverForTurn = {
        id: 'ollama/chat-local',
        vendor: 'ollama',
        kind: 'direct' as const,
        capabilities: {
          tools: true, caching: false, thinking: false, vision: false, webSearch: false,
          contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
        },
        async *runTurn(req: { system: string }) {
          const out = req.system.includes('CANARY_PRAC_ONLY') ? 'Quoted: CANARY_PRAC_ONLY' : 'none';
          yield { type: 'text' as const, text: out };
          yield { type: 'done' as const, output: out, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };
      d.engine.router.register(localDriverForTurn);
      for await (const _ev of d.engine.runTurn({
        threadId: lockedThread.id,
        message: 'Check practice',
        providerId: 'ollama/chat-local',
      })) {
        /* drain */
      }
      const cloudCountBefore = cloudReqs.length;
      const refusedStart = await rpc('runs.start', {
        threadId: lockedThread.id,
        message: 'Summarize on cloud',
        providerId: 'openai/gpt-4o',
      });
      expect(refusedStart.ok).toBe(false);
      expect(cloudReqs.length).toBe(cloudCountBefore);

      // 4. H1 (runs.batch -> parent thread lock in BOTH standard matter and general threads, plus failed child):
      for (const scope of ['standard_matter', 'general'] as const) {
        const m =
          scope === 'standard_matter'
            ? d.engine.createMatter({ title: 'Batch Standard Deal', locality: 'standard' })
            : null;
        const parentTh = d.engine.createThread({
          title: `Batch Parent (${scope})`,
          ...(m ? { matterId: m.id } : {}),
        });
        const started = await rpc('runs.batch', {
          parentThreadId: parentTh.id,
          providerId: 'ollama/chat-local',
          items: [{ label: 'a.docx', prompt: 'Triage against Your Practice standards.', task: 'review' }],
        });
        expect(started.ok).toBe(true);
        for (let i = 0; i < 100 && !d.engine.db.listEvents(parentTh.id).some(ev => ev.type === 'assistant'); i++) {
          await new Promise(r => setTimeout(r, 20));
        }
        expect(d.engine.db.strictestThreadLocality(parentTh.id)).toBe('local_only');
        const cloudBeforeBatchFollowup = cloudReqs.length;
        const refusedAfterBatch = await rpc('runs.start', {
          threadId: parentTh.id,
          message: 'Summarize the batch on cloud.',
          providerId: 'openai/gpt-4o',
        });
        expect(refusedAfterBatch.ok).toBe(false);
        expect(cloudReqs.length).toBe(cloudBeforeBatchFollowup);
      }

      // Failed child run after loading Local Only Practice STILL locks the parent thread (H1)
      d.engine.router.register({
        id: 'ollama/failing-local',
        vendor: 'ollama',
        kind: 'direct' as const,
        capabilities: {
          tools: true, caching: false, thinking: false, vision: false, webSearch: false,
          contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
        },
        async *runTurn(req: { system: string }) {
          yield { type: 'text' as const, text: req.system.includes('CANARY_PRAC_ONLY') ? 'Partial CANARY_PRAC_ONLY' : 'none' };
          yield { type: 'error' as const, message: 'simulated child failure' };
        },
      });
      const failParentTh = d.engine.createThread({ title: 'Batch Failing Child Parent' });
      const failBatch = await rpc('runs.batch', {
        parentThreadId: failParentTh.id,
        providerId: 'ollama/failing-local',
        items: [{ label: 'fail.docx', prompt: 'Triage', task: 'review' }],
      });
      expect(failBatch.ok).toBe(true);
      for (let i = 0; i < 100 && !d.engine.db.listEvents(failParentTh.id).some(ev => ev.type === 'assistant'); i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      expect(d.engine.db.strictestThreadLocality(failParentTh.id)).toBe('local_only');
      const refusedAfterFailBatch = await rpc('runs.start', {
        threadId: failParentTh.id,
        message: 'Try cloud after failed batch',
        providerId: 'openai/gpt-4o',
      });
      expect(refusedAfterFailBatch.ok).toBe(false);
    } finally {
      await d.stop();
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  test('playbook import J2 regressions: vault.update tightening defaultLocality or changing credentialScope aborts in-flight cloud imports', async () => {
    const runScenario = async (opts: {
      initialIsolated?: boolean;
      patch: Record<string, unknown> | null;
    }) => {
      const wsRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-j2-'));
      const homeRoot = `${wsRoot}-home`;
      let calls = 0;
      let callsAtPatch = -1;
      let abortedInFlight = false;
      let openGate!: () => void;
      const gate = new Promise<void>(r => {
        openGate = r;
      });
      let notifyFirstCall!: () => void;
      const firstCall = new Promise<void>(r => {
        notifyFirstCall = r;
      });

      if (opts.initialIsolated) {
        createVault(
          {
            path: wsRoot,
            id: 'j2-iso',
            name: 'J2 Isolated Vault',
            kind: 'company',
            defaultLocality: 'standard',
            credentialScope: 'isolated',
          },
          { ...process.env, COUNSEL_OS_HOME: homeRoot },
        );
      }

      const cloudDriver = {
        id: 'openai/gpt-4o',
        vendor: 'openai',
        kind: 'direct' as const,
        capabilities: {
          tools: true, caching: false, thinking: false, vision: false, webSearch: false,
          contextTokens: 32_000, auth: 'apikey' as const, locality: 'cloud' as const,
        },
        async *runTurn(req: { signal?: AbortSignal }) {
          calls += 1;
          const mine = calls;
          notifyFirstCall();
          if (mine === 1) {
            await gate;
            abortedInFlight = Boolean(req.signal?.aborted);
          }
          yield { type: 'text' as const, text: '{"observations":[]}' };
          yield {
            type: 'done' as const,
            output: '{"observations":[]}',
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          };
        },
      };

      const d = await startDaemon({
        workspaceRoot: wsRoot,
        drivers: [cloudDriver],
        defaultProviderId: cloudDriver.id,
        secrets: memoryStore(),
        env: { ...process.env, COUNSEL_OS_HOME: homeRoot },
      });
      const rpc = async (method: string, params?: unknown) =>
        (await (await fetch(`${d.url}/rpc`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
        })).json()) as { ok: boolean; result?: Record<string, unknown> };

      try {
        const created = await rpc('playbook.importCreate', { defaultKeepLocalOnly: false });
        expect(created.ok).toBe(true);
        const sessionId = (created.result as { sessionId: string }).sessionId;
        expect((await rpc('playbook.importLoadSample', { sessionId })).ok).toBe(true);
        const started = await rpc('playbook.importStart', {
          sessionId,
          config: { includeAllAuthors: true, keepLocalOnly: false, providerId: cloudDriver.id },
        });
        expect(started.ok).toBe(true);
        await firstCall;
        if (opts.patch) {
          const updated = await rpc('vault.update', opts.patch);
          expect(updated.ok).toBe(true);
        }
        callsAtPatch = calls;
        openGate();
        let last = -1;
        for (let i = 0; i < 30 && last !== calls; i++) {
          last = calls;
          await new Promise(r => setTimeout(r, 80));
        }
        return { calls, callsAtPatch, after: calls - callsAtPatch, abortedInFlight };
      } finally {
        await d.stop();
        rmSync(wsRoot, { recursive: true, force: true });
        rmSync(homeRoot, { recursive: true, force: true });
      }
    };

    // Control: without vault changes, extraction proceeds through all 5 documents
    const control = await runScenario({ patch: null });
    expect(control.after).toBeGreaterThan(0);

    // S1: tightening vault defaultLocality to local_only aborts in-flight call & prevents further cloud calls
    const s1 = await runScenario({ patch: { defaultLocality: 'local_only' } });
    expect(s1.after).toBe(0);
    expect(s1.abortedInFlight).toBe(true);

    // S2a: changing credentialScope (shared_local_only -> isolated) aborts in-flight call & prevents further cloud calls
    const s2a = await runScenario({ patch: { credentialScope: 'isolated' } });
    expect(s2a.after).toBe(0);
    expect(s2a.abortedInFlight).toBe(true);

    // S2b: changing credentialScope (isolated -> shared_local_only) aborts in-flight call & prevents further cloud calls
    const s2b = await runScenario({ initialIsolated: true, patch: { credentialScope: 'shared_local_only', confirmPrivacyDowngrade: true } });
    expect(s2b.after).toBe(0);
    expect(s2b.abortedInFlight).toBe(true);
  });

  test('providers.listModels live discovery, custom model configuration, and persisted vault + per-chat reasoning effort', async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-models-'));
    const homeRoot = `${wsRoot}-home`;
    const env = { ...process.env, COUNSEL_OS_HOME: homeRoot };
    const store = memoryStore();

    // Local mock OpenAI-compatible /models server to verify real daemon HTTP discovery end-to-end
    const mockServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/v1/models') {
          if (req.headers.get('authorization') !== 'Bearer sk-vault-live-key') {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({
            data: [
              { id: 'gpt-5.4-preview', created: 1775000000 },
              { id: 'o4-mini', created: 1765000000 },
              { id: 'text-embedding-3-small', created: 1760000000 },
              { id: 'whisper-1', created: 1750000000 },
              { id: 'dall-e-3', created: 1740000000 },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    createVault(
      {
        path: wsRoot,
        id: 'models-test-vault',
        name: 'Models Test Vault',
        kind: 'company',
        defaultLocality: 'standard',
        credentialScope: 'isolated',
      },
      env,
    );

    const fakeDriver = new FakeDriver([{ text: 'Turn 1' }, { text: 'Turn 2' }, { text: 'Turn 3' }], {
      id: 'fake/default',
    });

    let d1 = await startDaemon({
      workspaceRoot: wsRoot,
      drivers: [fakeDriver],
      defaultProviderId: fakeDriver.id,
      secrets: store,
      env,
    });

    const makeRpc = (daemon: typeof d1) => async <T = Record<string, unknown>>(method: string, params?: unknown) =>
      (await (await fetch(`${daemon.url}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
      })).json()) as { ok: boolean; result?: T; message?: string };

    try {
      const rpc = makeRpc(d1);
      const mockBase = `http://127.0.0.1:${mockServer.port}/v1`;

      // 1. Live model discovery with explicit unsaved API key filters out embeddings/audio/image
      const liveRes = await rpc<{
        vendor: string;
        source: string;
        models: Array<{ id: string }>;
      }>('providers.listModels', {
        vendor: 'openai',
        apiKey: 'sk-vault-live-key',
        baseURL: mockBase,
      });
      expect(liveRes.ok).toBe(true);
      expect(liveRes.result?.source).toBe('live');
      expect(liveRes.result?.models.map(m => m.id)).toEqual(['gpt-5.4-preview', 'o4-mini']);

      // 2. Custom model ID can be configured directly via providers.configure
      const cfgCustom = await rpc<{ id: string }>('providers.configure', {
        id: 'openai/my-custom-legal-model-v2',
        apiKey: 'sk-vault-live-key',
        baseURL: mockBase,
        makeDefault: false,
      });
      expect(cfgCustom.ok).toBe(true);
      expect(cfgCustom.result?.id).toBe('openai/my-custom-legal-model-v2');

      // 3. Vault default reasoning effort + per-thread reasoning effort persistence & dispatch
      const infoBefore = await rpc<{ reasoningEffort: string }>('workspace.info');
      expect(infoBefore.result?.reasoningEffort).toBe('default');

      const setVaultHigh = await rpc<{ reasoningEffort: string; vaultReasoningEffort: string }>(
        'providers.setReasoningEffort',
        { reasoningEffort: 'high' },
      );
      expect(setVaultHigh.ok).toBe(true);
      expect(setVaultHigh.result?.vaultReasoningEffort).toBe('high');

      // Thread A inherits vault default 'high'
      const thA = await rpc<{ id: string }>('threads.create', { title: 'Thread A' });
      const runA = await rpc<{ runId: string }>('runs.start', {
        threadId: thA.result!.id,
        message: 'Analyze indemnity cap',
        providerId: fakeDriver.id,
      });
      expect(runA.ok).toBe(true);
      for (let i = 0; i < 60 && fakeDriver.recordedRequests.length < 1; i++) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(fakeDriver.recordedRequests[0]?.reasoningEffort).toBe('high');

      // Thread B sets per-chat 'low' without changing vault default
      const thB = await rpc<{ id: string }>('threads.create', { title: 'Thread B' });
      const setThreadLow = await rpc<{ reasoningEffort: string; vaultReasoningEffort: string }>(
        'providers.setReasoningEffort',
        { reasoningEffort: 'low', threadId: thB.result!.id, persistVaultDefault: false },
      );
      expect(setThreadLow.ok).toBe(true);
      expect(setThreadLow.result?.vaultReasoningEffort).toBe('high');

      const gotB = await rpc<{ thread: { reasoningEffort: string | null } }>('threads.get', {
        id: thB.result!.id,
      });
      expect(gotB.result?.thread.reasoningEffort).toBe('low');

      const runB = await rpc<{ runId: string }>('runs.start', {
        threadId: thB.result!.id,
        message: 'Quick summary',
        providerId: fakeDriver.id,
      });
      expect(runB.ok).toBe(true);
      for (let i = 0; i < 60 && fakeDriver.recordedRequests.length < 2; i++) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(fakeDriver.recordedRequests[1]?.reasoningEffort).toBe('low');

      // 4. Restart daemon and confirm vault default ('high') and thread override ('low') both persist!
      await d1.stop();
      d1 = await startDaemon({
        workspaceRoot: wsRoot,
        secrets: store,
        env,
      });
      const rpc2 = makeRpc(d1);
      const infoAfterRestart = await rpc2<{ reasoningEffort: string; providers: Array<{ id: string }> }>('workspace.info');
      expect(infoAfterRestart.result?.reasoningEffort).toBe('high');
      expect(infoAfterRestart.result?.providers.some(p => p.id === 'openai/my-custom-legal-model-v2')).toBe(true);

      const gotBAfterRestart = await rpc2<{ thread: { reasoningEffort: string | null } }>('threads.get', {
        id: thB.result!.id,
      });
      expect(gotBAfterRestart.result?.thread.reasoningEffort).toBe('low');
    } finally {
      await d1.stop();
      mockServer.stop(true);
      rmSync(wsRoot, { recursive: true, force: true });
      rmSync(homeRoot, { recursive: true, force: true });
    }
  });

  test('fromProviderId derives baseURL, extra, and credentials for Azure, OpenAI-compatible, Bedrock, Vertex, and private OpenAI gateways', async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'counsel-v2-daemon-from-provider-'));
    const homeRoot = `${wsRoot}-home`;
    const env = { ...process.env, COUNSEL_OS_HOME: homeRoot };
    const store = memoryStore();

    const gatewayHits: Array<{ path: string; auth: string | null }> = [];
    const gatewayServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url);
        gatewayHits.push({ path: url.pathname, auth: req.headers.get('authorization') });
        if (url.pathname === '/compat/models') {
          if (req.headers.get('authorization') !== 'Bearer sk-compat-row-key') {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({ data: [{ id: 'm1' }, { id: 'm2' }] });
        }
        if (url.pathname === '/gw/models') {
          if (req.headers.get('authorization') !== 'Bearer sk-private-gw-key') {
            return new Response('unauthorized', { status: 401 });
          }
          return Response.json({
            data: [
              { id: 'gpt-6.3-astra', created: 1780000000 },
              { id: 'gpt-5.4', created: 1770000000 },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    createVault(
      {
        path: wsRoot,
        id: 'from-provider-vault',
        name: 'From Provider Vault',
        kind: 'company',
        defaultLocality: 'standard',
        credentialScope: 'isolated',
      },
      env,
    );

    let daemon = await startDaemon({
      workspaceRoot: wsRoot,
      secrets: store,
      env,
    });

    const makeRpc = (d: typeof daemon) => async <T = Record<string, unknown>>(method: string, params?: unknown) =>
      (await (await fetch(`${d.url}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
      })).json()) as { ok: boolean; result?: T; message?: string };

    try {
      const rpc = makeRpc(daemon);
      const compatBase = `http://127.0.0.1:${gatewayServer.port}/compat`;
      const privateOpenAiBase = `http://127.0.0.1:${gatewayServer.port}/gw`;

      // 1. Azure: configure azure/dep-a with extra.resourceName + secrets.apiKey, then switch to azure/dep-b via fromProviderId
      const azA = await rpc<{ id: string }>('providers.configure', {
        id: 'azure/dep-a',
        extra: { resourceName: 'acme-legal-azure', apiVersion: '2025-01-01-preview' },
        secrets: { apiKey: 'az-secret-key-1' },
      });
      expect(azA.ok).toBe(true);
      const azB = await rpc<{ id: string }>('providers.configure', {
        id: 'azure/dep-b',
        fromProviderId: 'azure/dep-a',
        makeDefault: true,
      });
      expect(azB.ok).toBe(true);
      expect(azB.result?.id).toBe('azure/dep-b');

      // 2. OpenAI-compatible: custom loopback gateway fails closed to cloud until explicitly attested (M2),
      //    and listModels + configure derive baseURL, attestation (on same baseURL), and row-scoped key from openai-compatible/m1
      const compatUnattested = await rpc<{ id: string; locality: string; localityReason?: string }>(
        'providers.configure',
        {
          id: 'openai-compatible/unattested',
          baseURL: compatBase,
          apiKey: 'sk-compat-row-key',
        },
      );
      expect(compatUnattested.ok).toBe(true);
      expect(compatUnattested.result?.locality).toBe('cloud');
      expect(compatUnattested.result?.localityReason).toMatch(/attest/i);

      const compatA = await rpc<{ id: string; locality: string }>('providers.configure', {
        id: 'openai-compatible/m1',
        baseURL: compatBase,
        apiKey: 'sk-compat-row-key',
        attestLocalOnly: true,
      });
      expect(compatA.ok).toBe(true);
      expect(compatA.result?.locality).toBe('local');

      const compatList = await rpc<{ source: string; models: Array<{ id: string }> }>('providers.listModels', {
        vendor: 'openai-compatible',
        fromProviderId: 'openai-compatible/m1',
      });
      expect(compatList.ok).toBe(true);
      expect(compatList.result?.source).toBe('live');
      expect(compatList.result?.models.map(m => m.id)).toEqual(['m1', 'm2']);

      const compatB = await rpc<{ id: string; locality: string }>('providers.configure', {
        id: 'openai-compatible/m2',
        fromProviderId: 'openai-compatible/m1',
        makeDefault: true,
      });
      expect(compatB.ok).toBe(true);
      expect(compatB.result?.id).toBe('openai-compatible/m2');
      expect(compatB.result?.locality).toBe('local');

      // Changing baseURL when deriving from an attested row MUST drop localOnlyAttested (fail closed)
      const compatMoved = await rpc<{ id: string; locality: string }>('providers.configure', {
        id: 'openai-compatible/moved',
        fromProviderId: 'openai-compatible/m1',
        baseURL: privateOpenAiBase,
      });
      expect(compatMoved.ok).toBe(true);
      expect(compatMoved.result?.locality).toBe('cloud');

      // 3. Bedrock: derive region + AWS SigV4 credentials
      const bedA = await rpc<{ id: string }>('providers.configure', {
        id: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
        extra: { region: 'us-east-1' },
        secrets: { accessKeyId: 'AKIAEXAMPLE1', secretAccessKey: 'SECRETEXAMPLE1' },
      });
      expect(bedA.ok).toBe(true);
      const bedB = await rpc<{ id: string }>('providers.configure', {
        id: 'bedrock/us.anthropic.claude-fable-5-2-v1:0',
        fromProviderId: 'bedrock/us.anthropic.claude-sonnet-4-5-v1:0',
      });
      expect(bedB.ok).toBe(true);

      // 4. Vertex: derive project/location + vault Vertex API key
      const vtxA = await rpc<{ id: string }>('providers.configure', {
        id: 'vertex/gemini-2.5-pro',
        extra: { project: 'acme-legal-gcp', location: 'us-central1' },
        secrets: { apiKey: 'vtx-secret-key-1' },
      });
      expect(vtxA.ok).toBe(true);
      const vtxB = await rpc<{ id: string }>('providers.configure', {
        id: 'vertex/gemini-3.1-pro-preview',
        fromProviderId: 'vertex/gemini-2.5-pro',
      });
      expect(vtxB.ok).toBe(true);

      // 5. Privacy regression: private-gateway OpenAI row MUST keep its gateway baseURL & key even when a public OpenAI key exists
      const pubOpenAi = await rpc<{ id: string }>('providers.configure', {
        id: 'openai/gpt-5',
        apiKey: 'sk-public-openai-key',
      });
      expect(pubOpenAi.ok).toBe(true);

      const gwA = await rpc<{ id: string }>('providers.configure', {
        id: 'openai/gw-model-1',
        baseURL: privateOpenAiBase,
        apiKey: 'sk-private-gw-key',
      });
      expect(gwA.ok).toBe(true);

      const gwList = await rpc<{ source: string; models: Array<{ id: string }> }>('providers.listModels', {
        vendor: 'openai',
        fromProviderId: 'openai/gw-model-1',
      });
      expect(gwList.ok).toBe(true);
      expect(gwList.result?.source).toBe('live');
      expect(gwList.result?.models.map(m => m.id)).toEqual(['gpt-6.3-astra', 'gpt-5.4']);
      expect(gatewayHits.some(h => h.path === '/gw/models' && h.auth === 'Bearer sk-private-gw-key')).toBe(true);

      const gwB = await rpc<{ id: string }>('providers.configure', {
        id: 'openai/gpt-6.3-astra',
        fromProviderId: 'openai/gw-model-1',
        makeDefault: true,
      });
      expect(gwB.ok).toBe(true);
      const gwDriver = daemon.engine.router.get('openai/gpt-6.3-astra') as { baseURL?: string } | undefined;
      expect(gwDriver?.baseURL).toBe(privateOpenAiBase);

      // 6. Cross-vendor fromProviderId is rejected
      const crossVendor = await rpc('providers.configure', {
        id: 'openai/gpt-5.4',
        fromProviderId: 'azure/dep-a',
      });
      expect(crossVendor.ok).toBe(false);
      expect(crossVendor.message).toMatch(/vendor mismatch/i);

      // 7. Restart daemon and confirm ALL derived rows reload cleanly with their persisted baseURL/extra/credentials
      await daemon.stop();
      daemon = await startDaemon({
        workspaceRoot: wsRoot,
        secrets: store,
        env,
      });
      const reloadedIds = daemon.engine.router.list().map(d => d.id);
      expect(reloadedIds).toContain('azure/dep-b');
      expect(reloadedIds).toContain('openai-compatible/m2');
      expect(reloadedIds).toContain('bedrock/us.anthropic.claude-fable-5-2-v1:0');
      expect(reloadedIds).toContain('vertex/gemini-3.1-pro-preview');
      expect(reloadedIds).toContain('openai/gpt-6.3-astra');
      const reloadedGw = daemon.engine.router.get('openai/gpt-6.3-astra') as { baseURL?: string } | undefined;
      expect(reloadedGw?.baseURL).toBe(privateOpenAiBase);
    } finally {
      await daemon.stop();
      gatewayServer.stop(true);
      rmSync(wsRoot, { recursive: true, force: true });
      rmSync(homeRoot, { recursive: true, force: true });
    }
  });
});
