import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivacyViolationError } from '@counsel-os/contracts';
import { createSampleMutualNdaDocx, createSampleRedlinePack, openDocx } from '@counsel-os/documents';
import { FakeDriver, ProviderRouter } from '@counsel-os/providers';
import { CounselEngine } from './engine';
import { loadEvalSuite, resolvePracticeLocality } from './evals';
import {
  addUploadedDocxToSession,
  addWorkspaceDocxToSession,
  buildPlaybookLibraryMarkdown,
  cleanupExpiredPlaybookImports,
  cleanupPlaybookImportForApproval,
  createPlaybookImportSession,
  createPlaybookImportSlip,
  discardPlaybookImportSession,
  getPlaybookImportSession,
  loadSampleRedlinesIntoSession,
  mergePositionsIntoPracticeMarkdown,
  removeFileFromPlaybookSession,
  runPlaybookExtraction,
  scanRedlineDocx,
} from './playbook-import';

let root: string;
let engine: CounselEngine;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-playbook-import-'));
  engine = new CounselEngine({
    workspaceRoot: root,
    drivers: [new FakeDriver([{ text: '{}' }])],
  });
});

afterEach(() => {
  engine.close();
  rmSync(root, { recursive: true, force: true });
});

describe('playbook import from past .docx redlines', () => {
  test('scans synthetic 5-doc redlines, deduplicates by SHA-256, rejects non-docx and macro packages, and flags 0-redline docs', () => {
    const session = createPlaybookImportSession({
      workspace: engine.workspace,
      db: engine.db,
    });
    expect(session.status).toBe('staging');
    expect(session.files).toHaveLength(0);

    const samples = createSampleRedlinePack();
    expect(samples).toHaveLength(5);

    const first = addUploadedDocxToSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: session.sessionId,
      fileName: samples[0]!.name,
      bytes: samples[0]!.bytes,
    });
    expect(first.duplicate).toBe(false);
    expect(first.session.files).toHaveLength(1);
    expect(first.session.files[0]!.changedParagraphs).toBeGreaterThanOrEqual(3);
    expect(first.session.files[0]!.commentCount).toBeGreaterThanOrEqual(2);
    expect(first.session.authors.map(a => a.name)).toContain('Jordan Vance');
    expect(first.session.authors.map(a => a.name)).toContain('Dana Mercer');

    // Duplicate upload is deduplicated cleanly
    const dup = addUploadedDocxToSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: session.sessionId,
      fileName: 'copy-of-vertex.docx',
      bytes: samples[0]!.bytes,
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.session.files).toHaveLength(1);

    // 0-redline clean doc is flagged locally with warning
    const cleanNda = createSampleMutualNdaDocx();
    const cleanScan = scanRedlineDocx(cleanNda, 'clean-nda.docx', 'doc-clean');
    expect(cleanScan.meta.changedParagraphs).toBe(0);
    expect(cleanScan.meta.commentCount).toBe(0);
    expect(cleanScan.meta.warnings.some(w => /No tracked changes/i.test(w))).toBe(true);

    // Non-.docx rejected
    expect(() => scanRedlineDocx(cleanNda, 'contract.pdf', 'doc-pdf')).toThrow(/only Word \(\.docx\)/i);

    // Macro-enabled .docx rejected
    const macroPkg = openDocx(cleanNda);
    macroPkg.setPart('word/vbaProject.bin', 'fake-macro-binary');
    const macroDocx = macroPkg.save();
    expect(() => scanRedlineDocx(macroDocx, 'macro.docx', 'doc-macro')).toThrow(/VBA macros/i);

    // Verify staged files live strictly under .counsel/playbook-imports/ and stay invisible to workspace listings
    expect(engine.workspace.walkFiles().some(e => e.path.includes('playbook-imports'))).toBe(false);

    // Remove and discard work cleanly
    const afterRemove = removeFileFromPlaybookSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: session.sessionId,
      fileId: first.addedFileId,
    });
    expect(afterRemove.files).toHaveLength(0);
    expect(discardPlaybookImportSession(engine.workspace, session.sessionId)).toBe(true);
    expect(() =>
      getPlaybookImportSession({
        workspace: engine.workspace,
        db: engine.db,
        sessionId: session.sessionId,
      }),
    ).toThrow(/not found/i);
  });

  test('enforces strict stays_local locality across keepLocalOnly toggle and local_only workspace matters', async () => {
    const cloudDriver = new FakeDriver([{ text: '{}' }], {
      id: 'openai/gpt-4o',
      capabilities: { locality: 'cloud', auth: 'apikey' },
    });
    const router = new ProviderRouter([cloudDriver]);

    // 1. keepLocalOnly: true blocks cloud driver pre-dispatch
    const s1 = createPlaybookImportSession({
      workspace: engine.workspace,
      db: engine.db,
      defaultKeepLocalOnly: true,
    });
    loadSampleRedlinesIntoSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s1.sessionId,
    });

    await expect(
      runPlaybookExtraction({
        workspace: engine.workspace,
        db: engine.db,
        router,
        sessionId: s1.sessionId,
        config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true, providerId: 'openai/gpt-4o' },
      }),
    ).rejects.toThrow(PrivacyViolationError);

    // 2. Adding a .docx from a local_only matter escalates effectiveLocality automatically
    const matter = engine.createMatter({ title: 'Secret Deal', locality: 'local_only' });
    const samples = createSampleRedlinePack();
    const matterDocPath = `matters/${matter.id}/originals/secret-redline.docx`;
    engine.workspace.writeBytesExclusive(matterDocPath, samples[0]!.bytes);

    const s2 = createPlaybookImportSession({
      workspace: engine.workspace,
      db: engine.db,
      defaultKeepLocalOnly: false,
    });
    const added = addWorkspaceDocxToSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s2.sessionId,
      workspacePath: matterDocPath,
    });
    expect(added.session.effectiveLocality).toBe('local_only');
    expect(added.session.requiresLocalityDecision).toBe(true);

    await expect(
      runPlaybookExtraction({
        workspace: engine.workspace,
        db: engine.db,
        router,
        sessionId: s2.sessionId,
        config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: false },
      }),
    ).rejects.toThrow(PrivacyViolationError);
  });

  test('runs two-phase extraction with JSON retry, refId validation, single-deal confidence cap, conflict preservation, leak detection, and Review Slip approval', async () => {
    engine.workspace.writeText(
      'practice/practice.md',
      [
        '# Your Practice',
        '',
        '## Role & Focus',
        '- **Role:** In-house Commercial Counsel',
        '',
        '## Standard Positions & Deal-Breakers',
        '- **Governing Law:** Prefer New York law.',
        '',
        '## Drafting Voice',
        'Crisp, commercial, plain English.',
        '',
      ].join('\n'),
    );

    const s = createPlaybookImportSession({
      workspace: engine.workspace,
      db: engine.db,
      defaultKeepLocalOnly: true,
    });
    const loaded = loadSampleRedlinesIntoSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s.sessionId,
    });
    expect(loaded.files).toHaveLength(5);

    // Inspect real refIds from staged session JSON by matching doc prefixes from files
    // Build a custom driver that reads the exact refIds sent in each prompt so we verify real refId enforcement!
    let turnIdx = 0;
    const seenPrompts: string[] = [];
    const smartLocalDriver = {
      id: 'ollama/qwen-legal',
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
        seenPrompts.push(prompt);
        const currentTurn = turnIdx++;

        // Turn 0: deliberately return malformed JSON to test 1-shot repair retry!
        if (currentTurn === 0) {
          yield { type: 'text' as const, text: 'Not valid JSON at all' };
          yield { type: 'done' as const, output: 'Not valid JSON at all', usage: { inputTokens: 50, outputTokens: 10, costUsd: 0 } };
          return;
        }

        // Turn 1: repair retry for doc 1 (include 1 valid refId + 1 fabricated refId to verify filtering)
        if (currentTurn === 1) {
          const prevPrompt = seenPrompts[0]!;
          const parsed = JSON.parse(prevPrompt) as { snippets: Array<{ refId: string; section: string }> };
          const lolRef = parsed.snippets.find(sn => /Liability/i.test(sn.section))!.refId;
          const secRef = parsed.snippets.find(sn => /Breach|Security/i.test(sn.section))!.refId;
          const lawRef = parsed.snippets.find(sn => /Governing/i.test(sn.section))!.refId;
          const text = JSON.stringify({
            observations: [
              {
                topic: 'limitation_of_liability',
                clauseTitle: 'Limitation of Liability',
                ourPosture: '12-month fee cap with mutual 2x supercap for confidentiality and IP indemnity.',
                counterpartyAsk: '3-month cap with no supercap.',
                tierSignal: 'green',
                refIds: [lolRef, 'fabricated:p999'],
              },
              {
                topic: 'data_privacy',
                clauseTitle: 'Breach Notification',
                ourPosture: '48-hour confirmed breach notice.',
                counterpartyAsk: 'Commercially reasonable time.',
                tierSignal: 'green',
                refIds: [secRef],
              },
              {
                topic: 'governing_law',
                clauseTitle: 'Governing Law',
                ourPosture: 'Delaware governing law.',
                counterpartyAsk: 'Texas law.',
                tierSignal: 'green',
                refIds: [lawRef],
              },
              {
                topic: 'hallucinated_topic',
                clauseTitle: 'Fake Clause',
                ourPosture: 'Should be dropped because refId is invalid.',
                counterpartyAsk: '',
                tierSignal: 'red',
                refIds: ['totally-fake-ref-id'],
              },
            ],
          });
          yield { type: 'text' as const, text };
          yield { type: 'done' as const, output: text, usage: { inputTokens: 100, outputTokens: 50, costUsd: 0 } };
          return;
        }

        // Turns 2..5: docs 2..5
        if (currentTurn >= 2 && currentTurn <= 5) {
          const parsed = JSON.parse(prompt) as {
            documentLabel: string;
            snippets: Array<{ refId: string; section: string; revised: string }>;
          };
          const obs: Array<Record<string, unknown>> = [];
          for (const sn of parsed.snippets) {
            if (/Liability/i.test(sn.section)) {
              obs.push({
                topic: 'limitation_of_liability',
                clauseTitle: 'Limitation of Liability',
                ourPosture: /twenty-four/i.test(sn.revised) ? '24-month cap exception' : '12-month cap + 2x supercap',
                counterpartyAsk: '6-month cap',
                tierSignal: 'green',
                refIds: [sn.refId],
              });
            } else if (/Security|Breach|Incident/i.test(sn.section)) {
              obs.push({
                topic: 'data_privacy',
                clauseTitle: 'Breach Notification',
                ourPosture: '48-hour confirmed breach notice',
                counterpartyAsk: 'Vague or 5-10 business days',
                tierSignal: 'green',
                refIds: [sn.refId],
              });
            } else if (/Governing/i.test(sn.section)) {
              obs.push({
                topic: 'governing_law',
                clauseTitle: 'Governing Law',
                ourPosture: 'Delaware governing law',
                counterpartyAsk: 'Non-DE state law',
                tierSignal: 'green',
                refIds: [sn.refId],
              });
            } else if (/Residency/i.test(sn.section)) {
              obs.push({
                topic: 'data_residency',
                clauseTitle: 'EU Data Residency',
                ourPosture: 'Frankfurt EU-only hosting for German pilot',
                counterpartyAsk: 'Any global region',
                tierSignal: 'yellow',
                refIds: [sn.refId],
              });
            }
          }
          const text = JSON.stringify({ observations: obs });
          yield { type: 'text' as const, text };
          yield { type: 'done' as const, output: text, usage: { inputTokens: 100, outputTokens: 50, costUsd: 0 } };
          return;
        }

        // Turn 6: Phase B synthesis
        const phaseBInput = JSON.parse(prompt) as {
          observations: Array<{ topic: string; refIds: string[] }>;
        };
        const refsFor = (topic: string) =>
          phaseBInput.observations.filter(o => o.topic === topic).flatMap(o => o.refIds);

        const text = JSON.stringify({
          candidates: [
            {
              topic: 'data_privacy',
              title: 'Security Breach Notification',
              action: 'add',
              green: '48-hour written notice of confirmed security incidents.',
              yellow: '72-hour notice for low-risk non-PII systems.',
              red: 'Vague "commercially reasonable time" or >5 business days.',
              evidenceRefIds: refsFor('data_privacy'),
            },
            {
              topic: 'limitation_of_liability',
              title: 'Limitation of Liability',
              action: 'add',
              green: '12-month fee cap with mutual 2x supercap for confidentiality and IP indemnity.',
              yellow: '24-month cap for regulated mission-critical deployments.',
              red: '3-6 month fee cap with no supercap.',
              conflictNote: 'Used 12-month cap in 2 deals vs 24-month cap exception in 1 enterprise deal.',
              evidenceRefIds: refsFor('limitation_of_liability'),
            },
            {
              topic: 'governing_law',
              title: 'Governing Law',
              action: 'update_existing',
              existingHeading: 'Governing Law',
              green: 'State of Delaware governing law.',
              yellow: '[Not observed in supplied redlines — review and fill in]',
              red: 'Vendor home states (Texas, Nevada, Florida).',
              evidenceRefIds: refsFor('governing_law'),
            },
            {
              topic: 'data_residency',
              title: 'EU Data Residency (Vertex Leak Test)',
              action: 'add',
              green: 'Require Frankfurt EU-only hosting (as negotiated with Meridian).',
              yellow: '[Not observed in supplied redlines — review and fill in]',
              red: 'Unrestricted global hosting.',
              evidenceRefIds: refsFor('data_residency'),
            },
            {
              topic: 'fabricated_candidate',
              title: 'Unsupported Hallucination',
              action: 'add',
              green: 'Should be dropped.',
              yellow: 'None',
              red: 'None',
              evidenceRefIds: ['nonexistent:ref'],
            },
          ],
          draftingVoiceNote: 'Direct, commercial, surgical edits.',
        });
        yield { type: 'text' as const, text };
        yield { type: 'done' as const, output: text, usage: { inputTokens: 100, outputTokens: 50, costUsd: 0 } };
      },
    };

    const progressEvents: string[] = [];
    const extracted = await runPlaybookExtraction({
      workspace: engine.workspace,
      db: engine.db,
      router: new ProviderRouter([smartLocalDriver]),
      sessionId: s.sessionId,
      config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true, side: 'customer', agreementFocus: 'SaaS / MSA' },
      onProgress: p => progressEvents.push(`${p.phase}:${p.completedFiles}/${p.totalFiles}`),
    });

    expect(extracted.status).toBe('ready');
    expect(extracted.providerUsed).toBe('ollama/qwen-legal');
    expect(progressEvents.length).toBeGreaterThanOrEqual(6);

    // Hallucinated candidate with fake refId was dropped -> 4 real candidates remain
    expect(extracted.candidates).toHaveLength(4);

    const breach = extracted.candidates.find(c => c.topic === 'data_privacy')!;
    expect(breach.docCount).toBe(4);
    expect(breach.confidence).toBe('high');
    expect(breach.singleDealWarning).toBe(false);
    expect(breach.selected).toBe(true);
    expect(breach.evidence.length).toBeGreaterThanOrEqual(4);

    const lol = extracted.candidates.find(c => c.topic === 'limitation_of_liability')!;
    expect(lol.docCount).toBe(3);
    expect(lol.conflictNote).toContain('24-month');
    // Conflict caps confidence to 'moderate'
    expect(lol.confidence).toBe('moderate');
    expect(lol.evidenceRefIds).not.toContain('fabricated:p999');

    const residency = extracted.candidates.find(c => c.topic === 'data_residency')!;
    expect(residency.docCount).toBe(1);
    // Single-deal observation capped at 'low', unchecked by default, flagged with leak warnings!
    expect(residency.confidence).toBe('low');
    expect(residency.singleDealWarning).toBe(true);
    expect(residency.selected).toBe(false);
    expect(residency.leakWarnings.length).toBeGreaterThan(0);

    // C2 privacy downgrade gate: session is local_only, practice.md is standard
    expect(extracted.requiresLocalityDecision).toBe(true);

    // 1. Refuses silent 'standard' resolution
    await expect(
      createPlaybookImportSlip({
        workspace: engine.workspace,
        db: engine.db,
        sessionId: s.sessionId,
        candidates: [breach],
        localityResolution: 'standard',
      }),
    ).rejects.toThrow(PrivacyViolationError);

    // 2. Refuses 'confirm_anonymized' if a leaked source identifier remains unacknowledged
    await expect(
      createPlaybookImportSlip({
        workspace: engine.workspace,
        db: engine.db,
        sessionId: s.sessionId,
        candidates: [residency],
        localityResolution: 'confirm_anonymized',
      }),
    ).rejects.toThrow(PrivacyViolationError);

    // 3. Upgrade practice.md to stays_local: true -> creates Review Slip WITHOUT writing practice.md directly!
    const practiceBefore = engine.workspace.readText('practice/practice.md');
    const slipRes = await createPlaybookImportSlip({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s.sessionId,
      candidates: [
        breach,
        lol,
        extracted.candidates.find(c => c.topic === 'governing_law')!,
      ],
      localityResolution: 'upgrade_practice_local_only',
      saveToBenchmarks: true,
    });
    expect(slipRes.approval.kind).toBe('practice_update');
    expect(slipRes.approval.status).toBe('pending');
    expect(slipRes.approval.targetPath).toBe('practice/practice.md');
    expect(slipRes.benchmarksAdded).toBeGreaterThanOrEqual(2);
    // Direct disk file is UNCHANGED until approval!
    expect(engine.workspace.readText('practice/practice.md')).toBe(practiceBefore);

    // Verify Golden Benchmarks are strictly tagged local_only
    const suite = loadEvalSuite(engine.workspace).suite!;
    const importedEvals = suite.cases.filter(c => c.sourceLabel === 'Imported from Past Redlines');
    expect(importedEvals.length).toBeGreaterThanOrEqual(2);
    for (const ev of importedEvals) {
      expect(ev.locality).toBe('local_only');
    }

    // Approve Review Slip atomically
    const decided = await engine.decideApproval(slipRes.approval.id, 'approve');
    expect(decided.approval.status).toBe('approved');

    // Verify practice.md updated cleanly with frontmatter + merged sections + preserved Role & Focus / Drafting Voice
    const practiceAfter = engine.workspace.readText('practice/practice.md');
    expect(practiceAfter).toContain('stays_local: true');
    expect(practiceAfter).toContain('locality: local_only');
    expect(practiceAfter).toContain('## Role & Focus');
    expect(practiceAfter).toContain('## Drafting Voice');
    expect(practiceAfter).toContain('### Security Breach Notification');
    expect(practiceAfter).toContain('### Governing Law');
    expect(practiceAfter).toContain('State of Delaware governing law.');
    expect(practiceAfter).not.toContain('Prefer New York law.');
    expect(resolvePracticeLocality(engine.workspace, 'standard')).toBe('local_only');

    // Ephemeral staging cleanup for approval wipes the staging folder
    expect(cleanupPlaybookImportForApproval(engine.workspace, slipRes.approval.id)).toBe(true);
    expect(existsSync(join(root, '.counsel', 'playbook-imports', s.sessionId))).toBe(false);
  });

  test('detects concurrent edits on practice/practice.md via optimistic lock conflict and expires stale sessions', async () => {
    const s = createPlaybookImportSession({
      workspace: engine.workspace,
      db: engine.db,
      defaultKeepLocalOnly: false,
    });
    loadSampleRedlinesIntoSession({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s.sessionId,
    });

    const slipRes = await createPlaybookImportSlip({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: s.sessionId,
      candidates: [
        {
          id: 'c1',
          topic: 'confidentiality',
          title: 'NDA Survival',
          action: 'add',
          green: '3 years from disclosure + statutory trade secrets.',
          yellow: '5 years.',
          red: 'Perpetual confidentiality for non-trade-secrets.',
        },
      ],
      localityResolution: 'standard',
    });

    // Simulate concurrent external edit on practice.md
    engine.workspace.writeText('practice/practice.md', '# Your Practice\n\nManually edited on disk.\n');

    const decided = await engine.decideApproval(slipRes.approval.id, 'approve');
    expect(decided.approval.status).toBe('conflict');
    expect(engine.workspace.readText('practice/practice.md')).toContain('Manually edited on disk.');

    // TTL cleanup removes expired session folders
    const oldSession = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db });
    const oldMeta = join(root, '.counsel', 'playbook-imports', oldSession.sessionId, 'session.json');
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(oldMeta, twoDaysAgo, twoDaysAgo);

    const purged = cleanupExpiredPlaybookImports(engine.workspace);
    expect(purged).toBe(1);
    expect(existsSync(join(root, '.counsel', 'playbook-imports', oldSession.sessionId))).toBe(false);
    expect(existsSync(join(root, '.counsel', 'playbook-imports', s.sessionId))).toBe(true);
  });

  test('mergePositionsIntoPracticeMarkdown preserves frontmatter and replaces matching subsections cleanly', () => {
    const merged = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: [
        '---',
        'owner: Legal',
        '---',
        '',
        '# Your Practice',
        '',
        '## Standard Positions & Deal-Breakers',
        '',
        '### Limitation of Liability',
        '- **Green (Standard):** Old 6-month cap.',
        '',
        '## Drafting Voice',
        'Concise.',
        '',
      ].join('\n'),
      candidates: [
        {
          id: '1',
          topic: 'limitation_of_liability',
          title: 'Limitation of Liability',
          action: 'update_existing',
          existingHeading: 'Limitation of Liability',
          green: '12-month fee cap.',
          yellow: '18-month fee cap.',
          red: 'Uncapped liability.',
        },
      ],
      upgradePracticeToLocalOnly: true,
    });
    expect(merged).toContain('owner: Legal');
    expect(merged).toContain('stays_local: true');
    expect(merged).toContain('12-month fee cap.');
    expect(merged).not.toContain('Old 6-month cap.');
    expect(merged).toContain('## Drafting Voice');

    // Bullet heading with colon inside bold (`- **Governing Law:** ...`) is replaced cleanly without blank gaps
    const bulletMerged = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: '# Your Practice\n\n## Standard Positions & Deal-Breakers\n\n- **Governing Law:** New York only.\n',
      candidates: [
        {
          id: '2',
          topic: 'governing_law',
          title: 'Governing Law',
          action: 'update_existing',
          existingHeading: 'Governing Law',
          green: 'Delaware.',
          yellow: 'New York.',
          red: 'Vendor home state.',
        },
      ],
    });
    expect(bulletMerged).not.toContain('New York only.');
    expect(bulletMerged).toContain('## Standard Positions & Deal-Breakers\n\n### Governing Law');
  });

  test('mergePositionsIntoPracticeMarkdown and buildPlaybookLibraryMarkdown preserve strictest policy when existing frontmatter has duplicate privacy keys', () => {
    const mergedDupLocality = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: [
        '---',
        "title: Globex's Playbook",
        'locality: local_only',
        'locality: standard',
        '---',
        '',
        '# Your Practice',
        '',
      ].join('\n'),
      candidates: [],
    });
    expect(mergedDupLocality).toContain('locality: local_only');
    expect(mergedDupLocality).toContain('stays_local: true');
    expect(mergedDupLocality).not.toContain('locality: standard');

    const mergedDupStaysLocal = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: [
        '---',
        "title: Globex's Playbook",
        'stays_local: true',
        'stays_local: false',
        'interaction_mode: advisory',
        'interaction_mode: working',
        '---',
        '',
        '# Your Practice',
        '',
      ].join('\n'),
      candidates: [],
    });
    expect(mergedDupStaysLocal).toContain('locality: local_only');
    expect(mergedDupStaysLocal).toContain('stays_local: true');
    expect(mergedDupStaysLocal).toContain('interaction_mode: advisory');
    expect(mergedDupStaysLocal).not.toContain('stays_local: false');
    expect(mergedDupStaysLocal).not.toContain('interaction_mode: working');

    const mergedDupEnterprise = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: [
        '---',
        'locality: enterprise_only',
        'locality: standard',
        '---',
        '',
        '# Your Practice',
        '',
      ].join('\n'),
      candidates: [],
    });
    expect(mergedDupEnterprise).toContain('locality: enterprise_only');
    expect(mergedDupEnterprise).not.toContain('locality: standard');

    const libraryMerged = buildPlaybookLibraryMarkdown({
      title: 'Commercial Playbook',
      candidates: [],
      staysLocal: false,
      existingMarkdown: [
        '---',
        "title: Globex's Library",
        'locality: local_only',
        'locality: standard',
        'interaction_mode: advisory',
        'interaction_mode: working',
        '---',
        '',
        '# Commercial Playbook',
        '',
      ].join('\n'),
    });
    expect(libraryMerged).toContain('locality: local_only');
    expect(libraryMerged).toContain('stays_local: true');
    expect(libraryMerged).toContain('interaction_mode: advisory');
    expect(libraryMerged).not.toContain('locality: standard');
    expect(libraryMerged).not.toContain('interaction_mode: working');
  });

  test('createPlaybookImportSlip does not downgrade practice.md when existing frontmatter has duplicate locality keys', async () => {
    engine.workspace.writeText(
      'practice/practice.md',
      [
        '---',
        "title: Globex's Practice",
        'locality: local_only',
        'locality: standard',
        '---',
        '',
        '# Your Practice',
        '',
      ].join('\n'),
    );
    const session = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: session.sessionId });
    const slip = await createPlaybookImportSlip({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: session.sessionId,
      targetMode: 'practice',
      localityResolution: 'standard',
      candidates: [
        {
          id: 'c1',
          topic: 'limitation_of_liability',
          title: 'Limitation of Liability',
          action: 'add',
          green: '12-month fee cap.',
          yellow: '18-month fee cap.',
          red: 'Uncapped.',
        },
      ],
    });
    expect(slip.approval.proposedContent).toContain('locality: local_only');
    expect(slip.approval.proposedContent).toContain('stays_local: true');
    expect(slip.approval.proposedContent).not.toContain('locality: standard');
  });

  test('F2, F3, F4, F5 regressions: voice-note leak gate, safe discard mid-run, author attribution enforcement, and library merge', async () => {
    // ── F4: Counterparty-only refs are dropped; mixed refs count only "ours" docs ──
    const onlyOtherDriver = {
      id: 'ollama/other-only',
      vendor: 'ollama',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
      },
      async *runTurn(req: { messages: Array<{ content: string }> }) {
        const p = JSON.parse(req.messages[0]!.content) as { snippets?: Array<{ refId: string; authorRole: string }> };
        const other = p.snippets?.find(x => x.authorRole === 'other');
        const out = JSON.stringify({
          observations: other
            ? [{ topic: 't', clauseTitle: 'Counterparty Ask', ourPosture: 'p', tierSignal: 'green', refIds: [other.refId] }]
            : [],
        });
        yield { type: 'text' as const, text: out };
        yield { type: 'done' as const, output: out, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };
    const sF4 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: true });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: sF4.sessionId });
    await expect(
      runPlaybookExtraction({
        workspace: engine.workspace,
        db: engine.db,
        router: new ProviderRouter([onlyOtherDriver]),
        sessionId: sF4.sessionId,
        config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true },
      }),
    ).rejects.toThrow(/No verifiable team positions/i);

    // Mixed refs in Phase B: 1 "ours" doc + multiple "other" refs -> docCount must be 1 (low, unselected)
    let seenDocs = 0;
    const mixedDriver = {
      id: 'ollama/mixed',
      vendor: 'ollama',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
      },
      async *runTurn(req: { messages: Array<{ content: string }> }) {
        const p = JSON.parse(req.messages[0]!.content) as {
          snippets?: Array<{ refId: string; authorRole: string }>;
          observations?: Array<{ refIds: string[] }>;
        };
        let out: string;
        if (p.snippets) {
          seenDocs += 1;
          const ours = p.snippets.find(x => x.authorRole === 'ours');
          const other = p.snippets.find(x => x.authorRole === 'other');
          // Only doc 1 returns an observation with [ours, other]; docs 2..5 return only [other] (dropped in Phase A)
          const refIds = seenDocs === 1 && ours ? [ours.refId, ...(other ? [other.refId] : [])] : other ? [other.refId] : [];
          out = JSON.stringify({
            observations: refIds.length ? [{ topic: 'cap', clauseTitle: 'Cap', ourPosture: '12m', tierSignal: 'green', refIds }] : [],
          });
        } else {
          out = JSON.stringify({
            candidates: [
              {
                topic: 'cap',
                title: 'Liability Cap',
                action: 'add',
                green: '12 months',
                yellow: '18 months',
                red: 'Uncapped',
                evidenceRefIds: p.observations!.flatMap(o => o.refIds),
              },
            ],
            draftingVoiceNote: 'Write like we did for Meridian AI Ltd. on the Frankfurt pilot.',
          });
        }
        yield { type: 'text' as const, text: out };
        yield { type: 'done' as const, output: out, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };
    const sF2 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: true });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: sF2.sessionId });
    const extracted = await runPlaybookExtraction({
      workspace: engine.workspace,
      db: engine.db,
      router: new ProviderRouter([mixedDriver]),
      sessionId: sF2.sessionId,
      config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true },
    });
    expect(extracted.candidates).toHaveLength(1);
    expect(extracted.candidates[0]!.docCount).toBe(1);
    expect(extracted.candidates[0]!.confidence).toBe('low');
    expect(extracted.candidates[0]!.selected).toBe(false);

    // ── F2: draftingVoiceNote scanned during extraction & blocks confirm_anonymized slip ──
    expect(extracted.draftingVoiceLeakWarnings.length).toBeGreaterThan(0);
    await expect(
      createPlaybookImportSlip({
        workspace: engine.workspace,
        db: engine.db,
        sessionId: sF2.sessionId,
        candidates: extracted.candidates,
        localityResolution: 'confirm_anonymized',
        includeDraftingVoiceNote: true,
      }),
    ).rejects.toThrow(PrivacyViolationError);

    // Sanitizing draftingVoiceNote passes the leak gate cleanly
    const cleanSlip = await createPlaybookImportSlip({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: sF2.sessionId,
      candidates: extracted.candidates,
      localityResolution: 'confirm_anonymized',
      includeDraftingVoiceNote: true,
      draftingVoiceNote: 'Direct, commercial tone.',
    });
    expect(cleanSlip.approval.proposedContent).not.toContain('Meridian');

    // ── F3: Discard during an in-flight run never recreates session folder or session.json ──
    const slowDriver = {
      id: 'ollama/slow',
      vendor: 'ollama',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'local' as const, locality: 'local' as const,
      },
      async *runTurn() {
        await new Promise(r => setTimeout(r, 200));
        yield { type: 'text' as const, text: '{"observations":[]}' };
        yield { type: 'done' as const, output: '{"observations":[]}', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };
    const sF3 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: true });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: sF3.sessionId });
    const ac = new AbortController();
    const runPromise = runPlaybookExtraction({
      workspace: engine.workspace,
      db: engine.db,
      router: new ProviderRouter([slowDriver]),
      sessionId: sF3.sessionId,
      config: { ourAuthors: ['Jordan Vance'], keepLocalOnly: true },
      signal: ac.signal,
    }).catch(() => null);
    await new Promise(r => setTimeout(r, 50));
    expect(discardPlaybookImportSession(engine.workspace, sF3.sessionId)).toBe(true);
    ac.abort(new Error('discarded'));
    await runPromise;
    expect(existsSync(join(root, '.counsel', 'playbook-imports', sF3.sessionId))).toBe(false);

    // ── F5: Library mode merges existing file, keeps stays_local, and cites library path in rationale ──
    engine.workspace.writeText(
      'practice/library/nda.md',
      '---\nstays_local: true\nlocality: local_only\n---\n\n# NDA\n\n### Existing Rule\nKeep me.\n',
    );
    const sF5 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: false });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: sF5.sessionId });
    const libSlip = await createPlaybookImportSlip({
      workspace: engine.workspace,
      db: engine.db,
      sessionId: sF5.sessionId,
      candidates: [{ id: '1', topic: 't', title: 'New Rule', action: 'add', green: 'g', yellow: 'y', red: 'r' }],
      localityResolution: 'standard',
      targetMode: 'library',
      librarySlug: 'nda',
    });
    expect(libSlip.approval.targetPath).toBe('practice/library/nda.md');
    expect(libSlip.approval.proposedContent).toContain('Keep me.');
    expect(libSlip.approval.proposedContent).toContain('### New Rule');
    expect(libSlip.approval.proposedContent).toContain('stays_local: true');
    expect(libSlip.approval.rationale).toContain('practice/library/nda.md');
    expect(libSlip.approval.rationale).not.toContain('practice/practice.md');
  });

  test('J2 live locality getter re-checks workspaceLocality and practice.md before every model call (including repair retries)', async () => {
    // 1. Live workspaceLocality getter tightens from standard -> local_only mid-run
    let liveLocality: 'standard' | 'local_only' = 'standard';
    let callsGetter = 0;
    const cloudDriver1 = {
      id: 'openai/gpt-4o',
      vendor: 'openai',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'apikey' as const, locality: 'cloud' as const,
      },
      async *runTurn() {
        callsGetter += 1;
        // Tighten workspace locality during the first call (and return invalid JSON to also verify repair retry is blocked!)
        liveLocality = 'local_only';
        yield { type: 'text' as const, text: 'not valid json' };
        yield { type: 'done' as const, output: 'not valid json', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };
    const s1 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: false });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: s1.sessionId });
    await expect(
      runPlaybookExtraction({
        workspace: engine.workspace,
        db: engine.db,
        router: new ProviderRouter([cloudDriver1]),
        sessionId: s1.sessionId,
        config: { includeAllAuthors: true, keepLocalOnly: false, providerId: 'openai/gpt-4o' },
        workspaceLocality: () => liveLocality,
      }),
    ).rejects.toThrow(PrivacyViolationError);
    expect(callsGetter).toBe(1);

    // 2. practice/practice.md flips to stays_local: true mid-run -> next cloud call is blocked immediately
    let callsPractice = 0;
    const cloudDriver2 = {
      id: 'openai/gpt-4o',
      vendor: 'openai',
      kind: 'direct' as const,
      capabilities: {
        tools: true, caching: false, thinking: false, vision: false, webSearch: false,
        contextTokens: 32_000, auth: 'apikey' as const, locality: 'cloud' as const,
      },
      async *runTurn() {
        callsPractice += 1;
        engine.workspace.writeText('practice/practice.md', '---\nstays_local: true\n---\n\n# Practice\n');
        yield { type: 'text' as const, text: '{"observations":[]}' };
        yield { type: 'done' as const, output: '{"observations":[]}', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };
    const s2 = createPlaybookImportSession({ workspace: engine.workspace, db: engine.db, defaultKeepLocalOnly: false });
    loadSampleRedlinesIntoSession({ workspace: engine.workspace, db: engine.db, sessionId: s2.sessionId });
    await expect(
      runPlaybookExtraction({
        workspace: engine.workspace,
        db: engine.db,
        router: new ProviderRouter([cloudDriver2]),
        sessionId: s2.sessionId,
        config: { includeAllAuthors: true, keepLocalOnly: false, providerId: 'openai/gpt-4o' },
        workspaceLocality: () => 'standard',
      }),
    ).rejects.toThrow(PrivacyViolationError);
    expect(callsPractice).toBe(1);
  });
});
