import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportVaultZip,
  recordExecutedContract,
  recordProvenanceReceipt,
  StateDb,
  WorkspaceStore,
} from '@counsel-os/storage';
import {
  adaptDocketReportToClocks,
  adaptMatterLedgerToPrimitives,
  adaptMatterProvenanceToActs,
  adaptPortfolioLedgerToPrimitives,
  assertActorCanAccessMatter,
  disengagementRate,
  Fact,
  isActorWalledFromMatter,
  JudgmentRecord,
  KernelStore,
  sweepDocketAsClocks,
} from './index';

describe('@counsel-os/kernel — 8 Universal Primitives, Disengagement Ledger & Storage Adapters', () => {
  let root: string;
  let workspace: WorkspaceStore;
  let kernel: KernelStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-kernel-'));
    workspace = new WorkspaceStore(root);
    workspace.ensureLayout();
    kernel = new KernelStore(workspace);
  });

  afterEach(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('persists all 8 primitives to vault-local JSON/Markdown + SQLite and rebuilds cleanly after DB deletion', () => {
    // 1. Actor
    const gc = kernel.upsertActor({
      id: 'actor:gc-1',
      name: 'Alex Rivera',
      kind: 'counsel',
      capacity: 'General Counsel',
      delegatedAuthority: ['sign_nda', 'approve_msa_under_250k'],
      jurisdiction: 'US-DE',
      conflictWalls: ['walled-matter'],
    });
    const vendor = kernel.upsertActor({
      id: 'actor:vendor-1',
      name: 'Synthetic Cloud Corp',
      kind: 'organization',
      capacity: 'Vendor',
      jurisdiction: 'US-CA',
    });
    expect(kernel.getActor(gc.id)?.capacity).toBe('General Counsel');
    expect(workspace.exists('kernel/actors.json')).toBe(true);
    expect(workspace.exists('kernel/actors.md')).toBe(true);
    expect(workspace.readText('kernel/actors.md')).toContain('Alex Rivera');

    // 2. Fact (auto-computes sha256 and stores strictly inside matters/<id>/kernel/facts.json)
    const fact = kernel.upsertFact({
      id: 'fact:msa-signed',
      matterId: 'acme-msa',
      content: 'Master Services Agreement executed effective 2026-01-15 with $500,000 liability cap.',
      data: { liabilityCapUsd: 500000, effectiveDate: '2026-01-15' },
      sourceRef: { kind: 'workspace_file', uri: 'matters/acme-msa/MSA-Executed.pdf' },
      epistemicStatus: 'verified_record',
      asOf: '2026-01-15',
      privilegeTags: ['attorney_client', 'confidential'],
      legalHold: true,
    });
    expect(fact.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(workspace.exists('matters/acme-msa/kernel/facts.json')).toBe(true);

    // 3. Norm
    const norm = kernel.upsertNorm({
      id: 'norm:del-dgcl-141',
      jurisdiction: 'US-DE',
      hierarchy: 'statute',
      citation: '8 Del. C. § 141(f)',
      title: 'Board Action by Unanimous Written Consent',
      effectiveFrom: '2020-01-01',
      verificationStatus: 'verified_live',
      sourceRef: { kind: 'url', uri: 'https://delcode.delaware.gov/title8/c001/sc04/' },
    });
    expect(kernel.listNorms({ jurisdiction: 'DE', hierarchy: 'statute' })).toHaveLength(1);
    expect(norm.verificationStatus).toBe('verified_live');

    // 4. Position
    const pos = kernel.upsertPosition({
      id: 'pos:indemnity-cap',
      matterId: 'acme-msa',
      relation: 'obligation',
      subjectActorId: vendor.id,
      counterActorId: gc.id,
      summary: 'Vendor must defend and indemnify Customer for third-party IP claims.',
      normIds: [norm.id],
      factIds: [fact.id],
      status: 'active',
      severity: 'high',
    });
    expect(kernel.listPositions({ matterId: 'acme-msa', relation: 'obligation' })).toHaveLength(1);
    expect(pos.severity).toBe('high');

    // 5. Clock
    const clock = kernel.upsertClock({
      id: 'clk:renewal-optout',
      matterId: 'acme-msa',
      triggerEvent: 'Annual auto-renewal opt-out notice due 60 days before expiration',
      governingNormId: norm.id,
      jurisdiction: 'US-DE',
      computedDeadline: '2026-11-16',
      consequenceSeverity: 'auto_renew',
      status: 'open',
    });
    expect(kernel.listClocks({ consequenceSeverity: 'auto_renew' })).toHaveLength(1);
    expect(clock.computedDeadline).toBe('2026-11-16');

    // 6. Act
    const act = kernel.upsertAct({
      id: 'act:redline-round-1',
      matterId: 'acme-msa',
      kind: 'redline',
      title: 'Round 1 MSA Redline',
      preconditions: [{ id: 'pre:brackets', description: 'Zero open brackets', satisfied: true }],
      artifactPaths: ['matters/acme-msa/MSA-redline.docx'],
      receiptHash: 'a'.repeat(64),
      status: 'executed',
      executedByActorId: gc.id,
      executedAt: '2026-06-01T12:00:00.000Z',
    });
    expect(kernel.listActs({ kind: 'redline', status: 'executed' })).toHaveLength(1);
    expect(act.receiptHash).toBe('a'.repeat(64));

    // 7. Matter Policy Bridge (reads matter.md locality + privilege tags + conflict walls + legalHold)
    workspace.writeText(
      'matters/acme-msa/matter.md',
      [
        '---',
        'title: "Acme Cloud MSA"',
        'stage: working',
        'locality: enterprise_only',
        'stays_local: true',
        'interaction_mode: supervised',
        'counterparty: "Synthetic Cloud Corp"',
        'privilege_tags: [attorney_client, work_product]',
        'conflict_walls: [walled-matter, deal-team-b]',
        'legal_hold: true',
        '---',
        '',
        '# Acme Cloud MSA',
      ].join('\n'),
    );
    const policy = kernel.matterPolicy('acme-msa');
    expect(policy.locality).toBe('local_only'); // stays_local: true forces local_only
    expect(policy.interactionMode).toBe('supervised');
    expect(policy.privilegeTags).toEqual(['attorney_client', 'work_product']);
    expect(policy.conflictWalls).toEqual(['walled-matter', 'deal-team-b']);
    expect(policy.legalHold).toBe(true);
    expect(isActorWalledFromMatter(gc, policy)).toBe(true);
    expect(() => assertActorCanAccessMatter(gc, policy)).toThrow(/Conflict wall violation/);

    // 8. Judgment & Disengagement Ledger
    const jdg = kernel.recordJudgment({
      id: 'jdg:redline-1',
      proposalId: 'prop-1',
      matterId: 'acme-msa',
      taskClass: 'redline',
      verifierResults: [{ verifier: 'brackets_scanner', passed: true, severity: 'info' }],
      decidedByActorId: gc.id,
      autonomyLevel: 'L2',
      outcome: 'edited',
      disengagementCategory: 'over_redlining',
      diffSummary: 'Lawyer reverted 2 unnecessary definitions edits.',
      createdAt: '2026-06-02T10:00:00.000Z',
    });
    expect(jdg.outcome).toBe('edited');
    expect(workspace.exists('matters/acme-msa/kernel/judgments.json')).toBe(true);
    expect(workspace.exists('matters/acme-msa/kernel/disengagements.md')).toBe(true);
    // Matter-scoped judgment must NOT leak into vault-root kernel/disengagements.md
    expect(workspace.exists('kernel/disengagements.md')).toBe(false);

    // Delete .counsel/kernel.db and verify 100% lossless rebuild from disk!
    const dbPath = kernel.dbPath;
    kernel.close();
    unlinkSync(dbPath);

    kernel = KernelStore.forWorkspace(root, { sync: true });
    expect(kernel.listActors()).toHaveLength(2);
    expect(kernel.listFacts({ matterId: 'acme-msa', legalHold: true })).toHaveLength(1);
    expect(kernel.listNorms()).toHaveLength(1);
    expect(kernel.listPositions()).toHaveLength(1);
    expect(kernel.listClocks()).toHaveLength(1);
    expect(kernel.listActs()).toHaveLength(1);
    expect(kernel.listJudgments()).toHaveLength(1);
    expect(kernel.getJudgment('jdg:redline-1')?.disengagementCategory).toBe('over_redlining');
  });

  test('enforces strict Zod validation and privacy exclusion (excludeMatterIds) across queries', () => {
    expect(() =>
      Fact.parse({
        id: 'bad/id',
        matterId: 'acme',
        content: 'test',
        sourceRef: { kind: 'manual', uri: 'note' },
        sha256: 'not-a-hex-sha',
        epistemicStatus: 'asserted',
        asOf: '2026-01-01',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow();

    kernel.upsertFact({
      matterId: 'Secret-Deal',
      content: 'Confidential local-only deal fact.',
      sourceRef: { kind: 'manual', uri: 'local' },
      epistemicStatus: 'verified_record',
    });
    kernel.upsertFact({
      matterId: 'public-matter',
      content: 'Standard matter fact.',
      sourceRef: { kind: 'manual', uri: 'std' },
      epistemicStatus: 'asserted',
    });
    kernel.recordJudgment({
      proposalId: 'p-secret',
      matterId: 'Secret-Deal',
      taskClass: 'redline',
      decidedByActorId: 'actor:gc',
      autonomyLevel: 'L2',
      outcome: 'rejected',
      disengagementCategory: 'policy_violation',
      createdAt: '2026-06-10T10:00:00.000Z',
    });
    kernel.recordJudgment({
      proposalId: 'p-public',
      matterId: 'public-matter',
      taskClass: 'redline',
      decidedByActorId: 'actor:gc',
      autonomyLevel: 'L2',
      outcome: 'accepted_as_is',
      createdAt: '2026-06-10T11:00:00.000Z',
    });

    // Case-insensitive NFKC exclusion prevents local_only leakage
    const excluded = new Set(['secret-deal']);
    const facts = kernel.listFacts({ excludeMatterIds: excluded });
    expect(facts).toHaveLength(1);
    expect(facts[0]!.matterId).toBe('public-matter');

    const rate = kernel.disengagementRate('redline', {
      excludeMatterIds: excluded,
      asOf: '2026-06-11T00:00:00.000Z',
    });
    expect(rate.totalJudgments).toBe(1);
    expect(rate.disengagements).toBe(0);
    expect(rate.disengagementRate).toBe(0);
  });

  test('computes deterministic disengagementRate(taskClass, window) with fixed clock, taskClass filters, and categories', () => {
    const records: JudgmentRecord[] = [
      JudgmentRecord.parse({
        id: 'j1',
        proposalId: 'p1',
        taskClass: 'redline',
        verifierResults: [
          { verifier: 'brackets', passed: true, severity: 'info' },
          { verifier: 'restraint', passed: true, severity: 'info' },
        ],
        decidedByActorId: 'actor:1',
        autonomyLevel: 'L2',
        outcome: 'accepted_as_is',
        createdAt: '2026-06-01T12:00:00.000Z',
      }),
      JudgmentRecord.parse({
        id: 'j2',
        proposalId: 'p2',
        taskClass: 'redline',
        verifierResults: [{ verifier: 'restraint', passed: false, severity: 'warning' }],
        decidedByActorId: 'actor:1',
        autonomyLevel: 'L2',
        outcome: 'edited',
        disengagementCategory: 'over_redlining',
        createdAt: '2026-06-10T12:00:00.000Z',
      }),
      JudgmentRecord.parse({
        id: 'j3',
        proposalId: 'p3',
        taskClass: 'redline',
        verifierResults: [{ verifier: 'approval_gate', passed: true, severity: 'info' }],
        decidedByActorId: 'actor:1',
        autonomyLevel: 'L3',
        outcome: 'rejected',
        disengagementCategory: 'commercial_posture',
        createdAt: '2026-06-14T12:00:00.000Z',
      }),
      JudgmentRecord.parse({
        id: 'j4',
        proposalId: 'p4',
        taskClass: 'review_slip',
        verifierResults: [{ verifier: 'approval_gate', passed: true, severity: 'info' }],
        decidedByActorId: 'actor:1',
        autonomyLevel: 'L2',
        outcome: 'accepted_as_is',
        createdAt: '2026-06-14T15:00:00.000Z',
      }),
      // Outside 7-day window as of 2026-06-15
      JudgmentRecord.parse({
        id: 'j5',
        proposalId: 'p5',
        taskClass: 'redline',
        verifierResults: [],
        decidedByActorId: 'actor:1',
        autonomyLevel: 'L2',
        outcome: 'rejected',
        disengagementCategory: 'factual_error',
        createdAt: '2026-05-01T12:00:00.000Z',
      }),
    ];

    const allAllTime = disengagementRate(records, undefined, { asOf: '2026-06-15T00:00:00.000Z' });
    expect(allAllTime.totalJudgments).toBe(5);
    expect(allAllTime.acceptedAsIs).toBe(2);
    expect(allAllTime.edited).toBe(1);
    expect(allAllTime.rejected).toBe(2);
    expect(allAllTime.disengagements).toBe(3);
    expect(allAllTime.disengagementRate).toBe(0.6);
    expect(allAllTime.per100Runs).toBe(60);
    expect(allAllTime.verifierPassRate).toBe(0.8); // 4 passed / 5 checks
    expect(allAllTime.byAutonomyLevel).toEqual({ L2: 4, L3: 1 });
    expect(allAllTime.byCategory).toEqual({
      commercial_posture: 1,
      factual_error: 1,
      over_redlining: 1,
    });
    expect(allAllTime.byTaskClass.map(b => b.taskClass)).toEqual(['redline', 'review_slip']);

    // 7-day window filtered to taskClass='redline'
    const redline7d = disengagementRate(records, 'redline', {
      days: 7,
      asOf: '2026-06-15T00:00:00.000Z',
    });
    expect(redline7d.totalJudgments).toBe(2); // j2 (June 10) + j3 (June 14)
    expect(redline7d.disengagements).toBe(2);
    expect(redline7d.per100Runs).toBe(100);
    expect(redline7d.byCategory).toEqual({ commercial_posture: 1, over_redlining: 1 });

    // Date-only window [from, to]
    const dateRange = disengagementRate(records, 'redline', {
      from: '2026-06-01',
      to: '2026-06-12',
    });
    expect(dateRange.totalJudgments).toBe(2); // j1 + j2
    expect(dateRange.disengagementRate).toBe(0.5);
    expect(dateRange.per100Runs).toBe(50);
  });

  test('bridges existing ledger.ts (obligations.json), docket.ts, and provenance.ts non-breakingly', () => {
    // Seed executed contract in obligations.json
    const docPath = 'matters/alpha/executed-msa.txt';
    workspace.writeText(docPath, 'Signed synthetic MSA text');
    recordExecutedContract(workspace, 'alpha', {
      title: 'Alpha Platform MSA',
      counterparty: 'Alpha Corp',
      documentType: 'MSA',
      status: 'active',
      executedPath: docPath,
      effectiveDate: '2026-01-01',
      expirationDate: '2027-01-01',
      autoRenew: true,
      renewalNoticeDays: 60,
      governingLaw: 'Delaware',
      obligations: [
        {
          id: 'ob-soc2',
          description: 'Deliver annual SOC 2 Type II report',
          dueDate: '2026-09-01',
          recurring: 'annually',
          owner: 'counterparty',
          category: 'compliance',
          clauseRef: 'Section 7.3',
        },
        {
          id: 'ob-pay',
          description: 'Pay annual platform invoice net 30',
          dueDate: '2026-07-01',
          owner: 'us',
          category: 'payment',
        },
      ],
    });

    // Seed matter.md frontmatter deadline for docket.ts
    workspace.writeText(
      'matters/alpha/matter.md',
      [
        '---',
        'title: "Alpha Matter"',
        'locality: standard',
        'deadlines:',
        '  - date: "2026-07-15"',
        '    action: "File statutory notice of election"',
        '    type: "statute_of_limitations"',
        '---',
        '# Alpha Matter',
      ].join('\n'),
    );

    // Seed provenance receipt with K2 actor + disengagementRef
    const receipt = recordProvenanceReceipt(workspace, {
      matterId: 'alpha',
      artifactPath: docPath,
      artifactKind: 'docx-clean',
      artifactBytes: workspace.readBytes(docPath),
      tool: 'documents.executionPackage',
      author: 'Alex Rivera',
      actor: { id: 'actor:gc-1', name: 'Alex Rivera', kind: 'counsel', capacity: 'General Counsel' },
      disengagementRef: 'jdg:redline-1',
      gates: { openBrackets: 0, qaErrors: 0, cleanCommentsStripped: true, readyToSign: true },
    });

    // 1. Ledger adapter
    const adaptedLedger = adaptMatterLedgerToPrimitives(workspace, 'alpha', {
      principalActorId: 'actor:vault:demo',
      principalName: 'Demo Corp',
    });
    expect(adaptedLedger.actors).toHaveLength(2);
    expect(adaptedLedger.facts).toHaveLength(1);
    expect(adaptedLedger.norms).toHaveLength(1);
    expect(adaptedLedger.norms[0]!.hierarchy).toBe('contract');
    expect(adaptedLedger.positions).toHaveLength(2);
    expect(adaptedLedger.positions.find(p => p.summary.includes('SOC 2'))?.relation).toBe('right');
    expect(adaptedLedger.positions.find(p => p.summary.includes('invoice'))?.relation).toBe('obligation');
    // 2 obligation clocks + 1 auto-renewal notice clock + 1 expiration clock = 4
    expect(adaptedLedger.clocks).toHaveLength(4);
    expect(adaptedLedger.clocks.some(c => c.consequenceSeverity === 'auto_renew')).toBe(true);

    // Portfolio adapter respects excludeMatterIds
    const portfolioExcluded = adaptPortfolioLedgerToPrimitives(workspace, {
      excludeMatterIds: new Set(['alpha']),
    });
    expect(portfolioExcluded.positions).toHaveLength(0);
    expect(portfolioExcluded.excludedMattersCount).toBe(1);

    // 2. Docket adapter
    const swept = sweepDocketAsClocks(workspace, { asOfDate: '2026-06-20', windowDays: 60 });
    expect(swept.clocks.length).toBeGreaterThanOrEqual(3);
    const statutory = swept.clocks.find(c => c.triggerEvent.includes('statutory notice'));
    expect(statutory?.consequenceSeverity).toBe('fatal');
    expect(statutory?.status).toBe('due_soon');
    const reportOnly = adaptDocketReportToClocks(swept.report);
    expect(reportOnly.clocks.length).toBe(swept.clocks.length);

    // 3. Provenance adapter
    const adaptedActs = adaptMatterProvenanceToActs(workspace, 'alpha');
    expect(adaptedActs.acts).toHaveLength(1);
    const act = adaptedActs.acts[0]!;
    expect(act.receiptHash).toBe(receipt.receiptHash);
    expect(act.executedByActorId).toBe('actor:gc-1');
    expect(act.disengagementRef).toBe('jdg:redline-1');
    expect(act.preconditions.every(p => p.satisfied)).toBe(true);

    // 4. Matter Policy Bridge reconciles with StateDb + workspace floor (stricter wins)
    const stateDb = StateDb.forWorkspace(root);
    try {
      stateDb.createMatter({ id: 'alpha', title: 'Alpha Matter', locality: 'enterprise_only' });
      const bridged = kernel.matterPolicy('alpha', { db: stateDb, workspaceLocality: 'standard' });
      expect(bridged.locality).toBe('enterprise_only');
      expect(bridged.source).toBe('merged');
    } finally {
      stateDb.close();
    }

    // 5. Sanitized Vault Export includes kernel JSON/MD files and excludes .counsel/kernel.db*
    kernel.upsertActor({ id: 'actor:export-test', name: 'Export Tester', kind: 'person' });
    const exported = exportVaultZip(workspace, {
      version: 1,
      id: 'test-vault',
      name: 'Test Vault',
      kind: 'company',
      defaultLocality: 'standard',
      autonomyCeiling: 'L2',
      credentialScope: 'isolated',
      connectors: {},
      mcpServers: [],
    });
    expect(exported.manifest.files.some(f => f.path === 'kernel/actors.json')).toBe(true);
    expect(exported.manifest.files.some(f => f.path.includes('kernel.db'))).toBe(false);
    expect(exported.manifest.excluded).toContain('.counsel/kernel.db*');
  });

  test('returns verifierPassRate=null when zero verifier checks exist and renders n/a in markdown', () => {
    const empty = disengagementRate([], 'all', { asOf: '2026-06-15T00:00:00.000Z' });
    expect(empty.verifierPassRate).toBeNull();

    kernel.recordJudgment({
      id: 'jdg:no-verifiers',
      proposalId: 'prop-no-verifiers',
      taskClass: 'review_slip',
      verifierResults: [],
      decidedByActorId: 'actor:gc',
      autonomyLevel: 'L2',
      outcome: 'rejected',
      disengagementCategory: 'commercial_posture',
      createdAt: '2026-06-15T00:00:00.000Z',
    });
    const rate = kernel.disengagementRate('review_slip', { asOf: '2026-06-16T00:00:00.000Z' });
    expect(rate.verifierPassRate).toBeNull();
    expect(workspace.readText('kernel/disengagements.md')).toContain('Verifier pass rate: **n/a**');
  });

  test('ensureVaultActor omits email, scrubs legacy email metadata, and avoids no-op rewrites', async () => {
    const manifest = {
      id: 'synth-co',
      name: 'Synthetic Co',
      kind: 'company' as const,
      principal: 'Synthetic Co Inc.',
      defaultActor: {
        name: 'Jordan Lee',
        role: 'General Counsel',
        email: 'jordan@example.com',
        jurisdiction: 'US-DE',
      },
    };
    const first = kernel.ensureVaultActor(manifest);
    expect(workspace.readText('kernel/actors.json')).not.toContain('jordan@example.com');
    expect(first.metadata).toBeUndefined();

    // Repeated call with unchanged manifest must not rewrite or bump updatedAt
    await Bun.sleep(10);
    const second = kernel.ensureVaultActor(manifest);
    expect(second.updatedAt).toBe(first.updatedAt);

    // Scrub legacy email if previously written to actors.json
    kernel.upsertActor({
      id: first.id,
      name: first.name,
      kind: first.kind,
      capacity: first.capacity,
      jurisdiction: first.jurisdiction,
      delegatedAuthority: first.delegatedAuthority,
      metadata: { email: 'legacy@example.com', team: 'corporate' },
    });
    expect(workspace.readText('kernel/actors.json')).toContain('legacy@example.com');
    const scrubbed = kernel.ensureVaultActor(manifest);
    expect(workspace.readText('kernel/actors.json')).not.toContain('legacy@example.com');
    expect(scrubbed.metadata).toEqual({ team: 'corporate' });
  });

  test('matterPolicy bridge without StateDb reconciles both folder matter.md and single-file <id>.md (stricter wins)', () => {
    workspace.writeText('matters/acme/matter.md', '---\nlocality: standard\ninteraction_mode: working\n---\n# Acme Dir\n');
    workspace.writeText('matters/acme.md', '---\nlocality: local_only\ninteraction_mode: advisory\nlegal_hold: true\n---\n# Acme File\n');

    const policy = kernel.matterPolicy('acme');
    expect(policy.locality).toBe('local_only');
    expect(policy.interactionMode).toBe('advisory');
    expect(policy.legalHold).toBe(true);
  });

  test('matterPolicy bridge enforces strictest locality and records warnings for duplicate privacy keys', () => {
    workspace.writeText(
      'matters/dup-matter/matter.md',
      '---\ntitle: Dup Matter\nlocality: local_only\nlocality: standard\n---\n# Dup Matter\n',
    );
    const policy = kernel.matterPolicy('dup-matter');
    expect(policy.locality).toBe('local_only');
    expect(policy.policyWarnings.join(' ')).toContain('Duplicate locality');
  });

  test('tracks malformedFiles during syncFromWorkspace and clears them once repaired', () => {
    workspace.writeText('kernel/judgments.json', '{ bad json');
    const report = kernel.syncFromWorkspace();
    expect(report.malformedFiles).toHaveLength(1);
    expect(report.malformedFiles[0]!.path).toBe('kernel/judgments.json');
    expect(kernel.getMalformedFiles()).toHaveLength(1);

    // Repair file -> sync clears malformedFiles
    workspace.writeText('kernel/judgments.json', '{"version":1,"items":[]}\n');
    const clean = kernel.syncFromWorkspace();
    expect(clean.malformedFiles).toHaveLength(0);
    expect(kernel.getMalformedFiles()).toHaveLength(0);
  });
});
