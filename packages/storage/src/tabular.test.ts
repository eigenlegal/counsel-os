import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceStore } from './workspace';
import {
  createMatterTable,
  deleteMatterTable,
  isTabularReviewFilePath,
  listMatterTables,
  readMatterTable,
  saveMatterTable,
  tabularPathForTable,
  updateMatterTable,
} from './tabular';

const tempDirs: string[] = [];
function mkWorkspace(): WorkspaceStore {
  const dir = mkdtempSync(join(tmpdir(), 'counsel-tabular-storage-'));
  tempDirs.push(dir);
  const ws = new WorkspaceStore(dir);
  ws.ensureLayout();
  return ws;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@counsel-os/storage tabular review persistence', () => {
  test('persists tables as plain JSON under matters/<matterId>/tables/<tableId>.json and supports CRUD + column updates', () => {
    const ws = mkWorkspace();
    ws.writeText('matters/m1/matter.md', '---\ntitle: Alpha Deal\nlocality: standard\n---\n');
    ws.writeText('matters/m1/originals/nda-a.md', '# NDA A\nGoverned by Delaware law.');
    ws.writeText('matters/m1/originals/nda-b.txt', 'NDA B governed by New York law.');

    const created = createMatterTable(ws, {
      matterId: 'm1',
      title: 'NDA Matrix',
      presetId: 'nda_review',
      docPaths: ['matters/m1/originals/nda-a.md', 'matters/m1/originals/nda-b.txt'],
    });

    expect(created.path).toBe('matters/m1/tables/nda-matrix.json');
    expect(isTabularReviewFilePath(created.path)).toBe(true);
    expect(ws.exists(tabularPathForTable('m1', 'nda-matrix'))).toBe(true);
    expect(created.table.rows).toHaveLength(2);
    expect(created.table.columns.length).toBeGreaterThanOrEqual(5);

    // Seed an extracted cell, then update columns (reorder + add + edit prompt of one column)
    const govCol = created.table.columns[0]!;
    const survCol = created.table.columns[1]!;
    created.table.rows[0]!.cells[govCol.id]!.value = 'Delaware';
    created.table.rows[0]!.cells[govCol.id]!.verificationStatus = 'green';
    created.table.rows[0]!.cells[survCol.id]!.value = '3 years';
    created.table.rows[0]!.cells[survCol.id]!.verificationStatus = 'green';
    saveMatterTable(ws, created.table);

    const updated = updateMatterTable(ws, 'm1', created.table.id, {
      columns: [
        // Keep govCol unchanged (moved second), change survCol prompt (moved first), add custom column
        { ...survCol, prompt: 'Updated survival prompt with trade secret carve-out.' },
        govCol,
        { label: 'Jurisdiction Venue', prompt: 'Identify exclusive venue.' },
      ],
    });

    expect(updated.table.columns.map(c => c.id)).toEqual([
      survCol.id,
      govCol.id,
      'jurisdiction-venue',
    ]);
    // Unchanged column preserves extracted cell
    expect(updated.table.rows[0]!.cells[govCol.id]!.value).toBe('Delaware');
    expect(updated.table.rows[0]!.cells[govCol.id]!.verificationStatus).toBe('green');
    // Prompt-changed column resets to pending
    expect(updated.table.rows[0]!.cells[survCol.id]!.verificationStatus).toBe('pending');
    expect(updated.table.rows[0]!.cells[survCol.id]!.value).toBeNull();
    // Newly added column starts pending
    expect(updated.table.rows[0]!.cells['jurisdiction-venue']!.verificationStatus).toBe('pending');

    const listed = listMatterTables(ws, 'm1');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.greenCount).toBe(1);

    expect(readMatterTable(ws, 'm1', created.table.id)?.title).toBe('NDA Matrix');
    expect(deleteMatterTable(ws, 'm1', created.table.id)).toBe(true);
    expect(readMatterTable(ws, 'm1', created.table.id)).toBeNull();
  });

  test('enforces strict matter boundary and rejects cross-matter, internal metadata, and unsupported files', () => {
    const ws = mkWorkspace();
    ws.writeText('matters/m1/matter.md', '---\ntitle: M1\n---\n');
    ws.writeText('matters/m2/matter.md', '---\ntitle: M2\n---\n');
    ws.writeText('matters/m2/originals/secret.txt', 'Other matter secret');
    ws.writeText('matters/m1/originals/script.sh', '#!/bin/sh');

    expect(() =>
      createMatterTable(ws, {
        matterId: 'm1',
        title: 'Bad Cross Matter',
        presetId: 'nda_review',
        docPaths: ['matters/m2/originals/secret.txt'],
      }),
    ).toThrow(/does not belong to matter/);

    expect(() =>
      createMatterTable(ws, {
        matterId: 'm1',
        title: 'Bad Metadata',
        presetId: 'nda_review',
        docPaths: ['matters/m1/matter.md'],
      }),
    ).toThrow(/Internal metadata file/);

    expect(() =>
      createMatterTable(ws, {
        matterId: 'm1',
        title: 'Bad Ext',
        presetId: 'nda_review',
        docPaths: ['matters/m1/originals/script.sh'],
      }),
    ).toThrow(/Unsupported document format/);
  });
});
