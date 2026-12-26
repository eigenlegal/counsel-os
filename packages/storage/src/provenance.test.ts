import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  provenancePathForMatter,
  recordProvenanceReceipt,
  verifyMatterProvenance,
  WorkspaceStore,
} from './index';

describe('Verifiable SHA-256 Provenance Receipts (Milestone D)', () => {
  let root: string;
  let workspace: WorkspaceStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-prov-'));
    workspace = new WorkspaceStore(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('verifies intact artifacts, detects post-generation edits, detects tampered receipts, and detects missing files', () => {
    const origBytes = new TextEncoder().encode('original-contract-bytes');
    const artBytes = new TextEncoder().encode('generated-clean-execution-bytes');
    const origPath = 'matters/acme/originals/MSA.docx';
    const artPath = 'matters/acme/MSA-Clean.docx';
    workspace.writeBytesExclusive(origPath, origBytes);
    workspace.writeBytesExclusive(artPath, artBytes);

    const receipt = recordProvenanceReceipt(workspace, {
      matterId: 'acme',
      artifactPath: artPath,
      artifactKind: 'docx-clean',
      artifactBytes: artBytes,
      sourceInputs: [{ path: origPath, bytes: origBytes }],
      tool: 'docx_create_execution_package',
      providerId: 'ollama/qwen3:14b',
      modelLocality: 'local',
      matterLocality: 'local_only',
      gates: { appliedEdits: 2, skippedEdits: 0, openBrackets: 0, cleanCommentsStripped: true, readyToSign: true },
    });

    // 1. Intact artifact verifies cleanly
    const v1 = verifyMatterProvenance(workspace, 'acme', artPath);
    expect(v1.receipts).toHaveLength(1);
    expect(v1.receipts[0]!.artifactIntegrity).toBe('verified');
    expect(v1.receipts[0]!.receiptTampered).toBe(false);
    expect(v1.receipts[0]!.receipt.id).toBe(receipt.id);

    // 2. Modifying artifact bytes on disk flags `modified_after_generation`
    workspace.writeText(artPath, 'manually-edited-in-word');
    const v2 = verifyMatterProvenance(workspace, 'acme', artPath);
    expect(v2.receipts[0]!.artifactIntegrity).toBe('modified_after_generation');
    expect(v2.receipts[0]!.receiptTampered).toBe(false);

    // 3. Tampering with provenance.json flags `receiptTampered: true`
    const provPath = provenancePathForMatter('acme');
    const rawProv = workspace.readText(provPath).replace('"local_only"', '"standard"');
    workspace.writeText(provPath, rawProv);
    const v3 = verifyMatterProvenance(workspace, 'acme', artPath);
    expect(v3.receipts[0]!.receiptTampered).toBe(true);

    // 4. Removing artifact flags `missing`
    unlinkSync(workspace.resolveSafe(artPath).abs);
    const v4 = verifyMatterProvenance(workspace, 'acme', artPath);
    expect(v4.receipts[0]!.artifactIntegrity).toBe('missing');
  });
});
