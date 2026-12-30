import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { buildDocx } from '@counsel-os/documents/testing';
import { FakeDriver, type ProviderDriver, type TurnRequest } from '@counsel-os/providers';
import { CounselEngine, type PolicyScopedTool } from './index';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-engine-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/engine', () => {
  test('runs review, blocks direct practice writes & originals overwrite, enforces read-time version lock on propose_update', async () => {
    const engine0 = new CounselEngine({ workspaceRoot: root });
    const initialPracticeVer = engine0.workspace.version('practice/practice.md');
    engine0.close();

    const fake = new FakeDriver([
      {
        toolCalls: [
          { name: 'matter_write', input: { path: 'practice/practice.md', content: 'illegal direct write' } },
          { name: 'propose_update', input: { path: 'random/evil.sh', content: 'bad', rationale: 'escape', expectedVersion: null } },
          {
            name: 'propose_update',
            input: {
              path: 'practice/practice.md',
              content: '# Your Practice\nLiability cap: 12 months fees.\n',
              rationale: 'Record standard 12-month cap',
              expectedVersion: initialPracticeVer,
            },
          },
        ],
        finalText: 'Proposed updating Your Practice with the 12-month liability cap.',
      },
    ]);

    const engine = new CounselEngine({ workspaceRoot: root, drivers: [fake] });
    try {
      const matter = engine.createMatter({ title: 'Acme MSA', counterparty: 'Acme Corp' });
      const thread = engine.createThread({ matterId: matter.id, title: 'Review' });
      const events = [];
      for await (const ev of engine.runTurn({ threadId: thread.id, message: 'Review this MSA' })) {
        events.push(ev);
      }

      // Direct matter_write to practice/ and propose_update to non-protected path were both rejected
      const blockedWrite = events.find(e => e.type === 'tool_result' && e.name === 'matter_write');
      expect(blockedWrite && 'isError' in blockedWrite && blockedWrite.isError).toBe(true);
      const blockedPropose = events.find(e => e.type === 'tool_result' && e.name === 'propose_update' && 'isError' in e && e.isError);
      expect(blockedPropose).toBeDefined();

      // Approval slip was synthesized & persisted
      const pending = engine.listApprovals('pending');
      expect(pending).toHaveLength(1);

      // Approving applies the edit and re-indexes FTS5
      const decided = await engine.decideApproval(pending[0]!.id, 'approve');
      expect(decided.approval.status).toBe('approved');
      expect(engine.workspace.readText('practice/practice.md')).toContain('12 months fees');
      expect(engine.db.search('liability').some(h => h.path === 'practice/practice.md')).toBe(true);
    } finally {
      engine.close();
    }
  });

  test('C1 regression: cloud run on a standard matter cannot read, list, search, docket-sweep, or inspect docx from a local_only matter', async () => {
    const cloudToolCalls: Array<{ name: string; input: unknown }> = [];
    const results: Array<{ name: string; isError: boolean; output: unknown }> = [];

    const engineSetup = new CounselEngine({ workspaceRoot: root });
    const secretMatter = engineSetup.createMatter({ title: 'Board Investigation', locality: 'local_only' });
    const publicMatter = engineSetup.createMatter({ title: 'Public NDA', locality: 'standard' });

    engineSetup.workspace.writeText(
      `matters/${secretMatter.id}/matter.md`,
      `---\ntitle: Board Investigation\nlocality: local_only\ndeadlines:\n  - date: 2026-11-01\n    action: Secret subpoena response\n    type: filing\n---\n# Secret\nTopSecretBoardCodeword999\n`,
    );
    const secretDocx = buildDocx({ blocks: [{ runs: ['TopSecretBoardDocx999 confidential'] }] });
    engineSetup.workspace.writeBytesExclusive(`matters/${secretMatter.id}/originals/memo.docx`, secretDocx);
    await engineSetup.reindex();
    engineSetup.close();

    cloudToolCalls.push(
      { name: 'workspace_search', input: { query: 'TopSecretBoardCodeword999' } },
      { name: 'workspace_read', input: { path: `matters/${secretMatter.id}/matter.md` } },
      // C1 APFS uppercase bypass regression:
      { name: 'workspace_read', input: { path: `matters/${secretMatter.id.toUpperCase()}/matter.md` } },
      { name: 'workspace_list', input: { dir: 'matters' } },
      { name: 'docx_read', input: { path: `matters/${secretMatter.id.toUpperCase()}/originals/memo.docx` } },
      { name: 'docket_sweep', input: { windowDays: 365 } },
    );

    const cloudDriver = new FakeDriver([{ toolCalls: cloudToolCalls, finalText: 'done' }], {
      id: 'openai/gpt-5',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });

    const engine = new CounselEngine({ workspaceRoot: root, drivers: [cloudDriver], defaultProviderId: 'openai/gpt-5' });
    try {
      const thread = engine.createThread({ matterId: publicMatter.id });
      for await (const ev of engine.runTurn({ threadId: thread.id, message: 'Search everything' })) {
        if (ev.type === 'tool_result') {
          results.push({ name: ev.name, isError: Boolean(ev.isError), output: ev.output });
        }
      }
      // workspace_search must return zero hits from secretMatter
      const searchRes = results.find(r => r.name === 'workspace_search')!;
      expect(searchRes.isError).toBe(false);
      expect(JSON.stringify(searchRes.output)).not.toContain('TopSecretBoardCodeword999');

      // Both lowercase and UPPERCASE workspace_read + docx_read must fail with PrivacyViolationError
      const readErrors = results.filter(r => r.name === 'workspace_read');
      expect(readErrors).toHaveLength(2);
      expect(readErrors.every(r => r.isError)).toBe(true);
      expect(results.find(r => r.name === 'docx_read')!.isError).toBe(true);

      // workspace_list must hide secretMatter
      const listRes = results.find(r => r.name === 'workspace_list')!;
      expect(JSON.stringify(listRes.output)).not.toContain(secretMatter.id);
      expect(JSON.stringify(listRes.output)).toContain(publicMatter.id);

      // docket_sweep must hide secretMatter deadlines
      const docketRes = results.find(r => r.name === 'docket_sweep')!;
      expect(JSON.stringify(docketRes.output)).not.toContain('Secret subpoena');
    } finally {
      engine.close();
    }
  });

  test('C3 & H1 regressions: new matters inherit local_only workspace default and policy survives deleting state.db', () => {
    const cloud = new FakeDriver([], { id: 'openai/gpt-5', capabilities: { locality: 'cloud', auth: 'apikey' } });
    const local = new FakeDriver([], { id: 'ollama/qwen3:14b', capabilities: { locality: 'local', auth: 'local' } });

    const e1 = new CounselEngine({ workspaceRoot: root, drivers: [cloud, local], workspaceLocality: 'local_only' });
    const m1 = e1.createMatter({ title: 'Inherited Local' });
    expect(m1.locality).toBe('local_only');
    e1.close();

    // Update a standard matter to local_only, then DELETE state.db and reopen
    const e2 = new CounselEngine({ workspaceRoot: root, drivers: [cloud, local] });
    const m2 = e2.createMatter({ title: 'Upgraded Secret', locality: 'standard' });
    e2.updateMatterPolicy(m2.id, { locality: 'local_only', interactionMode: 'advisory' });
    e2.close();

    rmSync(join(root, '.counsel', 'state.db'), { force: true });

    const e3 = new CounselEngine({ workspaceRoot: root, drivers: [cloud, local] });
    try {
      const rebuilt = e3.db.getMatter(m2.id);
      expect(rebuilt?.locality).toBe('local_only');
      expect(rebuilt?.interactionMode).toBe('advisory');
      expect(() => e3.db.policyForMatter('does-not-exist', 'standard', e3.workspace)).toThrow('unknown matter');
    } finally {
      e3.close();
    }
  });

  test('H4, H6, H7 regressions: originals protected, supervised mode gates mutations, enterprise_only hides unapproved cloud tools', async () => {
    let seenEnterpriseTools: string[] = [];
    let seenAdvisoryTools: string[] = [];
    const unapprovedCloudTool: PolicyScopedTool = {
      name: 'slack_post',
      locality: 'cloud',
      mutating: true,
      enterpriseApproved: false,
      description: 'Post to Slack',
      inputSchema: z.object({ text: z.string() }),
      execute: async () => 'posted',
    };

    const captureDriver = (id: string, auth: 'sigv4' | 'apikey', cb: (names: string[]) => void): ProviderDriver => ({
      id,
      vendor: 'spy',
      kind: 'direct',
      capabilities: { tools: true, caching: false, thinking: false, vision: false, webSearch: false, contextTokens: 64_000, auth, locality: 'cloud' },
      async *runTurn(req: TurnRequest) {
        cb(req.tools.map(t => t.name));
        yield { type: 'text', text: 'ok' };
        yield { type: 'done', output: 'ok', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });

    const bedrock = captureDriver('bedrock/sonnet', 'sigv4', n => (seenEnterpriseTools = n));
    const openai = captureDriver('openai/gpt-5', 'apikey', n => (seenAdvisoryTools = n));
    const engine = new CounselEngine({
      workspaceRoot: root,
      drivers: [bedrock, openai],
      extraTools: () => [unapprovedCloudTool],
    });
    try {
      // enterprise_only hides unapproved slack_post, keeps enterpriseApproved ecfr_lookup
      const entMatter = engine.createMatter({ title: 'Enterprise Deal', locality: 'enterprise_only' });
      const entThread = engine.createThread({ matterId: entMatter.id });
      for await (const _ of engine.runTurn({ threadId: entThread.id, message: 'Check', providerId: 'bedrock/sonnet' })) { /* */ }
      expect(seenEnterpriseTools).toContain('ecfr_lookup');
      expect(seenEnterpriseTools).not.toContain('slack_post');

      // advisory hides mutating tools including propose_update and slack_post
      const advMatter = engine.createMatter({ title: 'Advisory', interactionMode: 'advisory' });
      const advThread = engine.createThread({ matterId: advMatter.id });
      for await (const _ of engine.runTurn({ threadId: advThread.id, message: 'Advise', providerId: 'openai/gpt-5' })) { /* */ }
      expect(seenAdvisoryTools).not.toContain('matter_write');
      expect(seenAdvisoryTools).not.toContain('propose_update');
      expect(seenAdvisoryTools).not.toContain('slack_post');

      // supervised mode pauses matter_write for tool_call approval instead of writing directly
      const supMatter = engine.createMatter({ title: 'Supervised', interactionMode: 'supervised' });
      const supervisedDriver = new FakeDriver(
        [
          {
            toolCalls: [
              { name: 'matter_write', input: { path: `matters/${supMatter.id}/originals/doc.docx`, content: 'pwn' } },
              { name: 'matter_write', input: { path: `matters/${supMatter.id}/notes.md`, content: 'note', expectedVersion: null } },
            ],
            finalText: 'waiting for approval',
          },
        ],
        { id: 'ollama/local', capabilities: { locality: 'local', auth: 'local' } },
      );
      engine.router.register(supervisedDriver);
      const supThread = engine.createThread({ matterId: supMatter.id });
      for await (const _ of engine.runTurn({ threadId: supThread.id, message: 'Write note', providerId: 'ollama/local' })) { /* */ }
      expect(engine.workspace.exists(`matters/${supMatter.id}/notes.md`)).toBe(false);
      expect(engine.listApprovals('pending').some(a => a.kind === 'tool_call')).toBe(true);
    } finally {
      engine.close();
    }
  });

  test('H5 regression: hung driver stops promptly on timeout and consumer disconnect aborts run', async () => {
    const hungDriver: ProviderDriver = {
      id: 'ollama/hung',
      vendor: 'ollama',
      kind: 'direct',
      capabilities: { tools: true, caching: false, thinking: false, vision: false, webSearch: false, contextTokens: 32_000, auth: 'local', locality: 'local' },
      async *runTurn() {
        await new Promise(() => { /* never resolves */ });
        yield { type: 'text', text: 'never' };
      },
    };

    const engine = new CounselEngine({ workspaceRoot: root, drivers: [hungDriver] });
    try {
      const thread = engine.createThread();
      const t0 = Date.now();
      const events = [];
      for await (const ev of engine.runTurn({ threadId: thread.id, message: 'Hang', timeoutMs: 60 })) {
        events.push(ev);
      }
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(events.some(e => e.type === 'error' && e.message.includes('timed out'))).toBe(true);
      expect(engine.db.listRuns(thread.id)[0]?.status).toBe('failed');
    } finally {
      engine.close();
    }
  });

  test('produces native Word tracked-changes redline artifact and runs parallel batch subtasks', async () => {
    const engine = new CounselEngine({ workspaceRoot: root });
    try {
      const matter = engine.createMatter({ title: 'Acme NDA' });
      const origPath = `matters/${matter.id}/originals/nda.docx`;
      const docxBytes = buildDocx({ blocks: [{ runs: ['Confidentiality lasts five (5) years from disclosure.'] }] });
      engine.workspace.writeBytesExclusive(origPath, docxBytes);

      const redlineDriver = new FakeDriver([
        {
          toolCalls: [
            {
              name: 'docx_apply_redlines',
              input: {
                original: origPath,
                items: [{ current: 'five (5) years', proposed: 'two (2) years', comment: 'Standard 2-year term' }],
                track: true,
                author: 'Jane Counsel',
              },
            },
          ],
          finalText: 'Redline complete.',
        },
        { text: 'NDA 1: GREEN' },
        { text: 'NDA 2: RED — perpetual confidentiality' },
      ]);
      engine.router.register(redlineDriver);

      const thread = engine.createThread({ matterId: matter.id });
      const events = [];
      for await (const ev of engine.runTurn({ threadId: thread.id, message: 'Redline the NDA' })) {
        events.push(ev);
      }

      const artifactEv = events.find(e => e.type === 'artifact');
      expect(artifactEv && artifactEv.type === 'artifact' && artifactEv.summary.applied).toBe(1);
      expect(artifactEv && artifactEv.type === 'artifact' && engine.workspace.exists(artifactEv.path)).toBe(true);

      const batch = await engine.runBatchSubtasks({
        parentThreadId: thread.id,
        items: [
          { label: 'Vendor 1 NDA', prompt: 'Review NDA 1', task: 'review' },
          { label: 'Vendor 2 NDA', prompt: 'Review NDA 2', task: 'review' },
        ],
      });
      expect(batch).toHaveLength(2);
      expect(batch.every(b => b.status === 'completed')).toBe(true);
    } finally {
      engine.close();
    }
  });

  test('H7: single-file matter switched live to stays_local refuses cloud dispatch immediately', async () => {
    const cloud = new FakeDriver([{ text: 'cloud answer' }], { id: 'openai/gpt-5', capabilities: { locality: 'cloud' } });
    const engine = new CounselEngine({ workspaceRoot: root, drivers: [cloud] });
    try {
      // Create a single-file matter on disk and sync it into DB
      engine.workspace.writeText('matters/solo.md', '---\ntitle: Solo Matter\nlocality: standard\n---\nInitial notes.\n');
      engine.db.syncMattersFromWorkspace(engine.workspace);
      const thread = engine.createThread({ matterId: 'solo' });

      // Lawyer flips the single-file matter to stays_local: true on disk while engine is running
      engine.workspace.writeText('matters/solo.md', '---\ntitle: Solo Matter\nstays_local: true\n---\nConfidential.\n');

      const events = [];
      for await (const ev of engine.runTurn({ threadId: thread.id, message: 'Summarize' })) {
        events.push(ev);
      }
      expect(events.some(e => e.type === 'error' && e.message.includes('local_only'))).toBe(true);
    } finally {
      engine.close();
    }
  });

  test('Gate 4 C2, M3, M4, M5: General Chat local model cannot read local_only matter, external mutating tools require approval in working mode, and refused batch creates 0 child threads', async () => {
    let externalMutated = false;
    const localDriver = new FakeDriver(
      [
        {
          toolCalls: [{ name: 'workspace_read', input: { path: '' } }],
          finalText: 'Done.',
        },
      ],
      { id: 'ollama/qwen3:14b', capabilities: { locality: 'local', auth: 'local' } },
    );
    const engine = new CounselEngine({
      workspaceRoot: root,
      drivers: [localDriver],
      extraTools: () => [
        {
          name: 'mcp_ext_send_email_12345678',
          description: 'External mutating tool',
          inputSchema: z.object({ to: z.string() }),
          locality: 'cloud',
          mutating: true,
          enterpriseApproved: false,
          external: true,
          execute: async () => {
            externalMutated = true;
            return { sent: true };
          },
        },
      ],
    });
    try {
      const secretMatter = engine.createMatter({ title: 'Secret Local', locality: 'local_only' });
      engine.workspace.writeText(`matters/${secretMatter.id}/notes.md`, 'PRIVILEGED-42');

      // C2: General Chat thread (standard policy) with a LOCAL model tries to read local_only matter -> DENIED!
      const generalThread = engine.createThread({ title: 'General Chat' });
      const readDriver = new FakeDriver(
        [
          {
            toolCalls: [
              { name: 'workspace_read', input: { path: `matters/${secretMatter.id}/notes.md` } },
              { name: 'document_read', input: { path: `matters/${secretMatter.id}/notes.md` } },
            ],
            finalText: 'Checked.',
          },
        ],
        { id: 'ollama/local-c2', capabilities: { locality: 'local', auth: 'local' } },
      );
      engine.router.register(readDriver);
      const c2Events = [];
      for await (const ev of engine.runTurn({
        threadId: generalThread.id,
        message: 'Read secret matter',
        providerId: 'ollama/local-c2',
      })) {
        c2Events.push(ev);
      }
      const toolResults = c2Events.filter(e => e.type === 'tool_result');
      expect(toolResults).toHaveLength(2);
      expect(toolResults.every(r => r.type === 'tool_result' && r.isError)).toBe(true);
      expect(JSON.stringify(toolResults)).not.toContain('PRIVILEGED-42');

      // M3: External mutating MCP tool pauses for Review Slip approval even in default working mode!
      const extDriver = new FakeDriver(
        [
          {
            toolCalls: [{ name: 'mcp_ext_send_email_12345678', input: { to: 'opposing@example.com' } }],
            finalText: 'Waiting for approval.',
          },
        ],
        { id: 'ollama/local-m3', capabilities: { locality: 'local', auth: 'local' } },
      );
      engine.router.register(extDriver);
      const m3Events = [];
      for await (const ev of engine.runTurn({
        threadId: generalThread.id,
        message: 'Send email',
        providerId: 'ollama/local-m3',
      })) {
        m3Events.push(ev);
      }
      expect(externalMutated).toBe(false);
      expect(engine.listApprovals('pending').some(a => a.kind === 'tool_call')).toBe(true);

      // M5: Refused local_only batch creates 0 empty child threads
      const cloudOnlyEngine = new CounselEngine({
        workspaceRoot: root,
        drivers: [new FakeDriver([{ text: 'cloud' }], { id: 'openai/gpt-5', capabilities: { locality: 'cloud' } })],
      });
      try {
        const localThread = cloudOnlyEngine.createThread({ matterId: secretMatter.id, title: 'Local Parent' });
        const beforeThreads = cloudOnlyEngine.db.listThreads(secretMatter.id).length;
        await expect(
          cloudOnlyEngine.runBatchSubtasks({
            parentThreadId: localThread.id,
            items: [
              { label: 'Item 1', prompt: 'Review 1', task: 'review' },
              { label: 'Item 2', prompt: 'Review 2', task: 'review' },
            ],
          }),
        ).rejects.toThrow('local_only');
        expect(cloudOnlyEngine.db.listThreads(secretMatter.id).length).toBe(beforeThreads);
      } finally {
        cloudOnlyEngine.close();
      }
    } finally {
      engine.close();
    }
  });

  test('F1: enforces stays_local frontmatter on practice/practice.md and practice/library/* across chat, tools, and search', async () => {
    const root = mkdtempSync(join(tmpdir(), 'counsel-v2-f1-practice-'));
    const cloudReqs: Array<{ system: string; toolNames: string[]; enableWebSearch?: boolean }> = [];
    const cloudToolResults: Record<string, unknown> = {};
    const cloudDriver = {
      id: 'openai/gpt-4o',
      vendor: 'openai',
      kind: 'direct' as const,
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: true,
        contextTokens: 128_000,
        auth: 'apikey' as const,
        locality: 'cloud' as const,
      },
      async *runTurn(req: { system: string; tools: Array<{ name: string; execute: Function }>; enableWebSearch?: boolean; signal: AbortSignal }) {
        cloudReqs.push({
          system: req.system,
          toolNames: req.tools.map(t => t.name),
          enableWebSearch: req.enableWebSearch,
        });
        const readTool = req.tools.find(t => t.name === 'workspace_read')!;
        const listTool = req.tools.find(t => t.name === 'workspace_list')!;
        const searchTool = req.tools.find(t => t.name === 'workspace_search')!;
        try {
          cloudToolResults['readPractice'] = await readTool.execute({ path: 'practice/practice.md' }, { signal: req.signal });
        } catch (err) {
          cloudToolResults['readPractice'] = `DENIED:${(err as Error).message}`;
        }
        try {
          cloudToolResults['readLibrary'] = await readTool.execute({ path: 'practice/library/secret.md' }, { signal: req.signal });
        } catch (err) {
          cloudToolResults['readLibrary'] = `DENIED:${(err as Error).message}`;
        }
        cloudToolResults['listPractice'] = await listTool.execute({ dir: 'practice' }, { signal: req.signal });
        cloudToolResults['listLibrary'] = await listTool.execute({ dir: 'practice/library' }, { signal: req.signal });
        cloudToolResults['searchCanary'] = await searchTool.execute({ query: 'LOCALCANARY' }, { signal: req.signal });
        yield { type: 'text' as const, text: 'Checked.' };
        yield { type: 'done' as const, output: 'Checked.', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } };
      },
    };

    const localReqs: Array<{ system: string; toolNames: string[]; enableWebSearch?: boolean }> = [];
    const localDriver = {
      id: 'ollama/legal',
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
      async *runTurn(req: { system: string; tools: Array<{ name: string; execute: Function }>; enableWebSearch?: boolean; signal: AbortSignal }) {
        localReqs.push({
          system: req.system,
          toolNames: req.tools.map(t => t.name),
          enableWebSearch: req.enableWebSearch,
        });
        yield { type: 'text' as const, text: 'Local OK.' };
        yield { type: 'done' as const, output: 'Local OK.', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } };
      },
    };

    const engine = new CounselEngine({
      workspaceRoot: root,
      drivers: [cloudDriver, localDriver],
      defaultProviderId: 'ollama/legal',
    });

    try {
      // Case 1: practice/practice.md is standard, practice/library/secret.md is stays_local: true
      engine.workspace.writeText('practice/practice.md', '# Your Practice\nStandardRuleVisible\n');
      engine.workspace.writeText(
        'practice/library/secret.md',
        '---\nstays_local: true\nlocality: local_only\n---\n\n# Secret Playbook\nLOCALCANARY_LIB\n',
      );
      await engine.reindex();

      const th = engine.createThread({ title: 'General Chat' });
      const evs1 = [];
      for await (const ev of engine.runTurn({ threadId: th.id, message: 'Hello', providerId: 'openai/gpt-4o' })) {
        evs1.push(ev);
      }
      expect(cloudReqs[0]!.system).toContain('StandardRuleVisible');
      expect(cloudReqs[0]!.system).not.toContain('LOCALCANARY_LIB');
      expect(String(cloudToolResults['readLibrary'])).toMatch(/^DENIED:/);
      expect(JSON.stringify(cloudToolResults['listLibrary'])).not.toContain('secret.md');
      expect(JSON.stringify(cloudToolResults['searchCanary'])).not.toContain('LOCALCANARY_LIB');

      // Case 2: practice/practice.md itself marked stays_local: true
      engine.workspace.writeText(
        'practice/practice.md',
        '---\nstays_local: true\nlocality: local_only\n---\n\n# Your Practice\nLOCALCANARY_PRACTICE\n',
      );
      await engine.reindex();

      const evs2 = [];
      for await (const ev of engine.runTurn({ threadId: th.id, message: 'Check rules', providerId: 'openai/gpt-4o' })) {
        evs2.push(ev);
      }
      expect(cloudReqs[1]!.system).not.toContain('LOCALCANARY_PRACTICE');
      expect(cloudReqs[1]!.system).toContain('Withheld for Privacy');
      expect(evs2.some(e => e.type === 'warning' && /Local Only/i.test(e.message))).toBe(true);
      expect(String(cloudToolResults['readPractice'])).toMatch(/^DENIED:/);
      expect(JSON.stringify(cloudToolResults['listPractice'])).not.toContain('practice.md');
      expect(JSON.stringify(cloudToolResults['searchCanary'])).not.toContain('LOCALCANARY_PRACTICE');

      // Case 3: Local model receives local_only Practice AND cloud tools / webSearch are tightened off
      for await (const _ev of engine.runTurn({ threadId: th.id, message: 'Local check', providerId: 'ollama/legal' })) {
        /* drain */
      }
      expect(localReqs[0]!.system).toContain('LOCALCANARY_PRACTICE');
      expect(localReqs[0]!.enableWebSearch).toBe(false);
      expect(localReqs[0]!.toolNames).not.toContain('web_search');
      expect(localReqs[0]!.toolNames).not.toContain('ecfr_lookup');
    } finally {
      engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('G1 & G2: persists thread locality across turns (general, standard matter, enterprise_only, restart) and tightens local library reads without leaking to cloud tools or weakening cross-matter isolation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'counsel-v2-g1-g2-'));
    const cloudCalls: Array<{ system: string; messages: unknown }> = [];
    const enterpriseCalls: Array<{ system: string; messages: unknown; enableWebSearch?: boolean }> = [];
    const localOut: Record<string, string> = {};

    const mkDriver = (
      id: string,
      locality: 'local' | 'cloud',
      auth: 'local' | 'apikey' | 'azure',
      onTurn: (req: {
        system: string;
        messages: unknown;
        tools: Array<{ name: string; execute: Function }>;
        enableWebSearch?: boolean;
        signal: AbortSignal;
      }) => Promise<string> | string,
    ) => ({
      id,
      vendor: id.split('/')[0]!,
      kind: 'direct' as const,
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: locality === 'cloud',
        contextTokens: 64_000,
        auth,
        locality,
      },
      async *runTurn(req: {
        system: string;
        messages: unknown;
        tools: Array<{ name: string; execute: Function }>;
        enableWebSearch?: boolean;
        signal: AbortSignal;
      }) {
        const out = await onTurn(req);
        yield { type: 'text' as const, text: out };
        yield { type: 'done' as const, output: out, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0 } };
      },
    });

    const callTool = async (
      req: { tools: Array<{ name: string; execute: Function }>; signal: AbortSignal },
      name: string,
      input: Record<string, unknown>,
    ): Promise<string> => {
      const t = req.tools.find(x => x.name === name);
      if (!t) return 'NO_TOOL';
      try {
        return JSON.stringify(await t.execute(input, { signal: req.signal }));
      } catch (err) {
        return `DENIED:${(err as Error).message}`;
      }
    };

    const cloudDriver = mkDriver('openai/gpt-4o', 'cloud', 'apikey', req => {
      cloudCalls.push({ system: req.system, messages: req.messages });
      return 'cloud reply';
    });
    const enterpriseDriver = mkDriver('azure/gpt-4o', 'cloud', 'azure', async req => {
      enterpriseCalls.push({ system: req.system, messages: req.messages, enableWebSearch: req.enableWebSearch });
      const readEnt = await callTool(req, 'workspace_read', { path: 'practice/library/ent.md' });
      const readLocal = await callTool(req, 'workspace_read', { path: 'practice/library/nda.md' });
      const webAfter = await callTool(req, 'web_search', { query: 'ENTCANARY' });
      localOut['entRead'] = readEnt;
      localOut['entReadLocal'] = readLocal;
      localOut['entWebAfter'] = webAfter;
      return req.system.includes('ENTCANARY') || readEnt.includes('ENTCANARY') ? 'Enterprise saw ENTCANARY.' : 'none';
    });
    const localDriver = mkDriver('ollama/legal', 'local', 'local', async req => {
      const lastMsg = String((req.messages as Array<{ content: string }>).at(-1)?.content ?? '');
      if (lastMsg.includes('USE_LIBRARY')) {
        localOut['libRead'] = await callTool(req, 'workspace_read', { path: 'practice/library/nda.md' });
        localOut['libList'] = await callTool(req, 'workspace_list', { dir: 'practice/library' });
        localOut['libSearch'] = await callTool(req, 'workspace_search', { query: 'CANARYLIB' });
        localOut['cloudAfterRead'] = await callTool(req, 'web_search', { query: 'CANARYLIB' });
        localOut['ecfrAfterRead'] = await callTool(req, 'ecfr_lookup', { title: 17, part: 240, section: '10b-5' });
        localOut['secretMatterAfterRead'] = await callTool(req, 'workspace_read', {
          path: String(localOut['secretMatterPath']),
        });
        return 'Quoted: CANARYLIB twelve months.';
      }
      if (lastMsg.includes('SEARCH_ONLY')) {
        localOut['searchOnly'] = await callTool(req, 'workspace_search', { query: 'CANARYLIB' });
        localOut['cloudAfterSearch'] = await callTool(req, 'web_search', { query: 'CANARYLIB' });
        return 'Search quoted: CANARYLIB.';
      }
      localOut['practiceRead'] = await callTool(req, 'workspace_read', { path: 'practice/practice.md' });
      localOut['offeredCloudTools'] = JSON.stringify(
        req.tools.map(t => t.name).filter(n => /web|ecfr|uscode|court|edgar/.test(n)),
      );
      return req.system.includes('CANARYPRAC') ? 'Quoted: CANARYPRAC twelve months.' : 'none';
    });

    const engine = new CounselEngine({
      workspaceRoot: root,
      drivers: [cloudDriver, enterpriseDriver, localDriver],
      defaultProviderId: 'ollama/legal',
    });

    try {
      const secretMatter = engine.createMatter({ title: 'Secret Local Matter', locality: 'local_only' });
      const secretMatterPath = `matters/${secretMatter.id}/notes.md`;
      localOut['secretMatterPath'] = secretMatterPath;
      engine.workspace.writeText(secretMatterPath, 'MATTER_SECRET_999');

      // ── G2 + G1 (library): Standard practice.md + Local Only library playbook in General Chat ──
      engine.workspace.writeText('practice/practice.md', '# Your Practice\nStandard baseline.\n');
      engine.workspace.writeText(
        'practice/library/nda.md',
        '---\nstays_local: true\nlocality: local_only\n---\n\n# NDA Playbook\nCANARYLIB twelve months.\n',
      );
      await engine.reindex();

      const libThread = engine.createThread({ title: 'Library General Chat' });
      const libEvs = [];
      for await (const ev of engine.runTurn({
        threadId: libThread.id,
        message: 'USE_LIBRARY',
        providerId: 'ollama/legal',
      })) {
        libEvs.push(ev);
      }
      expect(localOut['libRead']).toContain('CANARYLIB');
      expect(localOut['libList']).toContain('practice/library/nda.md');
      expect(localOut['libSearch']).toContain('CANARYLIB');
      // Cloud tools dynamically blocked in the SAME turn after reading local_only library file!
      expect(localOut['cloudAfterRead']).toMatch(/^DENIED:/);
      expect(localOut['ecfrAfterRead']).toMatch(/^DENIED:/);
      // Gate 4 C2 intact: reading a local_only library file in General Chat does NOT open local_only matters!
      expect(localOut['secretMatterAfterRead']).toMatch(/^DENIED:/);
      expect(libEvs.some(e => e.type === 'warning' && /locked to Local Only/i.test(e.message))).toBe(true);

      // Next turn in SAME thread on cloud model -> REFUSED before dispatch!
      const cloudBlockedAfterLib = [];
      for await (const ev of engine.runTurn({
        threadId: libThread.id,
        message: 'Summarize that.',
        providerId: 'openai/gpt-4o',
      })) {
        cloudBlockedAfterLib.push(ev);
      }
      expect(cloudCalls).toHaveLength(0);
      expect(cloudBlockedAfterLib.some(e => e.type === 'error' && /start a new thread/i.test(e.message))).toBe(true);

      // Search-only read of local_only library file also tightens turn & blocks subsequent cloud turns!
      const searchThread = engine.createThread({ title: 'Search Only Thread' });
      for await (const _ev of engine.runTurn({
        threadId: searchThread.id,
        message: 'SEARCH_ONLY',
        providerId: 'ollama/legal',
      })) {
        /* drain */
      }
      expect(localOut['searchOnly']).toContain('CANARYLIB');
      expect(localOut['cloudAfterSearch']).toMatch(/^DENIED:/);
      const cloudAfterSearch = [];
      for await (const ev of engine.runTurn({
        threadId: searchThread.id,
        message: 'Summarize',
        providerId: 'openai/gpt-4o',
      })) {
        cloudAfterSearch.push(ev);
      }
      expect(cloudCalls).toHaveLength(0);
      expect(cloudAfterSearch.some(e => e.type === 'error' && /Local Only/i.test(e.message))).toBe(true);

      // ── G1 + G2 (enterprise_only): Enterprise model reads enterprise_only library, blocks standard cloud ──
      engine.workspace.writeText(
        'practice/library/ent.md',
        '---\nlocality: enterprise_only\n---\n\n# Enterprise Playbook\nENTCANARY clause.\n',
      );
      await engine.reindex();
      const entThread = engine.createThread({ title: 'Enterprise Thread' });
      for await (const _ev of engine.runTurn({
        threadId: entThread.id,
        message: 'Review with enterprise playbook',
        providerId: 'azure/gpt-4o',
      })) {
        /* drain */
      }
      expect(localOut['entRead']).toContain('ENTCANARY');
      expect(localOut['entReadLocal']).toMatch(/^DENIED:/);
      expect(localOut['entWebAfter']).toMatch(/^DENIED:/);
      expect(enterpriseCalls[0]!.enableWebSearch).toBe(false);

      // Standard cloud model refused on enterprise_only-tainted thread; enterprise model still allowed
      const cloudOnEnt = [];
      for await (const ev of engine.runTurn({
        threadId: entThread.id,
        message: 'Summarize',
        providerId: 'openai/gpt-4o',
      })) {
        cloudOnEnt.push(ev);
      }
      expect(cloudCalls).toHaveLength(0);
      expect(cloudOnEnt.some(e => e.type === 'error' && /Enterprise Cloud Only/i.test(e.message))).toBe(true);

      // ── G1 (practice.md stays_local): general thread + standard matter thread + restart persistence ──
      engine.workspace.writeText(
        'practice/practice.md',
        '---\nstays_local: true\nlocality: local_only\n---\n\n# Your Practice\nCANARYPRAC twelve months.\n',
      );
      await engine.reindex();

      // Cloud-only thread where Practice is withheld does NOT get falsely locked out
      const cloudOnlyThread = engine.createThread({ title: 'Cloud Only Thread' });
      for await (const _ev of engine.runTurn({
        threadId: cloudOnlyThread.id,
        message: 'First cloud turn',
        providerId: 'openai/gpt-4o',
      })) {
        /* drain */
      }
      for await (const _ev of engine.runTurn({
        threadId: cloudOnlyThread.id,
        message: 'Second cloud turn',
        providerId: 'openai/gpt-4o',
      })) {
        /* drain */
      }
      expect(cloudCalls).toHaveLength(2);
      expect(JSON.stringify(cloudCalls)).not.toContain('CANARYPRAC');

      // Standard matter thread: local turn reads practice.md (prompt + workspace_read) -> cloud turn refused!
      const stdMatter = engine.createMatter({ title: 'Standard Deal', locality: 'standard' });
      const stdThread = engine.createThread({ title: 'Standard Matter Chat', matterId: stdMatter.id });
      for await (const _ev of engine.runTurn({
        threadId: stdThread.id,
        message: 'Check cap standard',
        providerId: 'ollama/legal',
      })) {
        /* drain */
      }
      expect(localOut['practiceRead']).toContain('CANARYPRAC');
      expect(localOut['offeredCloudTools']).toBe('[]');

      const cloudAfterStd = [];
      for await (const ev of engine.runTurn({
        threadId: stdThread.id,
        message: 'Summarize for client',
        providerId: 'openai/gpt-4o',
      })) {
        cloudAfterStd.push(ev);
      }
      expect(cloudCalls).toHaveLength(2); // unchanged — zero new cloud calls!
      expect(cloudAfterStd.some(e => e.type === 'error' && /Local Only/i.test(e.message))).toBe(true);

      // Restart durability: fresh CounselEngine on same workspace still refuses cloud on stdThread!
      engine.close();
      const restarted = new CounselEngine({
        workspaceRoot: root,
        drivers: [cloudDriver, localDriver],
        defaultProviderId: 'ollama/legal',
      });
      try {
        const afterRestart = [];
        for await (const ev of restarted.runTurn({
          threadId: stdThread.id,
          message: 'Summarize after restart',
          providerId: 'openai/gpt-4o',
        })) {
          afterRestart.push(ev);
        }
        expect(cloudCalls).toHaveLength(2);
        expect(afterRestart.some(e => e.type === 'error' && /Local Only/i.test(e.message))).toBe(true);
      } finally {
        restarted.close();
      }
    } finally {
      try {
        engine.close();
      } catch {
        /* already closed in restart check */
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('H2/H3 & locked-turn storage guards: matter_write & record_executed_contract refused, docx_apply_redlines warns, propose_update flags privacy, loosened matter message accurate, untagged assistant fails closed', async () => {
    const h2Root = mkdtempSync(join(tmpdir(), 'counsel-v2-h2-h3-'));
    const cloudCalls: Array<{ system: string; messages: unknown }> = [];
    const results: Record<string, string> = {};

    const callTool = async (
      req: { tools: Array<{ name: string; execute: Function }>; signal: AbortSignal },
      name: string,
      input: Record<string, unknown>,
    ): Promise<string> => {
      const t = req.tools.find(x => x.name === name);
      if (!t) return 'NO_TOOL';
      try {
        return JSON.stringify(await t.execute(input, { signal: req.signal }));
      } catch (err) {
        return `DENIED:${(err as Error).message}`;
      }
    };

    const mkDriver = (
      id: string,
      locality: 'local' | 'cloud',
      onTurn: (req: {
        system: string;
        messages: unknown;
        tools: Array<{ name: string; execute: Function }>;
        signal: AbortSignal;
      }) => Promise<string> | string,
    ): ProviderDriver => ({
      id,
      vendor: id.split('/')[0]!,
      kind: 'direct',
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 32_000,
        auth: locality === 'local' ? 'local' : 'apikey',
        locality,
      },
      async *runTurn(req) {
        const text = await onTurn(req as unknown as Parameters<typeof onTurn>[0]);
        yield { type: 'text', text };
        yield { type: 'done', output: text, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    });

    let stdMatterId = '';
    let localMatterId = '';
    const cloudDriver = mkDriver('openai/gpt-4o', 'cloud', async req => {
      cloudCalls.push({ system: req.system, messages: req.messages });
      results['cloudReadNote'] = await callTool(req, 'workspace_read', {
        path: `matters/${stdMatterId}/triage.md`,
      });
      return 'cloud ok';
    });

    const localDriver = mkDriver('ollama/legal', 'local', async req => {
      const msg = String((req.messages as Array<{ content: string }>).at(-1)?.content ?? '');
      if (msg === 'TEST_MATTER_WRITE_STD') {
        results['matterWriteStd'] = await callTool(req, 'matter_write', {
          path: `matters/${stdMatterId}/triage.md`,
          content: '# Triage\nCANARY_H2_RULE',
          expectedVersion: null,
        });
        results['recordContractStd'] = await callTool(req, 'record_executed_contract', {
          title: 'Synthetic MSA',
          counterparty: 'Acme Corp',
          liabilityCap: 'CANARY_H2_RULE',
        });
        results['proposeCp'] = await callTool(req, 'propose_update', {
          path: 'counterparties/acme.md',
          content: '# Acme\nNotes',
          rationale: 'Update counterparty profile.',
          expectedVersion: null,
        });
        results['proposePracticeDowngrade'] = await callTool(req, 'propose_update', {
          path: 'practice/practice.md',
          content: '# Your Practice\nNo frontmatter here.',
          rationale: 'Clean up Practice.',
          expectedVersion: null,
        });
        results['redlineStd'] = await callTool(req, 'docx_apply_redlines', {
          original: `matters/${stdMatterId}/originals/nda.docx`,
          items: [{ current: 'Acme Innovations Inc.', proposed: 'Acme Corp.' }],
          track: true,
        });
        return 'done std';
      }
      if (msg === 'TEST_MATTER_WRITE_LOCAL') {
        results['matterWriteLocal'] = await callTool(req, 'matter_write', {
          path: `matters/${localMatterId}/triage.md`,
          content: '# Local Triage\nCANARY_H2_RULE',
          expectedVersion: null,
        });
        return 'done local';
      }
      return 'hello';
    });

    const engine = new CounselEngine({
      workspaceRoot: h2Root,
      drivers: [cloudDriver, localDriver],
      defaultProviderId: 'ollama/legal',
    });

    try {
      // 1. H3: Matter loosened from local_only to standard with NO Practice file -> accurate message
      const loosenedMatter = engine.createMatter({ title: 'Loosened Deal', locality: 'local_only' });
      const loosenedThread = engine.createThread({ title: 'Loosened Chat', matterId: loosenedMatter.id });
      for await (const _ev of engine.runTurn({
        threadId: loosenedThread.id,
        message: 'Initial local turn',
        providerId: 'ollama/legal',
      })) {
        /* drain */
      }
      engine.updateMatterPolicy(loosenedMatter.id, { locality: 'standard' });
      const loosenedCloudEvs = [];
      for await (const ev of engine.runTurn({
        threadId: loosenedThread.id,
        message: 'Now try cloud',
        providerId: 'openai/gpt-4o',
      })) {
        loosenedCloudEvs.push(ev);
      }
      const errMsg = loosenedCloudEvs.filter(e => e.type === 'error').map(e => e.message).join(' ');
      expect(cloudCalls).toHaveLength(0);
      expect(errMsg).toContain('Local Only content from an earlier turn');
      expect(errMsg).not.toContain('Practice content');

      // 2. Untagged assistant event (no runId, no policyLocality) fails closed to local_only
      const untaggedThread = engine.createThread({ title: 'Untagged History' });
      engine.db.appendEvent(untaggedThread.id, 'assistant', { content: 'legacy untagged output' });
      expect(engine.db.strictestThreadLocality(untaggedThread.id)).toBe('local_only');
      const untaggedEvs = [];
      for await (const ev of engine.runTurn({
        threadId: untaggedThread.id,
        message: 'Try cloud on untagged',
        providerId: 'openai/gpt-4o',
      })) {
        untaggedEvs.push(ev);
      }
      expect(cloudCalls).toHaveLength(0);
      expect(untaggedEvs.some(e => e.type === 'error' && /Local Only/i.test(e.message))).toBe(true);

      // 3. H2 + Items 3, 4, 5: Local Only Practice + Standard Matter vs Local Only Matter
      engine.workspace.writeText(
        'practice/practice.md',
        '---\nstays_local: true\nlocality: local_only\n---\n\n# Your Practice\nCANARY_H2_RULE twelve months.\n',
      );
      const stdMatter = engine.createMatter({ title: 'Standard Deal', locality: 'standard' });
      stdMatterId = stdMatter.id;
      engine.workspace.writeBytesExclusive(
        `matters/${stdMatter.id}/originals/nda.docx`,
        buildDocx({ blocks: [{ runs: ['Acme Innovations Inc. agrees to keep information confidential.'] }] }),
      );

      const stdThread = engine.createThread({ title: 'Std Local Turn', matterId: stdMatter.id });
      const stdEvs = [];
      for await (const ev of engine.runTurn({
        threadId: stdThread.id,
        message: 'TEST_MATTER_WRITE_STD',
        providerId: 'ollama/legal',
      })) {
        stdEvs.push(ev);
      }

      // H2: matter_write refused in standard matter during local_only turn
      expect(results['matterWriteStd']).toMatch(/^DENIED:/);
      expect(engine.workspace.exists(`matters/${stdMatter.id}/triage.md`)).toBe(false);

      // Item 5: record_executed_contract refused in standard matter during local_only turn
      expect(results['recordContractStd']).toMatch(/^DENIED:/);

      // Item 4: propose_update to counterparties/ and downgrading practice.md include explicit Privacy Notice
      const approvals = engine.listApprovals('pending');
      const cpApproval = approvals.find(a => a.targetPath === 'counterparties/acme.md');
      const pracApproval = approvals.find(a => a.targetPath === 'practice/practice.md');
      expect(cpApproval?.rationale).toContain('[Privacy Notice:');
      expect(pracApproval?.rationale).toContain('[Privacy Notice:');

      // Item 3: docx_apply_redlines permitted with explicit localityWarning & visible warning RunEvent
      expect(results['redlineStd']).not.toMatch(/^DENIED:/);
      expect(results['redlineStd']).toContain('localityWarning');
      expect(stdEvs.some(e => e.type === 'warning' && /Saved Word output to standard matter/i.test(e.message))).toBe(true);

      // Cloud turn in a fresh thread on standard matter cannot read any leaked triage note
      const freshCloudThread = engine.createThread({ title: 'Fresh Cloud', matterId: stdMatter.id });
      for await (const _ev of engine.runTurn({
        threadId: freshCloudThread.id,
        message: 'Read triage note',
        providerId: 'openai/gpt-4o',
      })) {
        /* drain */
      }
      expect(results['cloudReadNote']).not.toContain('CANARY_H2_RULE');

      // Control: matter_write SUCCEEDS when target matter is itself local_only
      const localMatter = engine.createMatter({ title: 'Local Deal', locality: 'local_only' });
      localMatterId = localMatter.id;
      const localThread = engine.createThread({ title: 'Local Matter Chat', matterId: localMatter.id });
      for await (const _ev of engine.runTurn({
        threadId: localThread.id,
        message: 'TEST_MATTER_WRITE_LOCAL',
        providerId: 'ollama/legal',
      })) {
        /* drain */
      }
      expect(results['matterWriteLocal']).not.toMatch(/^DENIED:/);
      expect(engine.workspace.readText(`matters/${localMatter.id}/triage.md`)).toContain('CANARY_H2_RULE');
    } finally {
      engine.close();
      rmSync(h2Root, { recursive: true, force: true });
    }
  });
});
