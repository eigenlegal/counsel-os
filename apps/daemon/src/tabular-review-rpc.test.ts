import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ProviderCapabilities,
  RunEvent,
  TabularReviewTable,
  TabularTableSummary,
} from '@counsel-os/contracts';
import { createSampleMutualNdaDocx, extractPdfForModel, readZipArchive } from '@counsel-os/documents';
import { selectTabularRunTargets } from '@counsel-os/engine';
import { readMatterTable, saveMatterTable } from '@counsel-os/storage';
import type { ProviderDriver, TurnRequest } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

const tempDirs: string[] = [];
const daemons: RunningDaemon[] = [];

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function rpcCall<T = unknown>(
  daemon: RunningDaemon,
  method: string,
  params?: unknown,
): Promise<{ ok: boolean; result?: T; code?: string; message?: string }> {
  const res = await fetch(`${daemon.url}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: `req-${Math.random().toString(36).slice(2)}`, method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: T; code?: string; message?: string };
}

function connectWsEvents(daemon: RunningDaemon): Promise<{
  events: Array<{ event: string; payload: unknown }>;
  waitForEvent: (predicate: (e: { event: string; payload: unknown }) => boolean, timeoutMs?: number) => Promise<{ event: string; payload: unknown }>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(daemon.wsUrl);
    const events: Array<{ event: string; payload: unknown }> = [];
    const waiters: Array<{
      predicate: (e: { event: string; payload: unknown }) => boolean;
      resolve: (e: { event: string; payload: unknown }) => void;
    }> = [];

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: daemon.token }));
    };
    ws.onerror = err => reject(err);
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as { event?: string; payload?: unknown };
      if (msg.event === 'auth.ok') {
        resolve({
          events,
          waitForEvent(predicate, timeoutMs = 10_000) {
            const existing = events.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => rejWait(new Error('Timed out waiting for WS event')), timeoutMs);
              waiters.push({
                predicate,
                resolve(matched) {
                  clearTimeout(timer);
                  resWait(matched);
                },
              });
            });
          },
          close: () => ws.close(),
        });
        return;
      }
      if (msg.event) {
        const entry = { event: msg.event, payload: msg.payload };
        events.push(entry);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.predicate(entry)) {
            const w = waiters.splice(i, 1)[0]!;
            w.resolve(entry);
          }
        }
      }
    };
  });
}

/** Deterministic synthetic ProviderDriver returning exact JSON payloads keyed by document + column prompt. */
function makeSyntheticTabularDriver(opts: {
  id: string;
  locality: 'local' | 'cloud';
  auth?: ProviderCapabilities['auth'];
  calls?: string[];
  delayMs?: number;
  onCall?: (label: string) => void;
}): ProviderDriver {
  const capabilities: ProviderCapabilities = {
    tools: true,
    caching: false,
    thinking: false,
    vision: false,
    webSearch: false,
    contextTokens: 128_000,
    auth: opts.auth ?? (opts.locality === 'local' ? 'local' : 'apikey'),
    locality: opts.locality,
  };

  return {
    id: opts.id,
    vendor: opts.locality === 'local' ? 'ollama' : 'openai',
    kind: 'direct',
    capabilities,
    async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
      if (opts.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayMs);
          req.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(req.signal.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
      }
      if (req.signal.aborted) {
        yield { type: 'error', message: 'aborted' };
        return;
      }

      const userMsg = req.messages.find(m => m.role === 'user')?.content ?? '';
      const docMatch = /document:\s*([^\n]+)/.exec(userMsg);
      const colMatch = /Column:\s*([^\n]+)/.exec(userMsg);
      const doc = docMatch?.[1]?.trim() ?? '';
      const col = colMatch?.[1]?.trim() ?? '';
      const key = `${doc}::${col}`;
      opts.calls?.push(key);
      opts.onCall?.(key);

      let payload: Record<string, unknown>;
      if (doc === 'Sample-Mutual-NDA.docx' && col === 'Liability Cap') {
        payload = {
          value: 'One-sided $5,000 cap protecting Acme even for confidentiality breaches.',
          notFound: false,
          confidence: 'high',
          citations: [
            {
              quote:
                'IN NO EVENT SHALL ACME BE LIABLE FOR ANY DAMAGES EXCEEDING FIVE THOUSAND DOLLARS ($5,000), EVEN IN THE EVENT OF A BREACH OF SECTION 2.',
              location: 'Section 5',
            },
          ],
        };
      } else if (doc === 'Beta-MSA.md' && col === 'Liability Cap') {
        // Deliberately hallucinated / paraphrased quote to verify Kernel downgrades to NEEDS_REVIEW
        payload = {
          value: 'Capped at $500,000 aggregate.',
          notFound: false,
          confidence: 'high',
          citations: [
            {
              quote: 'Vendor total liability shall never surpass five hundred thousand dollars.',
              location: 'Section 9',
            },
          ],
        };
      } else if (doc === 'Gamma-Lease.txt' && col === 'Liability Cap') {
        payload = { value: null, notFound: true, confidence: 'high', citations: [] };
      } else if (doc === 'Sample-Mutual-NDA.docx' && col === 'Governing Law') {
        payload = {
          value: 'Delaware',
          notFound: false,
          confidence: 'high',
          citations: [{ quote: 'governed by the laws of the State of Delaware', location: 'Section 7' }],
        };
      } else if (doc === 'Beta-MSA.md' && col === 'Governing Law') {
        payload = {
          value: 'New York',
          notFound: false,
          confidence: 'high',
          citations: [
            {
              quote: 'This Master Services Agreement is governed by the laws of the State of New York.',
              location: 'Section 11',
            },
          ],
        };
      } else if (doc === 'Gamma-Lease.txt' && col === 'Governing Law') {
        payload = {
          value: 'California',
          notFound: false,
          confidence: 'high',
          citations: [
            {
              quote: 'This Commercial Lease shall be construed under the laws of the State of California.',
              location: 'Section 14',
            },
          ],
        };
      } else {
        payload = { value: null, notFound: true, confidence: 'medium', citations: [] };
      }

      const text = JSON.stringify(payload);
      yield { type: 'text', text };
      yield { type: 'done', output: text, usage: { inputTokens: 120, outputTokens: 60, costUsd: 0 } };
    },
  };
}

describe('Tabular Review Grid end-to-end daemon RPCs, Kernel verification, privacy & export', () => {
  test('parallel extraction across 3 synthetic contracts (.docx, .md, .txt) with GREEN vs NEEDS_REVIEW vs NOT_FOUND, L2 sign-off, and CSV/XLSX export', async () => {
    const root = mkTempDir('counsel-tabular-e2e-');
    const calls: string[] = [];
    const driver = makeSyntheticTabularDriver({ id: 'fake:cloud-model', locality: 'cloud', calls });

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({
      title: 'Synthetic Diligence Set',
      locality: 'standard',
    });

    // Write 3 synthetic contracts (.docx, .md, .txt)
    const docxPath = `matters/${matter.id}/originals/Sample-Mutual-NDA.docx`;
    const mdPath = `matters/${matter.id}/originals/Beta-MSA.md`;
    const txtPath = `matters/${matter.id}/originals/Gamma-Lease.txt`;

    daemon.engine.workspace.writeBytesExclusive(docxPath, createSampleMutualNdaDocx());
    daemon.engine.workspace.writeText(
      mdPath,
      [
        '# Beta Master Services Agreement',
        '',
        'Section 9. Limitation of Liability. Each party liability is limited to fees paid in the prior twelve (12) months.',
        '',
        'Section 11. Governing Law. This Master Services Agreement is governed by the laws of the State of New York.',
      ].join('\n'),
    );
    daemon.engine.workspace.writeText(
      txtPath,
      [
        'COMMERCIAL OFFICE LEASE',
        '',
        'Section 4. Rent. Monthly base rent is $12,500 due on the first day of each month.',
        '',
        'Section 14. Governing Law. This Commercial Lease shall be construed under the laws of the State of California.',
      ].join('\n'),
    );

    const ws = await connectWsEvents(daemon);
    try {
      // 1. Create table with 2 custom columns across all 3 documents
      const created = await rpcCall<{ table: TabularReviewTable; path: string }>(daemon, 'tables.create', {
        matterId: matter.id,
        title: 'Synthetic 3-Doc Review',
        columns: [
          { id: 'governing-law', label: 'Governing Law', prompt: 'Identify governing law.' },
          { id: 'liability-cap', label: 'Liability Cap', prompt: 'Identify liability cap.' },
        ],
        docPaths: [docxPath, mdPath, txtPath],
      });
      expect(created.ok).toBe(true);
      const tableId = created.result!.table.id;
      expect(created.result!.path).toBe(`matters/${matter.id}/tables/${tableId}.json`);
      expect(daemon.engine.workspace.exists(created.result!.path)).toBe(true);

      // 2. Run parallel extraction
      const started = await rpcCall<{ runId: string; total: number }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        mode: 'all',
        concurrency: 3,
      });
      expect(started.ok).toBe(true);
      expect(started.result!.total).toBe(6);

      const finishedEv = await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === started.result!.runId,
      );
      const finishedPayload = finishedEv.payload as {
        status: string;
        completed: number;
        total: number;
        table: TabularReviewTable;
      };
      expect(finishedPayload.status).toBe('completed');
      expect(finishedPayload.completed).toBe(6);
      expect(calls).toHaveLength(6);

      // 3. Verify deterministic Kernel cell statuses
      const fetched = await rpcCall<{ table: TabularReviewTable; summary: TabularTableSummary }>(
        daemon,
        'tables.get',
        { matterId: matter.id, tableId },
      );
      expect(fetched.ok).toBe(true);
      const tbl = fetched.result!.table;

      const ndaRow = tbl.rows.find(r => r.docPath === docxPath)!;
      const msaRow = tbl.rows.find(r => r.docPath === mdPath)!;
      const leaseRow = tbl.rows.find(r => r.docPath === txtPath)!;

      // Exact verbatim quotes in .docx, .md, .txt -> GREEN
      expect(ndaRow.cells['liability-cap']!.verificationStatus).toBe('green');
      expect(ndaRow.cells['liability-cap']!.citations[0]!.matched).toBe(true);
      expect(msaRow.cells['governing-law']!.verificationStatus).toBe('green');
      expect(leaseRow.cells['governing-law']!.verificationStatus).toBe('green');

      // Paraphrased / ungrounded quote in Beta-MSA Liability Cap -> NEEDS_REVIEW (never GREEN!)
      expect(msaRow.cells['liability-cap']!.verificationStatus).toBe('needs_review');
      expect(msaRow.cells['liability-cap']!.grounding?.groundedCount).toBe(0);
      expect(msaRow.cells['liability-cap']!.grounding?.ungroundedCount).toBe(1);

      // Absent clause in Gamma-Lease Liability Cap -> NOT_FOUND (never GREEN!)
      expect(leaseRow.cells['liability-cap']!.verificationStatus).toBe('not_found');

      // 4. Lawyer L2 Sign-Off -> updates table AND records Kernel JudgmentRecord in Disengagement Ledger
      const reviewed = await rpcCall<{ table: TabularReviewTable; judgmentId?: string }>(
        daemon,
        'tables.reviewCell',
        {
          matterId: matter.id,
          tableId,
          docPath: docxPath,
          columnId: 'liability-cap',
          reviewStatus: 'reviewed',
          reviewNote: 'Verified against NDA Section 5.',
        },
      );
      expect(reviewed.ok).toBe(true);
      expect(reviewed.result!.judgmentId).toBeTruthy();

      const flagged = await rpcCall<{ table: TabularReviewTable; judgmentId?: string }>(
        daemon,
        'tables.reviewCell',
        {
          matterId: matter.id,
          tableId,
          docPath: mdPath,
          columnId: 'liability-cap',
          reviewStatus: 'flagged',
          reviewNote: 'Hallucinated $500k cap; actual cap is 12 months fees.',
        },
      );
      expect(flagged.ok).toBe(true);

      const judgments = await rpcCall<{ judgments: Array<{ taskClass: string; outcome: string }> }>(
        daemon,
        'kernel.judgments',
        { matterId: matter.id, taskClass: 'tabular.review' },
      );
      expect(judgments.ok).toBe(true);
      expect(judgments.result!.judgments.length).toBeGreaterThanOrEqual(2);
      expect(judgments.result!.judgments.some(j => j.outcome === 'accepted_as_is')).toBe(true);
      expect(judgments.result!.judgments.some(j => j.outcome === 'rejected')).toBe(true);

      // 5. CSV & XLSX Export via RPC and HTTP /tables/export
      const csvExport = await rpcCall<{ fileName: string; contentBase64: string; mediaType: string }>(
        daemon,
        'tables.export',
        { matterId: matter.id, tableId, format: 'csv' },
      );
      expect(csvExport.ok).toBe(true);
      const csvText = Buffer.from(csvExport.result!.contentBase64, 'base64').toString('utf8');
      expect(csvText).toContain('Sample-Mutual-NDA.docx');
      expect(csvText).toContain('GREEN');
      expect(csvText).toContain('NEEDS_REVIEW');
      expect(csvText).toContain('NOT_FOUND');
      expect(csvText).toContain('Flagged');

      const xlsxRes = await fetch(
        `${daemon.url}/tables/export?matterId=${encodeURIComponent(matter.id)}&tableId=${encodeURIComponent(tableId)}&format=xlsx`,
        { headers: { Authorization: `Bearer ${daemon.token}` } },
      );
      expect(xlsxRes.status).toBe(200);
      expect(xlsxRes.headers.get('content-type')).toContain('spreadsheetml.sheet');
      const xlsxBytes = new Uint8Array(await xlsxRes.arrayBuffer());
      const zipEntries = readZipArchive(xlsxBytes);
      expect(zipEntries['xl/worksheets/sheet1.xml']).toBeDefined();
      expect(zipEntries['xl/worksheets/sheet2.xml']).toBeDefined();
      const auditXml = new TextDecoder().decode(zipEntries['xl/worksheets/sheet2.xml']!);
      expect(auditXml).toContain('Hallucinated $500k cap');
      expect(auditXml).toContain('Verified against NDA Section 5.');
    } finally {
      ws.close();
    }
  });

  test('PRIVACY: Local Only and Enterprise Cloud Only fail closed with zero cloud dispatch across all cells', async () => {
    const root = mkTempDir('counsel-tabular-privacy-');
    const cloudCalls: string[] = [];
    const localCalls: string[] = [];
    const cloudDriver = makeSyntheticTabularDriver({
      id: 'fake:standard-cloud',
      locality: 'cloud',
      auth: 'apikey',
      calls: cloudCalls,
    });
    const localDriver = makeSyntheticTabularDriver({
      id: 'fake:local-ollama',
      locality: 'local',
      auth: 'local',
      calls: localCalls,
    });

    // Scenario A: Local Only matter with ONLY a cloud driver -> MUST fail closed synchronously (0 cloud calls)
    const daemonCloudOnly = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [cloudDriver],
      defaultProviderId: cloudDriver.id,
    });
    daemons.push(daemonCloudOnly);

    const localMatter = daemonCloudOnly.engine.createMatter({
      title: 'Confidential Local Deal',
      locality: 'local_only',
    });
    const docPath = `matters/${localMatter.id}/originals/secret.md`;
    daemonCloudOnly.engine.workspace.writeText(
      docPath,
      'This Agreement is governed by the laws of the State of New York.',
    );

    const tblRes = await rpcCall<{ table: TabularReviewTable }>(daemonCloudOnly, 'tables.create', {
      matterId: localMatter.id,
      title: 'Local Privacy Test',
      columns: [{ id: 'governing-law', label: 'Governing Law', prompt: 'Identify governing law.' }],
      docPaths: [docPath],
    });
    expect(tblRes.ok).toBe(true);
    const tableId = tblRes.result!.table.id;

    const blockedRun = await rpcCall(daemonCloudOnly, 'tables.run', {
      matterId: localMatter.id,
      tableId,
      mode: 'all',
    });
    expect(blockedRun.ok).toBe(false);
    expect(blockedRun.code).toBe('privacy_violation');
    expect(cloudCalls).toHaveLength(0);

    // Enterprise Cloud Only matter with ONLY standard cloud driver -> also fails closed!
    const entMatter = daemonCloudOnly.engine.createMatter({
      title: 'Enterprise Restricted Deal',
      locality: 'enterprise_only',
    });
    const entDocPath = `matters/${entMatter.id}/originals/ent.md`;
    daemonCloudOnly.engine.workspace.writeText(entDocPath, 'Governed by Delaware law.');
    const entTbl = await rpcCall<{ table: TabularReviewTable }>(daemonCloudOnly, 'tables.create', {
      matterId: entMatter.id,
      title: 'Enterprise Test',
      columns: [{ id: 'gov', label: 'Governing Law', prompt: 'Governing law?' }],
      docPaths: [entDocPath],
    });
    const entBlocked = await rpcCall(daemonCloudOnly, 'tables.run', {
      matterId: entMatter.id,
      tableId: entTbl.result!.table.id,
      mode: 'all',
    });
    expect(entBlocked.ok).toBe(false);
    expect(entBlocked.code).toBe('privacy_violation');
    expect(cloudCalls).toHaveLength(0);

    await daemonCloudOnly.stop();
    daemons.pop();

    // Scenario B: Local Only matter with BOTH cloud + local driver:
    // - explicitly requesting cloud driver fails closed (0 cloud calls)
    // - default routing uses ONLY the local driver and succeeds
    const daemonBoth = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [cloudDriver, localDriver],
      defaultProviderId: cloudDriver.id,
    });
    daemons.push(daemonBoth);

    const explicitCloudRefused = await rpcCall(daemonBoth, 'tables.run', {
      matterId: localMatter.id,
      tableId,
      mode: 'all',
      providerId: cloudDriver.id,
    });
    expect(explicitCloudRefused.ok).toBe(false);
    expect(explicitCloudRefused.code).toBe('privacy_violation');
    expect(cloudCalls).toHaveLength(0);

    const ws = await connectWsEvents(daemonBoth);
    try {
      const localRun = await rpcCall<{ runId: string; providerId: string; policyLocality: string }>(
        daemonBoth,
        'tables.run',
        { matterId: localMatter.id, tableId, mode: 'all' },
      );
      expect(localRun.ok).toBe(true);
      expect(localRun.result!.providerId).toBe(localDriver.id);
      expect(localRun.result!.policyLocality).toBe('local_only');

      const done = await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === localRun.result!.runId,
      );
      expect((done.payload as { status: string }).status).toBe('completed');
      expect(cloudCalls).toHaveLength(0);
      expect(localCalls).toHaveLength(1);
    } finally {
      ws.close();
    }
  });

  test('PRIVACY: tightening matter policy to local_only mid-run aborts in-flight tabular cloud extraction', async () => {
    const root = mkTempDir('counsel-tabular-midrun-');
    const cloudCalls: string[] = [];
    const slowCloud = makeSyntheticTabularDriver({
      id: 'fake:slow-cloud',
      locality: 'cloud',
      auth: 'apikey',
      calls: cloudCalls,
      delayMs: 250,
    });
    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [slowCloud],
      defaultProviderId: slowCloud.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'Mid-run Tightening Test', locality: 'standard' });
    const d1 = `matters/${matter.id}/originals/doc1.txt`;
    const d2 = `matters/${matter.id}/originals/doc2.txt`;
    const d3 = `matters/${matter.id}/originals/doc3.txt`;
    daemon.engine.workspace.writeText(d1, 'Governed by Delaware law.');
    daemon.engine.workspace.writeText(d2, 'Governed by New York law.');
    daemon.engine.workspace.writeText(d3, 'Governed by California law.');

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'Mid-Run Test',
      columns: [
        { id: 'c1', label: 'Governing Law', prompt: 'Law?' },
        { id: 'c2', label: 'Liability Cap', prompt: 'Cap?' },
      ],
      docPaths: [d1, d2, d3],
    });
    const tableId = created.result!.table.id;

    const ws = await connectWsEvents(daemon);
    try {
      const runRes = await rpcCall<{ runId: string; total: number }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        mode: 'all',
        concurrency: 1,
      });
      expect(runRes.ok).toBe(true);
      expect(runRes.result!.total).toBe(6);

      // Tighten matter policy to local_only immediately while run is in-flight
      const updated = await rpcCall(daemon, 'matters.updatePolicy', {
        id: matter.id,
        locality: 'local_only',
      });
      expect(updated.ok).toBe(true);

      const done = await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === runRes.result!.runId,
      );
      expect((done.payload as { status: string }).status).toBe('cancelled');
      // Zero cloud completions after abort
      expect(cloudCalls.length).toBeLessThan(6);
    } finally {
      ws.close();
    }
  });

  test('REGRESSION (Defect 1): re-extraction keeps sign-off + judgmentId only when doc & cell digest match; resets stale sign-off and records priorReview on change', async () => {
    const root = mkTempDir('counsel-tabular-stale-signoff-');
    const driver: ProviderDriver = {
      id: 'fake:dynamic-law',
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
      async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
        const userMsg = req.messages.find(m => m.role === 'user')?.content ?? '';
        const payload = userMsg.includes('laws of New York')
          ? {
              value: 'New York',
              notFound: false,
              confidence: 'high',
              citations: [{ quote: 'laws of New York' }],
            }
          : {
              value: 'Delaware',
              notFound: false,
              confidence: 'high',
              citations: [{ quote: 'laws of Delaware' }],
            };
        const text = JSON.stringify(payload);
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
      },
    };

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'Stale Signoff Regression', locality: 'standard' });
    const docPath = `matters/${matter.id}/originals/agreement.txt`;
    daemon.engine.workspace.writeText(docPath, 'Governed by the laws of Delaware.');

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'Stale Signoff Matrix',
      columns: [
        { id: 'law', label: 'Governing Law', prompt: 'Identify governing law.' },
        { id: 'flag-col', label: 'Flagged Col', prompt: 'Identify governing law.' },
      ],
      docPaths: [docPath],
    });
    const tableId = created.result!.table.id;

    const ws = await connectWsEvents(daemon);
    try {
      // Run 1: extract Delaware
      const run1 = await rpcCall<{ runId: string }>(daemon, 'tables.run', { matterId: matter.id, tableId });
      expect(run1.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run1.result!.runId,
      );

      // Mark `law` Reviewed and `flag-col` Flagged
      const reviewed = await rpcCall<{ cell: TabularReviewTable['rows'][0]['cells'][string]; judgmentId?: string }>(
        daemon,
        'tables.reviewCell',
        {
          matterId: matter.id,
          tableId,
          docPath,
          columnId: 'law',
          reviewStatus: 'reviewed',
          reviewNote: 'Delaware confirmed',
        },
      );
      expect(reviewed.ok).toBe(true);
      const origJudgmentId = reviewed.result!.judgmentId!;
      expect(origJudgmentId).toBeTruthy();

      const flagged = await rpcCall<{ judgmentId?: string }>(daemon, 'tables.reviewCell', {
        matterId: matter.id,
        tableId,
        docPath,
        columnId: 'flag-col',
        reviewStatus: 'flagged',
        reviewNote: 'Needs partner signoff',
      });
      expect(flagged.ok).toBe(true);

      // Run 2 WITHOUT changing the document -> reviewStatus, reviewNote, AND judgmentId MUST be preserved
      const run2 = await rpcCall<{ runId: string }>(daemon, 'tables.run', { matterId: matter.id, tableId });
      expect(run2.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run2.result!.runId,
      );
      const afterUnchanged = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table.rows[0]!;
      expect(afterUnchanged.cells['law']!.reviewStatus).toBe('reviewed');
      expect(afterUnchanged.cells['law']!.reviewNote).toBe('Delaware confirmed');
      expect(afterUnchanged.cells['law']!.judgmentId).toBe(origJudgmentId);
      expect(afterUnchanged.cells['law']!.priorReview).toBeUndefined();
      expect(afterUnchanged.cells['flag-col']!.reviewStatus).toBe('flagged');

      // Now mutate the document to New York and Run All -> stale sign-off MUST be reset, priorReview preserved
      daemon.engine.workspace.writeText(docPath, 'Governed by the laws of New York.');
      const run3 = await rpcCall<{ runId: string }>(daemon, 'tables.run', { matterId: matter.id, tableId });
      expect(run3.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run3.result!.runId,
      );

      const afterChange = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table.rows[0]!;

      expect(afterChange.rowReviewStatus).toBe('unreviewed');
      const lawCell = afterChange.cells['law']!;
      expect(lawCell.value).toBe('New York');
      expect(lawCell.verificationStatus).toBe('green');
      expect(lawCell.reviewStatus).toBe('unreviewed');
      expect(lawCell.reviewNote).toBeUndefined();
      expect(lawCell.reviewedAt).toBeUndefined();
      expect(lawCell.reviewedBy).toBeUndefined();
      expect(lawCell.judgmentId).toBeUndefined();
      expect(lawCell.priorReview).toBeDefined();
      expect(lawCell.priorReview!.reviewStatus).toBe('reviewed');
      expect(lawCell.priorReview!.reviewNote).toBe('Delaware confirmed');
      expect(lawCell.priorReview!.previousValue).toBe('Delaware');
      expect(lawCell.priorReview!.judgmentId).toBe(origJudgmentId);

      // Earlier flag must NOT be silently dropped
      const flagCell = afterChange.cells['flag-col']!;
      expect(flagCell.reviewStatus).toBe('unreviewed');
      expect(flagCell.priorReview?.reviewStatus).toBe('flagged');
      expect(flagCell.priorReview?.reviewNote).toBe('Needs partner signoff');

      // CSV export must NEVER claim New York is Reviewed
      const csvRes = await rpcCall<{ contentBase64: string }>(daemon, 'tables.export', {
        matterId: matter.id,
        tableId,
        format: 'csv',
      });
      const csv = Buffer.from(csvRes.result!.contentBase64, 'base64').toString('utf8');
      expect(csv).toContain('New York,GREEN,Unreviewed (earlier review out of date)');
      expect(csv).toContain('Unreviewed (earlier flag out of date)');
      expect(csv).not.toContain('New York,GREEN,Reviewed');
    } finally {
      ws.close();
    }
  });

  test('REGRESSION (Defect 2): concurrent reviewCell/update survive active run, delete stays deleted, second run rejected, and orphaned running cells recover', async () => {
    const root = mkTempDir('counsel-tabular-concurrency-');
    const driver: ProviderDriver = {
      id: 'fake:slow-law',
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
      async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 180);
          req.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(req.signal.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
        if (req.signal.aborted) {
          yield { type: 'error', message: 'aborted' };
          return;
        }
        const text = JSON.stringify({
          value: 'Delaware',
          notFound: false,
          confidence: 'high',
          citations: [{ quote: 'laws of Delaware' }],
        });
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
      },
    };

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'Concurrency Regression', locality: 'standard' });
    const docs = ['a', 'b', 'c', 'd'].map(n => `matters/${matter.id}/originals/${n}.txt`);
    for (const p of docs) daemon.engine.workspace.writeText(p, 'Governed by the laws of Delaware.');

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'Concurrency Matrix',
      columns: [{ id: 'law', label: 'Law', prompt: 'law?' }],
      docPaths: docs,
    });
    const tableId = created.result!.table.id;

    const ws = await connectWsEvents(daemon);
    try {
      // 2a + 2c: Start run 1 (concurrency=1); immediately reject run 2 with `conflict`
      const run1 = await rpcCall<{ runId: string }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        concurrency: 1,
      });
      expect(run1.ok).toBe(true);

      const secondRun = await rpcCall(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        mode: 'cells',
        cells: [{ docPath: docs[1]!, columnId: 'law' }],
      });
      expect(secondRun.ok).toBe(false);
      expect(secondRun.code).toBe('conflict');

      // Wait until the first cell (`docs[0]`) finishes while remaining cells are still running
      await ws.waitForEvent(
        e =>
          e.event === 'table.progress' &&
          (e.payload as { runId?: string; docPath?: string })?.runId === run1.result!.runId &&
          (e.payload as { docPath?: string })?.docPath === docs[0],
      );

      // Concurrently flag docs[0] AND add a new column while run 1 continues on docs[1..3]
      const rv = await rpcCall(daemon, 'tables.reviewCell', {
        matterId: matter.id,
        tableId,
        docPath: docs[0],
        columnId: 'law',
        reviewStatus: 'flagged',
        reviewNote: 'wrong',
      });
      expect(rv.ok).toBe(true);

      const up = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.update', {
        matterId: matter.id,
        tableId,
        columns: [
          { id: 'law', label: 'Law', prompt: 'law?' },
          { id: 'new-col', label: 'New', prompt: 'new?' },
        ],
      });
      expect(up.ok).toBe(true);
      expect(up.result!.table.columns).toHaveLength(2);

      // Wait for run 1 to finish
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run1.result!.runId,
      );

      const finalTbl = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table;
      expect(finalTbl.columns.map(c => c.id)).toEqual(['law', 'new-col']);
      expect(finalTbl.rows[0]!.cells['law']!.reviewStatus).toBe('flagged');
      expect(finalTbl.rows[0]!.cells['law']!.reviewNote).toBe('wrong');
      expect(finalTbl.rows[0]!.cells['law']!.judgmentId).toBeTruthy();

      // 2d: Orphaned `running` cell recovery via `mode: 'failed'` and `mode: 'pending'`
      const diskTable = readMatterTable(daemon.engine.workspace, matter.id, tableId)!;
      diskTable.rows[1]!.cells['law']!.verificationStatus = 'running';
      saveMatterTable(daemon.engine.workspace, diskTable);
      expect(selectTabularRunTargets(diskTable, 'failed').some(t => t.docPath === docs[1] && t.columnId === 'law')).toBe(true);
      expect(selectTabularRunTargets(diskTable, 'pending').some(t => t.docPath === docs[1] && t.columnId === 'law')).toBe(true);

      // 2b: Delete during an active run must NOT be resurrected by aborted workers
      const runForDelete = await rpcCall<{ runId: string }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        concurrency: 1,
      });
      expect(runForDelete.ok).toBe(true);
      await new Promise(r => setTimeout(r, 80));

      const delRes = await rpcCall<{ deleted: boolean }>(daemon, 'tables.delete', { matterId: matter.id, tableId });
      expect(delRes.ok).toBe(true);
      expect(delRes.result!.deleted).toBe(true);

      const tableFile = `matters/${matter.id}/tables/${tableId}.json`;
      expect(daemon.engine.workspace.exists(tableFile)).toBe(false);
      await new Promise(r => setTimeout(r, 500));
      expect(daemon.engine.workspace.exists(tableFile)).toBe(false);
      const listAfter = await rpcCall<{ tables: TabularTableSummary[] }>(daemon, 'tables.list', {
        matterId: matter.id,
      });
      expect(listAfter.result!.tables).toHaveLength(0);
    } finally {
      ws.close();
    }
  });

  test('REGRESSION (Defect 3): truncated >180k document records partial textStatus + extractionNotes, downgrades notFound to needs_review, and exports coverage', async () => {
    const root = mkTempDir('counsel-tabular-truncated-');
    const driver: ProviderDriver = {
      id: 'fake:trunc-reader',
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
      async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
        const u = req.messages.find(m => m.role === 'user')?.content ?? '';
        const payload = u.includes('capped at $7,000,000')
          ? { value: '$7M', notFound: false, confidence: 'high', citations: [{ quote: 'capped at $7,000,000' }] }
          : { value: null, notFound: true, confidence: 'high', citations: [] };
        const text = JSON.stringify(payload);
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
      },
    };

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'Truncated Doc Regression', locality: 'standard' });
    const docPath = `matters/${matter.id}/originals/long.txt`;
    daemon.engine.workspace.writeText(
      docPath,
      `${'Recital text goes here.\n\n'.repeat(8000)}Liability is capped at $7,000,000 in aggregate.`,
    );

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'Long Contract Matrix',
      columns: [{ id: 'cap', label: 'Cap', prompt: 'cap?' }],
      docPaths: [docPath],
    });
    const tableId = created.result!.table.id;

    const ws = await connectWsEvents(daemon);
    try {
      const runRes = await rpcCall<{ runId: string }>(daemon, 'tables.run', { matterId: matter.id, tableId });
      expect(runRes.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === runRes.result!.runId,
      );

      const tbl = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table;
      const row = tbl.rows[0]!;
      expect(row.textStatus).toBe('partial');
      expect(row.extractionNotes.length).toBeGreaterThan(0);
      expect(row.extractionNotes[0]).toContain('180,000');

      const cell = row.cells['cap']!;
      expect(cell.verificationStatus).toBe('needs_review');
      expect(cell.grounding?.reason).toContain('180,000');

      // Coverage note must appear in BOTH CSV and XLSX exports
      const csvRes = await rpcCall<{ contentBase64: string }>(daemon, 'tables.export', {
        matterId: matter.id,
        tableId,
        format: 'csv',
      });
      const csv = Buffer.from(csvRes.result!.contentBase64, 'base64').toString('utf8');
      expect(csv).toContain('Document Coverage');
      expect(csv).toContain('Partial:');
      expect(csv).toContain('180,000');
      expect(csv).toContain('NEEDS_REVIEW');

      const xlsxRes = await rpcCall<{ contentBase64: string }>(daemon, 'tables.export', {
        matterId: matter.id,
        tableId,
        format: 'xlsx',
      });
      const entries = readZipArchive(new Uint8Array(Buffer.from(xlsxRes.result!.contentBase64, 'base64')));
      const sheet1 = new TextDecoder().decode(entries['xl/worksheets/sheet1.xml']!);
      const sheet2 = new TextDecoder().decode(entries['xl/worksheets/sheet2.xml']!);
      expect(sheet1).toContain('Partial:');
      expect(sheet2).toContain('Partial:');
      expect(sheet2).toContain('180,000');
    } finally {
      ws.close();
    }
  });

  test('REGRESSION (Defect 4): real multi-page PDF produces accurate page locators via extractPdfForModel pageOffsets (immune to spoofed markers)', async () => {
    const pages = [
      '--- Page 99 --- First page recitals.',
      'Second page payment terms.',
      'Third page governed by Delaware law.',
    ];
    const objs: string[] = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    pages.forEach(t => {
      const c = `BT /F1 12 Tf 72 700 Td (${t}) Tj ET`;
      objs.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length + 2} 0 R >>`,
        `<< /Length ${c.length} >>\nstream\n${c}\nendstream`,
      );
    });
    let pdfStr = '%PDF-1.4\n';
    const off: number[] = [];
    objs.forEach((o, i) => {
      off.push(pdfStr.length);
      pdfStr += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = pdfStr.length;
    pdfStr +=
      `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
      off.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
      `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    const pdfBytes = new TextEncoder().encode(pdfStr);

    // Direct extractor check
    const extracted = await extractPdfForModel(pdfBytes);
    expect(extracted.pageOffsets).toHaveLength(3);
    expect(extracted.pageOffsets.map(p => p.page)).toEqual([1, 2, 3]);

    // End-to-end daemon run against the real PDF
    const root = mkTempDir('counsel-tabular-pdf-locator-');
    const driver: ProviderDriver = {
      id: 'fake:pdf-reader',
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
      async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
        const u = req.messages.find(m => m.role === 'user')?.content ?? '';
        const isRecitals = u.includes('Column: Recitals');
        const payload = isRecitals
          ? {
              value: 'First page recitals',
              notFound: false,
              confidence: 'high',
              citations: [{ quote: 'First page recitals.' }],
            }
          : {
              value: 'Delaware',
              notFound: false,
              confidence: 'high',
              citations: [{ quote: 'governed by Delaware law.' }],
            };
        const text = JSON.stringify(payload);
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
      },
    };

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'PDF Locator Regression', locality: 'standard' });
    const pdfPath = `matters/${matter.id}/originals/contract.pdf`;
    daemon.engine.workspace.writeBytesExclusive(pdfPath, pdfBytes);

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'PDF Locator Matrix',
      columns: [
        { id: 'recitals', label: 'Recitals', prompt: 'recitals?' },
        { id: 'law', label: 'Governing Law', prompt: 'law?' },
      ],
      docPaths: [pdfPath],
    });
    const tableId = created.result!.table.id;

    const ws = await connectWsEvents(daemon);
    try {
      const runRes = await rpcCall<{ runId: string }>(daemon, 'tables.run', { matterId: matter.id, tableId });
      expect(runRes.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === runRes.result!.runId,
      );

      const row = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table.rows[0]!;

      // Page 3 quote gets page=3 and "Page 3" in location
      expect(row.cells['law']!.verificationStatus).toBe('green');
      expect(row.cells['law']!.citations[0]!.page).toBe(3);
      expect(row.cells['law']!.citations[0]!.location).toContain('Page 3');

      // Page 1 quote with fake "--- Page 99 ---" text still gets authoritative page=1
      expect(row.cells['recitals']!.verificationStatus).toBe('green');
      expect(row.cells['recitals']!.citations[0]!.page).toBe(1);
      expect(row.cells['recitals']!.citations[0]!.location).toContain('Page 1');
    } finally {
      ws.close();
    }
  });

  test('REGRESSION (Defect 5 & Item 6): reviewRow rejects pending/error cells and records per-cell Kernel judgments; cancel restores earlier GREEN values', async () => {
    const root = mkTempDir('counsel-tabular-rowreview-cancel-');
    const driver: ProviderDriver = {
      id: 'fake:slow-law-2',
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
      async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 140);
          req.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(req.signal.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
        if (req.signal.aborted) {
          yield { type: 'error', message: 'aborted' };
          return;
        }
        const text = JSON.stringify({
          value: 'Delaware',
          notFound: false,
          confidence: 'high',
          citations: [{ quote: 'laws of Delaware' }],
        });
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
      },
    };

    const daemon = await startDaemon({
      workspaceRoot: root,
      port: 0,
      drivers: [driver],
      defaultProviderId: driver.id,
    });
    daemons.push(daemon);

    const matter = daemon.engine.createMatter({ title: 'Row Review & Cancel Regression', locality: 'standard' });
    const docs = ['a', 'b', 'c'].map(n => `matters/${matter.id}/originals/${n}.txt`);
    for (const p of docs) daemon.engine.workspace.writeText(p, 'Governed by the laws of Delaware.');

    const created = await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.create', {
      matterId: matter.id,
      title: 'Row Review Matrix',
      columns: [
        { id: 'law', label: 'Law', prompt: 'law?' },
        { id: 'venue', label: 'Venue', prompt: 'venue?' },
      ],
      docPaths: docs,
    });
    const tableId = created.result!.table.id;

    // Defect 5a: reviewRow and reviewCell MUST reject marking never-run (pending) cells as reviewed
    const neverRunRow = await rpcCall(daemon, 'tables.reviewRow', {
      matterId: matter.id,
      tableId,
      docPath: docs[0],
      reviewStatus: 'reviewed',
    });
    expect(neverRunRow.ok).toBe(false);
    expect(neverRunRow.code).toBe('invalid_state');

    const neverRunCell = await rpcCall(daemon, 'tables.reviewCell', {
      matterId: matter.id,
      tableId,
      docPath: docs[0],
      columnId: 'law',
      reviewStatus: 'reviewed',
    });
    expect(neverRunCell.ok).toBe(false);
    expect(neverRunCell.code).toBe('invalid_state');

    const judgmentsBefore = await rpcCall<{ judgments: unknown[] }>(daemon, 'kernel.judgments', {
      matterId: matter.id,
      taskClass: 'tabular.review',
    });
    expect(judgmentsBefore.result!.judgments).toHaveLength(0);

    const ws = await connectWsEvents(daemon);
    try {
      // Run all cells to GREEN
      const run1 = await rpcCall<{ runId: string }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        concurrency: 3,
      });
      expect(run1.ok).toBe(true);
      await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run1.result!.runId,
      );

      // Defect 5b: reviewRow on extracted row MUST record a Kernel judgment per cell!
      const reviewedRow = await rpcCall<{
        row: TabularReviewTable['rows'][0];
        judgmentIds: string[];
        skippedColumnIds: string[];
      }>(daemon, 'tables.reviewRow', {
        matterId: matter.id,
        tableId,
        docPath: docs[0],
        reviewStatus: 'reviewed',
      });
      expect(reviewedRow.ok).toBe(true);
      expect(reviewedRow.result!.row.rowReviewStatus).toBe('reviewed');
      expect(reviewedRow.result!.judgmentIds).toHaveLength(2);
      expect(reviewedRow.result!.skippedColumnIds).toHaveLength(0);
      expect(reviewedRow.result!.row.cells['law']!.judgmentId).toBe(reviewedRow.result!.judgmentIds[0]);
      expect(reviewedRow.result!.row.cells['venue']!.judgmentId).toBe(reviewedRow.result!.judgmentIds[1]);

      const judgmentsAfter = await rpcCall<{ judgments: Array<{ outcome: string }> }>(
        daemon,
        'kernel.judgments',
        { matterId: matter.id, taskClass: 'tabular.review' },
      );
      expect(judgmentsAfter.result!.judgments).toHaveLength(2);
      expect(judgmentsAfter.result!.judgments.every(j => j.outcome === 'accepted_as_is')).toBe(true);

      // Item 6: Cancel mid-run MUST restore both in-flight and not-yet-started cells to earlier GREEN values
      const run2 = await rpcCall<{ runId: string }>(daemon, 'tables.run', {
        matterId: matter.id,
        tableId,
        concurrency: 1,
      });
      expect(run2.ok).toBe(true);
      await new Promise(r => setTimeout(r, 40));
      const cancelled = await rpcCall<{ cancelled: boolean }>(daemon, 'tables.cancel', {
        runId: run2.result!.runId,
      });
      expect(cancelled.ok).toBe(true);
      expect(cancelled.result!.cancelled).toBe(true);

      const finishedCancel = await ws.waitForEvent(
        e => e.event === 'table.finished' && (e.payload as { runId?: string })?.runId === run2.result!.runId,
      );
      expect((finishedCancel.payload as { status: string }).status).toBe('cancelled');

      const afterCancel = (
        await rpcCall<{ table: TabularReviewTable }>(daemon, 'tables.get', { matterId: matter.id, tableId })
      ).result!.table;
      for (const row of afterCancel.rows) {
        for (const col of afterCancel.columns) {
          expect(row.cells[col.id]!.verificationStatus).toBe('green');
          expect(row.cells[col.id]!.value).toBe('Delaware');
        }
      }
    } finally {
      ws.close();
    }
  });
});
