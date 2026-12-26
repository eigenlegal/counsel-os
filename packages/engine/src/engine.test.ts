import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDocx } from '@counsel-os/documents/testing';
import { FakeDriver, type ProviderDriver, type TurnRequest } from '@counsel-os/providers';
import { CounselEngine } from './index';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-engine-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/engine', () => {
  test('runs a legal review, creates an approval slip, applies it on approval, and refuses direct practice writes', async () => {
    const fake = new FakeDriver([
      {
        toolCalls: [
          {
            name: 'matter_write',
            input: { path: 'practice/practice.md', content: 'illegal direct write' },
          },
          {
            name: 'propose_update',
            input: {
              path: 'practice/practice.md',
              content: '# Your Practice\nLiability cap: 12 months fees.\n',
              rationale: 'Record standard 12-month cap',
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

      // Direct matter_write to practice/ was blocked
      const blocked = events.find(e => e.type === 'tool_result' && e.name === 'matter_write');
      expect(blocked && 'isError' in blocked && blocked.isError).toBe(true);

      // Approval slip was synthesized & persisted
      const approvalEv = events.find(e => e.type === 'approval_requested');
      expect(approvalEv).toBeDefined();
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

  test('enforces local_only policy on both providers AND cloud connectors, and advisory mode hides mutating tools', async () => {
    let seenToolsLocal: string[] = [];
    let seenToolsAdvisory: string[] = [];

    const spyDriver = (id: string, locality: 'local' | 'cloud', capture: (names: string[]) => void): ProviderDriver => ({
      id,
      vendor: 'spy',
      kind: 'direct',
      capabilities: {
        tools: true,
        caching: false,
        thinking: false,
        vision: false,
        webSearch: false,
        contextTokens: 64_000,
        auth: locality === 'local' ? 'local' : 'apikey',
        locality,
      },
      async *runTurn(req: TurnRequest) {
        capture(req.tools.map(t => t.name));
        yield { type: 'text', text: 'ok' };
        yield { type: 'done', output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      },
    });

    const cloud = spyDriver('openai/gpt-5', 'cloud', names => (seenToolsAdvisory = names));
    const local = spyDriver('ollama/qwen3:14b', 'local', names => (seenToolsLocal = names));
    const engine = new CounselEngine({ workspaceRoot: root, drivers: [cloud, local], defaultProviderId: 'openai/gpt-5' });

    try {
      // local_only matter refuses explicit cloud provider and strips cloud connectors (ecfr_lookup, uscode_lookup)
      const localMatter = engine.createMatter({ title: 'Board Investigation', locality: 'local_only' });
      const localThread = engine.createThread({ matterId: localMatter.id });

      const cloudErrs = [];
      for await (const ev of engine.runTurn({ threadId: localThread.id, message: 'Check this', providerId: 'openai/gpt-5' })) {
        cloudErrs.push(ev);
      }
      expect(cloudErrs[0]?.type).toBe('error');

      for await (const _ev of engine.runTurn({ threadId: localThread.id, message: 'Check this' })) {
        /* drain */
      }
      expect(seenToolsLocal).toContain('workspace_search');
      expect(seenToolsLocal).not.toContain('ecfr_lookup');
      expect(seenToolsLocal).not.toContain('uscode_lookup');

      // advisory matter strips mutating tools
      const advMatter = engine.createMatter({ title: 'Quick Advice', interactionMode: 'advisory' });
      const advThread = engine.createThread({ matterId: advMatter.id });
      for await (const _ev of engine.runTurn({ threadId: advThread.id, message: 'Advise on GDPR' })) {
        /* drain */
      }
      expect(seenToolsAdvisory).toContain('ecfr_lookup');
      expect(seenToolsAdvisory).not.toContain('matter_write');
      expect(seenToolsAdvisory).not.toContain('docx_apply_redlines');
    } finally {
      engine.close();
    }
  });

  test('produces native Word tracked-changes redline artifact and runs parallel batch subtasks', async () => {
    const redlineDriver = new FakeDriver([
      {
        toolCalls: [
          {
            name: 'docx_apply_redlines',
            input: {
              original: 'matters/acme/originals/nda.docx',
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

    const engine = new CounselEngine({ workspaceRoot: root, drivers: [redlineDriver] });
    try {
      const matter = engine.createMatter({ title: 'Acme NDA' });
      const docxBytes = buildDocx({ blocks: [{ runs: ['Confidentiality lasts five (5) years from disclosure.'] }] });
      engine.workspace.writeBytesExclusive('matters/acme/originals/nda.docx', docxBytes);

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
});
