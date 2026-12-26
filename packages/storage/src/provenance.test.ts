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

describe('Verifiable SHA-256 / HMAC Provenance Receipts (Milestone D + Opus 5.6 M1/L5 regressions)', () => {
  let root: string;
  let workspace: WorkspaceStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-v2-prov-'));
    workspace = new WorkspaceStore(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('verifies intact artifacts, detects post-generation edits, detects tampered & cross-matter receipts, and supports keyed HMAC', () => {
    const origBytes = new TextEncoder().encode('original-contract-bytes');
    const artBytes = new TextEncoder().encode('generated-clean-execution-bytes');
    const origPath = 'matters/acme/originals/MSA.docx';
    const artPath = 'matters/acme/MSA-Clean.docx';
    workspace.writeBytesExclusive(origPath, origBytes);
    workspace.writeBytesExclusive(artPath, artBytes);

    const secretKey = 'firm-local-hmac-key-0123456789';
    const receipt = recordProvenanceReceipt(workspace, {
      matterId: 'acme',
      artifactPath: `./${artPath}`, // L5: leading `./` normalized cleanly!
      artifactKind: 'docx-clean',
      artifactBytes: artBytes,
      sourceInputs: [{ path: origPath, bytes: origBytes }],
      tool: 'docx_create_execution_package',
      providerId: 'ollama/qwen3:14b',
      modelLocality: 'local',
      matterLocality: 'local_only',
      gates: { appliedEdits: 2, skippedEdits: 0, openBrackets: 0, cleanCommentsStripped: true, readyToSign: true },
      hmacKey: secretKey,
    });

    // 1. Intact artifact verifies cleanly with HMAC key (and detects wrong/missing key!)
    const v1 = verifyMatterProvenance(workspace, 'acme', artPath, { hmacKey: secretKey });
    expect(v1.receipts).toHaveLength(1);
    expect(v1.receipts[0]!.artifactIntegrity).toBe('verified');
    expect(v1.receipts[0]!.receiptTampered).toBe(false);
    expect(v1.receipts[0]!.receipt.id).toBe(receipt.id);

    // M1: Forging without the HMAC key is detected!
    const vWrongKey = verifyMatterProvenance(workspace, 'acme', artPath, { hmacKey: 'wrong-key' });
    expect(vWrongKey.receipts[0]!.receiptTampered).toBe(true);

    // L5: Copying provenance.json into another matter flags `receiptTampered: true`!
    const provPath = provenancePathForMatter('acme');
    workspace.writeText(provenancePathForMatter('other-matter'), workspace.readText(provPath));
    const vCross = verifyMatterProvenance(workspace, 'other-matter', undefined, { hmacKey: secretKey });
    expect(vCross.receipts[0]!.receiptTampered).toBe(true);
    expect(vCross.receipts[0]!.tamperReason).toContain('belongs to matter');

    // 2. Modifying artifact bytes on disk flags `modified_after_generation`
    workspace.writeText(artPath, 'manually-edited-in-word');
    const v2 = verifyMatterProvenance(workspace, 'acme', artPath, { hmacKey: secretKey });
    expect(v2.receipts[0]!.artifactIntegrity).toBe('modified_after_generation');
    expect(v2.receipts[0]!.receiptTampered).toBe(false);

    // 3. Tampering with provenance.json flags `receiptTampered: true`
    const rawProv = workspace.readText(provPath).replace('"local_only"', '"standard"');
    workspace.writeText(provPath, rawProv);
    const v3 = verifyMatterProvenance(workspace, 'acme', artPath, { hmacKey: secretKey });
    expect(v3.receipts[0]!.receiptTampered).toBe(true);

    // 4. Removing artifact flags `missing`
    unlinkSync(workspace.resolveSafe(artPath).abs);
    const v4 = verifyMatterProvenance(workspace, 'acme', artPath, { hmacKey: secretKey });
    expect(v4.receipts[0]!.artifactIntegrity).toBe('missing');
  });
});
