import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDocx } from '@counsel-os/documents/testing';
import {
  isProtectedKnowledgePath,
  StateDb,
  sweepDocket,
  WorkspaceConflictError,
  WorkspaceStore,
} from './index';

let root: string;
let workspace: WorkspaceStore;
let db: StateDb;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'counsel-v2-storage-'));
  workspace = new WorkspaceStore(root);
  workspace.ensureLayout();
  db = StateDb.forWorkspace(root);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('@counsel-os/storage', () => {
  test('enforces path guards, symlink rejection, and optimistic version locking', () => {
    expect(() => workspace.resolveSafe('../escape.md')).toThrow('outside workspace');
    expect(() => workspace.resolveSafe('practice\\bad.md')).toThrow('backslashes');
    expect(() => workspace.resolveSafe('.counsel/state.db')).toThrow('reserved');
    // H2 regression: Unicode long-s `\u017f` NFKC-folds to `s` on case-insensitive APFS
    expect(() => workspace.resolveSafe('.coun\u017fel/state.db')).toThrow();
    expect(() => workspace.resolveSafe('practice/evil:stream.md')).toThrow();
    expect(() => workspace.resolveSafe('practice/trailing.')).toThrow();

    const link = join(root, 'matters', 'leak.md');
    symlinkSync('/etc/hosts', link);
    expect(() => workspace.readText('matters/leak.md')).toThrow('symlinks');

    expect(isProtectedKnowledgePath('practice/practice.md')).toBe(true);
    expect(isProtectedKnowledgePath('counterparties/acme.md')).toBe(true);
    expect(isProtectedKnowledgePath('matters/acme/matter.md')).toBe(false);

    const v1 = workspace.writeText('matters/acme/notes.md', 'Round 1', { expectedVersion: null });
    expect(() => workspace.writeText('matters/acme/notes.md', 'Round 2', { expectedVersion: 'wrong' })).toThrow(
      WorkspaceConflictError,
    );
    const v2 = workspace.writeText('matters/acme/notes.md', 'Round 2', { expectedVersion: v1 });
    expect(v2).not.toBe(v1);
  });

  test('indexes markdown and .docx into SQLite FTS5 and filters by matter/kind', async () => {
    workspace.writeText('practice/practice.md', '# Practice\nStandard liability cap is 12 months of fees.');
    workspace.writeText('counterparties/acme.md', '# Acme Corp\nAgreed to 24 month indemnification cap.');
    const docx = buildDocx({
      blocks: [{ runs: ['Master Services Agreement with Acme Corp containing an uncapped data breach indemnity.'] }],
    });
    workspace.writeBytesExclusive('matters/acme-msa/originals/msa.docx', docx);

    const first = await db.indexWorkspace(workspace);
    expect(first.indexed).toBe(3);

    const hits = db.search('indemnity OR indemnification');
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits.some(h => h.path === 'matters/acme-msa/originals/msa.docx')).toBe(true);
    expect(db.search('indemnity', { matterId: 'acme-msa' }).map(h => h.path)).toEqual([
      'matters/acme-msa/originals/msa.docx',
    ]);

    // Second pass with no changes skips everything.
    const second = await db.indexWorkspace(workspace);
    expect(second.indexed).toBe(0);
  });

  test('manages approvals with optimistic conflict protection', () => {
    const matter = db.createMatter({ title: 'Acme MSA', locality: 'local_only' });
    const thread = db.createThread({ matterId: matter.id, title: 'Review MSA' });
    const curVer = workspace.version('practice/practice.md');

    const approval = db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Add 24-month cap fallback for strategic accounts',
      proposedContent: '# Your Practice\nFallback: 24 months for strategic accounts.\n',
      expectedVersion: curVer,
    });

    const applied = db.decideApproval(approval.id, 'approve', workspace);
    expect(applied.approval.status).toBe('approved');
    expect(workspace.readText('practice/practice.md')).toContain('24 months');

    // Stale version conflict is rejected without clobbering.
    const stale = db.createApproval({
      threadId: thread.id,
      kind: 'practice_update',
      targetPath: 'practice/practice.md',
      rationale: 'Stale write',
      proposedContent: 'Clobber',
      expectedVersion: curVer,
    });
    const conflict = db.decideApproval(stale.id, 'approve', workspace);
    expect(conflict.approval.status).toBe('conflict');
    expect(workspace.readText('practice/practice.md')).toContain('24 months');
  });

  test('H8 & H11 regressions: docket parses unindented YAML, local dates, and NFD Unicode matter folders (Société)', () => {
    const nfdName = 'Société'.normalize('NFD');
    workspace.writeText(
      `matters/${nfdName}/matter.md`,
      ['---', 'title: Société Filing', 'deadlines:', '- date: 2026-10-10', '  action: ANSWER DUE', '  type: filing', '---'].join('\n'),
    );
    workspace.writeText(
      'matters/unindented/matter.md',
      [
        '---',
        'title: Unindented YAML',
        'deadlines:',
        '- date: 2026-10-10',
        '  action: Unindented item',
        '  type: notice',
        '---',
      ].join('\n'),
    );
    workspace.writeText(
      'matters/broken/matter.md',
      ['---', 'title: Broken', 'deadlines: "not-a-list"', '---'].join('\n'),
    );
    const report = sweepDocket(workspace, { asOfDate: '2026-10-10', windowDays: 30 });
    expect(report.dueSoon.some(d => d.action === 'ANSWER DUE')).toBe(true);
    expect(report.dueSoon.some(d => d.action === 'Unindented item' && d.daysUntil === 0)).toBe(true);
    expect(report.malformed.some(d => d.matterId === 'broken')).toBe(true);
  });

  test('docket sweep classifies overdue, due_soon, upcoming, and malformed dates', () => {
    workspace.writeText(
      'matters/acme/matter.md',
      [
        '---',
        'title: Acme MSA',
        'deadlines:',
        '  - date: 2026-09-01',
        '    action: Past filing',
        '    type: filing',
        '  - date: 2026-10-15',
        '    action: Auto-renewal notice',
        '    type: renewal',
        '  - date: 2027-02-01',
        '    action: Annual audit',
        '    type: audit',
        '  - date: 2026-02-30',
        '    action: Bad date',
        '    type: notice',
        '---',
        '# Acme MSA',
      ].join('\n'),
    );
    const report = sweepDocket(workspace, { asOf: new Date('2026-10-01T00:00:00Z'), windowDays: 30 });
    expect(report.overdue).toHaveLength(1);
    expect(report.dueSoon).toHaveLength(1);
    expect(report.upcoming).toHaveLength(1);
    expect(report.malformed).toHaveLength(1);
  });

  test('list() and walkFiles() invoke onSkipped for non-junk unsafe filenames, symlinks, and unreadable dirs while ignoring OS junk', () => {
    workspace.writeText('matters/m-skip/agreement.md', '# Clean Agreement\n');
    writeFileSync(join(root, 'matters/m-skip/.DS_Store'), 'junk');
    writeFileSync(join(root, 'matters/m-skip/._agreement.md'), 'appledouble');
    writeFileSync(join(root, 'matters/m-skip/Amendment 1:2.md'), 'colon in name');
    writeFileSync(join(root, 'external.md'), 'outside target');
    symlinkSync(join(root, 'external.md'), join(root, 'matters/m-skip/linked.md'));
    mkdirSync(join(root, 'matters/m-skip/node_modules'), { recursive: true });
    writeFileSync(join(root, 'matters/m-skip/node_modules/side-letter.md'), 'reserved dir');
    const lockedDir = join(root, 'matters/m-skip/unreadable');
    mkdirSync(lockedDir);
    writeFileSync(join(lockedDir, 'hidden.md'), 'cannot read');
    chmodSync(lockedDir, 0);

    try {
      const skipped: Array<{ path: string; reason: string }> = [];
      const files = workspace.walkFiles('matters/m-skip', (badPath, reason) => {
        skipped.push({ path: badPath, reason });
      });

      expect(files.map(f => f.path)).toEqual(['matters/m-skip/agreement.md']);
      const skippedPaths = skipped.map(s => s.path);
      expect(skippedPaths).toContain('matters/m-skip/Amendment 1:2.md');
      expect(skippedPaths).toContain('matters/m-skip/linked.md');
      expect(skippedPaths).toContain('matters/m-skip/unreadable');
      expect(skippedPaths).toContain('matters/m-skip/node_modules');
      expect(skippedPaths.some(p => p.includes('.DS_Store') || p.includes('._agreement'))).toBe(false);
    } finally {
      chmodSync(lockedDir, 0o755);
    }

    // Root `.counsel` stays silently skipped during root list(), while resolveCanonicalMatterId resolves real folder names
    const rootSkipped: string[] = [];
    workspace.list('.', badPath => rootSkipped.push(badPath));
    expect(rootSkipped).not.toContain('.counsel');
    expect(workspace.resolveCanonicalMatterId('m-skip')).toBe('m-skip');
  });
});
