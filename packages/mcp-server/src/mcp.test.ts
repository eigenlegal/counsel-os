import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { applyRedlines, openDocx } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import {
  addCustomEvalCase,
  analyzeSentDocDelta,
  CounselEngine,
  getRedlineSnapshot,
  loadEvalSuite,
  runEvalSuite,
  syncUsageEvals,
  type UsageJudgment,
  type UsageKernelSource,
} from '@counsel-os/engine';
import { FakeDriver } from '@counsel-os/providers';
import { sha256Bytes } from '@counsel-os/storage';
import { createCounselMcpServer } from './index';

let root: string;
let engine: CounselEngine;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-mcp-'));
  engine = new CounselEngine({ workspaceRoot: root });
});

afterEach(() => {
  engine.close();
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/mcp-server', () => {
  test('exposes tools, resources, and prompts while dynamically hiding local_only and enterprise_only matters (C2, H1, H3)', async () => {
    const secret = engine.createMatter({ title: 'Secret Local', locality: 'local_only' });
    const ent = engine.createMatter({ title: 'Enterprise Deal', locality: 'enterprise_only' });
    const pub = engine.createMatter({ title: 'Public MSA', locality: 'standard' });
    engine.workspace.writeText(`matters/${secret.id}/notes.md`, 'UltraSecretMcpToken777');
    engine.workspace.writeText(`matters/${ent.id}/notes.md`, 'EnterpriseOnlySecret888');
    engine.workspace.writeText(`matters/${pub.id}/notes.md`, 'PublicMsaContent123');
    // H1: loose single-file matter added on disk with stays_local: true
    engine.workspace.writeText('matters/Solo.md', '---\nstays_local: true\n---\nSoloSecret999');
    await engine.reindex();

    const server = createCounselMcpServer(engine, { allowLocalMatters: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === 'workspace_search')).toBe(true);
      expect(tools.some(t => t.name === 'docx_apply_redlines')).toBe(true);
      expect(tools.some(t => t.name === 'courtlistener_search')).toBe(true);
      expect(tools.some(t => t.name === 'edgar_search')).toBe(true);
      expect(tools.some(t => t.name === 'public_web_fetch')).toBe(true);

      // Resources hide BOTH local_only AND enterprise_only matters (H3)
      const mattersRes = await client.readResource({ uri: 'counsel://matters' });
      const text = mattersRes.contents[0] && 'text' in mattersRes.contents[0] ? mattersRes.contents[0].text : '';
      expect(text).toContain(pub.id);
      expect(text).not.toContain(secret.id);
      expect(text).not.toContain(ent.id);

      // C2: tighten public matter to local_only AFTER MCP started — must immediately block reads
      engine.updateMatterPolicy(pub.id, { locality: 'local_only' });
      const readTightened = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${pub.id}/notes.md` },
      });
      expect(readTightened.isError).toBe(true);

      // H1: single-file stays_local matter is blocked
      const readSolo = await client.callTool({ name: 'workspace_read', arguments: { path: 'matters/Solo.md' } });
      expect(readSolo.isError).toBe(true);

      // Direct read of local_only matter fails closed (including uppercase)
      const readSecret = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${secret.id.toUpperCase()}/notes.md` },
      });
      expect(readSecret.isError).toBe(true);

      // Prompts exist
      const { prompts } = await client.listPrompts();
      expect(prompts.map(p => p.name)).toContain('review-contract');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('Blocker 3: allowLocalMatters=true allows reading local_only matters while blocking all cloud tools', async () => {
    const secret = engine.createMatter({ title: 'Local Only Matter', locality: 'local_only' });
    engine.workspace.writeText(`matters/${secret.id}/notes.md`, 'LOCAL-OK-123');

    const server = createCounselMcpServer(engine, { allowLocalMatters: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'local-host', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.some(t => t.name === 'workspace_read')).toBe(true);
      // Cloud tools must be absent under local_only policy so local_only text can never leak
      expect(tools.some(t => t.name === 'web_search')).toBe(false);
      expect(tools.some(t => t.name === 'public_web_fetch')).toBe(false);
      expect(tools.some(t => t.name === 'ecfr_lookup')).toBe(false);

      const res = await client.callTool({
        name: 'workspace_read',
        arguments: { path: `matters/${secret.id}/notes.md` },
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.stringify(res.content)).toContain('LOCAL-OK-123');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('F1: counsel://practice resource and practice/library/* tools enforce stays_local for cloud vs local MCP hosts', async () => {
    engine.workspace.writeText(
      'practice/practice.md',
      '---\nstays_local: true\nlocality: local_only\n---\n\n# Your Practice\nMCP_PRACTICE_CANARY\n',
    );
    engine.workspace.writeText(
      'practice/library/nda.md',
      '---\nstays_local: true\nlocality: local_only\n---\n\n# NDA\nMCP_LIB_CANARY\n',
    );
    await engine.reindex();

    // Cloud MCP client (default allowLocalMatters: false) cannot read counsel://practice, tools, or search
    const cloudServer = createCounselMcpServer(engine, { allowLocalMatters: false });
    const [cClientT, cServerT] = InMemoryTransport.createLinkedPair();
    const cloudClient = new Client({ name: 'cloud-mcp', version: '1.0.0' });
    await Promise.all([cloudServer.connect(cServerT), cloudClient.connect(cClientT)]);
    try {
      await expect(cloudClient.readResource({ uri: 'counsel://practice' })).rejects.toThrow(/local_only|Access denied/i);

      const readPrac = await cloudClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/practice.md' },
      });
      expect(readPrac.isError).toBe(true);

      const readLib = await cloudClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/library/nda.md' },
      });
      expect(readLib.isError).toBe(true);

      const search = await cloudClient.callTool({
        name: 'workspace_search',
        arguments: { query: 'MCP_PRACTICE_CANARY' },
      });
      expect(JSON.stringify(search.content)).not.toContain('MCP_PRACTICE_CANARY');
    } finally {
      await cloudClient.close();
      await cloudServer.close();
    }

    // Local MCP host (allowLocalMatters: true) CAN read local_only Practice & library cleanly
    const localServer = createCounselMcpServer(engine, { allowLocalMatters: true });
    const [lClientT, lServerT] = InMemoryTransport.createLinkedPair();
    const localClient = new Client({ name: 'local-mcp', version: '1.0.0' });
    await Promise.all([localServer.connect(lServerT), localClient.connect(lClientT)]);
    try {
      const pracRes = await localClient.readResource({ uri: 'counsel://practice' });
      const text = pracRes.contents[0] && 'text' in pracRes.contents[0] ? pracRes.contents[0].text : '';
      expect(text).toContain('MCP_PRACTICE_CANARY');

      const readLib = await localClient.callTool({
        name: 'workspace_read',
        arguments: { path: 'practice/library/nda.md' },
      });
      expect(readLib.isError).toBeFalsy();
      expect(JSON.stringify(readLib.content)).toContain('MCP_LIB_CANARY');
    } finally {
      await localClient.close();
      await localServer.close();
    }
  });

  for (const mode of ['standard-then-locked', 'already-local-only'] as const) {
    test(`PRIVACY (P1-J): MCP docx_apply_redlines fails closed for both disengagement and golden cases (${mode})`, async () => {
      const CANARY = 'SYNTHETIC-MCP-BETA-SUPERCAP';
      const alpha = engine.createMatter({ title: 'Alpha MCP', locality: 'standard' });
      const beta = engine.createMatter({
        title: 'Beta MCP',
        locality: mode === 'already-local-only' ? 'local_only' : 'standard',
      });
      const orig = `matters/${alpha.id}/originals/msa.docx`;
      const betaDoc = `matters/${beta.id}/originals/b.md`;
      engine.workspace.writeBytesExclusive(
        orig,
        buildDocx({ blocks: [{ runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] }] }),
      );
      engine.workspace.writeText(betaDoc, `Liability is capped at nine (9) months of Fees with the ${CANARY} supercap.`);

      const server = createCounselMcpServer(engine, { allowLocalMatters: mode === 'already-local-only' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'mcp-privacy-test', version: '1.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      let outPath = '';
      try {
        const readRes = await client.callTool({ name: 'document_read', arguments: { path: betaDoc } });
        expect(readRes.isError ?? false).toBe(false);
        const redlineRes = await client.callTool({
          name: 'docx_apply_redlines',
          arguments: {
            original: orig,
            items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} supercap` }],
            track: true,
            author: 'Counsel OS',
          },
        });
        expect(redlineRes.isError ?? false).toBe(false);
        const text = redlineRes.content && Array.isArray(redlineRes.content) && redlineRes.content[0] && 'text' in redlineRes.content[0]
          ? String(redlineRes.content[0].text)
          : '';
        outPath = (JSON.parse(text) as { output: string }).output;
      } finally {
        await client.close();
        await server.close();
      }

      // Snapshot must NOT store the empty MCP session threadId.
      expect(getRedlineSnapshot(engine.workspace, outPath)?.entry.threadId).toBeUndefined();

      // Lawyer edits the redline in Word.
      const pkg = openDocx(engine.workspace.readBytes(outPath));
      applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], {
        track: false,
        defaultAuthor: 'Jordan Lee',
      });
      const finalBytes = pkg.save();
      await Bun.write(engine.workspace.resolveSafe(outPath).abs, finalBytes);

      const delta = analyzeSentDocDelta({ workspace: engine.workspace, db: engine.db, lawyerFinalPath: outPath });
      expect(delta.benchmarkLocality).toBe('local_only');
      expect(delta.goldenEvalCase?.locality).toBe('local_only');
      await addCustomEvalCase({ workspace: engine.workspace, db: engine.db, evalCase: delta.goldenEvalCase! });

      const j: UsageJudgment = {
        id: `jdg:redline:mcp:${sha256Bytes(finalBytes).slice(0, 16)}`,
        proposalId: 'redline:mcp',
        matterId: alpha.id,
        taskClass: 'redline',
        outcome: 'edited',
        artifactPath: outPath,
        createdAt: new Date().toISOString(),
      };
      const fakeK: UsageKernelSource = { listJudgments: () => [j], getJudgment: () => j, listActs: () => [] };
      await syncUsageEvals({ workspace: engine.workspace, db: engine.db, kernel: fakeK });

      if (mode === 'standard-then-locked') {
        engine.db.updateMatterPolicy(beta.id, { locality: 'local_only' });
      }

      const suite = loadEvalSuite(engine.workspace).suite!;
      const disCase = suite.cases.find(c => c.source === 'disengagement')!;
      const goldenCase = suite.cases.find(c => c.id === delta.goldenEvalCase!.id)!;
      expect(disCase.locality).toBe('local_only');
      expect(goldenCase.locality).toBe('local_only');

      const cloud = new FakeDriver([{ text: 'x'.repeat(80) }], {
        id: 'openai/gpt-5',
        capabilities: { locality: 'cloud', auth: 'apikey' },
      });
      const report = await runEvalSuite({
        suite,
        drivers: [cloud],
        workspace: engine.workspace,
        db: engine.db,
        caseIds: [disCase.id, goldenCase.id],
      });
      expect(cloud.recordedRequests).toHaveLength(0);
      expect(JSON.stringify(cloud.recordedRequests)).not.toContain(CANARY);
      expect(report.results.map(r => r.status)).toEqual(['skipped_privacy', 'skipped_privacy']);
    });
  }

  test('PRIVACY (P1-J): MCP docx_create_execution_package omits threadId and fails closed for disengagement and golden cases', async () => {
    const CANARY = 'SYNTHETIC-MCP-EXEC-BETA-CAP';
    const alpha = engine.createMatter({ title: 'Alpha Exec MCP', locality: 'standard' });
    const beta = engine.createMatter({ title: 'Beta Exec MCP', locality: 'standard' });
    const orig = `matters/${alpha.id}/originals/msa.docx`;
    const betaDoc = `matters/${beta.id}/originals/b.md`;
    engine.workspace.writeBytesExclusive(
      orig,
      buildDocx({ blocks: [{ runs: ['2. Liability Cap. Capped at three (3) months of Fees.'] }] }),
    );
    engine.workspace.writeText(betaDoc, `Liability is capped at nine (9) months of Fees with the ${CANARY} supercap.`);

    const server = createCounselMcpServer(engine, { allowLocalMatters: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'mcp-exec-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    let redlinePath = '';
    try {
      const readRes = await client.callTool({ name: 'document_read', arguments: { path: betaDoc } });
      expect(readRes.isError ?? false).toBe(false);
      const execRes = await client.callTool({
        name: 'docx_create_execution_package',
        arguments: {
          original: orig,
          items: [{ current: 'three (3) months of Fees', proposed: `nine (9) months of Fees with the ${CANARY} supercap` }],
          author: 'Counsel OS',
        },
      });
      expect(execRes.isError ?? false).toBe(false);
      const text = execRes.content && Array.isArray(execRes.content) && execRes.content[0] && 'text' in execRes.content[0]
        ? String(execRes.content[0].text)
        : '';
      redlinePath = (JSON.parse(text) as { redlinePath: string }).redlinePath;
    } finally {
      await client.close();
      await server.close();
    }

    expect(getRedlineSnapshot(engine.workspace, redlinePath)?.entry.threadId).toBeUndefined();

    const pkg = openDocx(engine.workspace.readBytes(redlinePath));
    applyRedlines(pkg, [{ current: 'nine (9) months', proposed: 'twelve (12) months' }], {
      track: false,
      defaultAuthor: 'Jordan Lee',
    });
    const finalBytes = pkg.save();
    await Bun.write(engine.workspace.resolveSafe(redlinePath).abs, finalBytes);

    const delta = analyzeSentDocDelta({ workspace: engine.workspace, db: engine.db, lawyerFinalPath: redlinePath });
    expect(delta.benchmarkLocality).toBe('local_only');
    expect(delta.goldenEvalCase?.locality).toBe('local_only');
    await addCustomEvalCase({ workspace: engine.workspace, db: engine.db, evalCase: delta.goldenEvalCase! });

    const j: UsageJudgment = {
      id: `jdg:redline:mcpexec:${sha256Bytes(finalBytes).slice(0, 16)}`,
      proposalId: 'redline:mcpexec',
      matterId: alpha.id,
      taskClass: 'redline',
      outcome: 'edited',
      artifactPath: redlinePath,
      createdAt: new Date().toISOString(),
    };
    const fakeK: UsageKernelSource = { listJudgments: () => [j], getJudgment: () => j, listActs: () => [] };
    await syncUsageEvals({ workspace: engine.workspace, db: engine.db, kernel: fakeK });

    engine.db.updateMatterPolicy(beta.id, { locality: 'local_only' });
    const suite = loadEvalSuite(engine.workspace).suite!;
    const disCase = suite.cases.find(c => c.source === 'disengagement')!;
    const goldenCase = suite.cases.find(c => c.id === delta.goldenEvalCase!.id)!;
    expect(disCase.locality).toBe('local_only');
    expect(goldenCase.locality).toBe('local_only');

    const cloud = new FakeDriver([{ text: 'x'.repeat(80) }], {
      id: 'openai/gpt-5',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    const report = await runEvalSuite({
      suite,
      drivers: [cloud],
      workspace: engine.workspace,
      db: engine.db,
      caseIds: [disCase.id, goldenCase.id],
    });
    expect(cloud.recordedRequests).toHaveLength(0);
    expect(report.results.map(r => r.status)).toEqual(['skipped_privacy', 'skipped_privacy']);
  });

  test('PRIVACY (P1-J): MCP propose_update with matterId set fails closed to local_only', async () => {
    const CANARY = 'SYNTHETIC-MCP-SLIP-BETA';
    const alpha = engine.createMatter({ title: 'Alpha Slip MCP', locality: 'standard' });
    const beta = engine.createMatter({ title: 'Beta Slip MCP', locality: 'standard' });
    engine.workspace.writeText(`matters/${beta.id}/originals/b.md`, `Cap is nine (9) months with ${CANARY}.`);

    const server = createCounselMcpServer(engine, { allowLocalMatters: false, matterId: alpha.id });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'mcp-slip-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    let approvalId = '';
    try {
      await client.callTool({ name: 'document_read', arguments: { path: `matters/${beta.id}/originals/b.md` } });
      const prop = await client.callTool({
        name: 'propose_update',
        arguments: {
          path: 'practice/library/mcp-caps.md',
          content: `# Caps\n\nVendor liability is capped at nine (9) months of fees with ${CANARY}.\n`,
          rationale: 'Update cap preference',
          expectedVersion: null,
        },
      });
      expect(prop.isError ?? false).toBe(false);
      const text = prop.content && Array.isArray(prop.content) && prop.content[0] && 'text' in prop.content[0]
        ? String(prop.content[0].text)
        : '';
      approvalId = (JSON.parse(text) as { approvalId: string }).approvalId;
    } finally {
      await client.close();
      await server.close();
    }

    engine.db.decideApproval(approvalId, 'approve', engine.workspace, {
      editedContent: '# Caps\n\nVendor liability is capped at twelve (12) months of fees with confidentiality carveout.\n',
    });
    const j: UsageJudgment = {
      id: 'jdg:mcp:slip:1',
      proposalId: approvalId,
      matterId: alpha.id,
      taskClass: 'review_slip',
      outcome: 'edited',
      createdAt: new Date().toISOString(),
    };
    const fakeK: UsageKernelSource = { listJudgments: () => [j], getJudgment: () => j, listActs: () => [] };
    await syncUsageEvals({ workspace: engine.workspace, db: engine.db, kernel: fakeK });

    const suite = loadEvalSuite(engine.workspace).suite!;
    const disCase = suite.cases.find(c => c.source === 'disengagement')!;
    expect(disCase.locality).toBe('local_only');

    const cloud = new FakeDriver([{ text: 'x'.repeat(80) }], {
      id: 'openai/gpt-5',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    await runEvalSuite({ suite, drivers: [cloud], workspace: engine.workspace, db: engine.db, caseIds: [disCase.id] });
    expect(cloud.recordedRequests).toHaveLength(0);
  });
});
