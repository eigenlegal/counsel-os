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

  test('K2 optional actor + disengagementRef bind cryptographically without breaking pre-K2 receipts/hashes', () => {
    const artPath = 'matters/legacy/Output.docx';
    const artBytes = new TextEncoder().encode('legacy-doc-bytes');
    workspace.writeBytesExclusive(artPath, artBytes);

    // 1. Simulate a pre-K2 receipt (without actor or disengagementRef) recorded and then verified
    const legacyReceipt = recordProvenanceReceipt(workspace, {
      matterId: 'legacy',
      artifactPath: artPath,
      artifactKind: 'docx-redline',
      artifactBytes: artBytes,
      tool: 'documents.redline',
      author: 'Counsel OS',
      matterLocality: 'standard',
    });
    expect(legacyReceipt.actor).toBeUndefined();
    expect(legacyReceipt.disengagementRef).toBeUndefined();
    const verifyLegacy = verifyMatterProvenance(workspace, 'legacy', artPath);
    expect(verifyLegacy.receipts).toHaveLength(1);
    expect(verifyLegacy.receipts[0]!.receiptTampered).toBe(false);

    // 2. Record a K2 receipt WITH actor + disengagementRef chained onto the legacy receipt
    const k2Receipt = recordProvenanceReceipt(workspace, {
      matterId: 'legacy',
      artifactPath: artPath,
      artifactKind: 'docx-redline',
      artifactBytes: artBytes,
      tool: 'documents.redline',
      author: 'Alex Rivera',
      actor: {
        id: 'actor:vault:demo',
        name: 'Alex Rivera',
        kind: 'counsel',
        capacity: 'General Counsel',
        jurisdiction: 'US-CA',
      },
      disengagementRef: 'jdg-abc12345',
      matterLocality: 'standard',
    });
    expect(k2Receipt.prevReceiptHash).toBe(legacyReceipt.receiptHash);
    expect(k2Receipt.actor?.id).toBe('actor:vault:demo');
    expect(k2Receipt.disengagementRef).toBe('jdg-abc12345');

    const verifyChain = verifyMatterProvenance(workspace, 'legacy', artPath);
    expect(verifyChain.receipts).toHaveLength(2);
    expect(verifyChain.receipts.every(r => !r.receiptTampered)).toBe(true);

    // 3. Tampering with actor or disengagementRef on disk MUST be caught!
    const provPath = provenancePathForMatter('legacy');
    const tampered = workspace.readText(provPath).replace('jdg-abc12345', 'jdg-forged99');
    workspace.writeText(provPath, tampered);
    const verifyTampered = verifyMatterProvenance(workspace, 'legacy', artPath);
    expect(verifyTampered.receipts[0]!.receiptTampered).toBe(true);
    // Legacy predecessor receipt still verifies cleanly
    expect(verifyTampered.receipts[1]!.receiptTampered).toBe(false);
  });
});
