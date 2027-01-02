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
import { createSampleMutualNdaDocx, readZipArchive } from '@counsel-os/documents';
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
});
