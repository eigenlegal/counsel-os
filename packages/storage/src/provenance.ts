import { createHash, createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ArtifactKind, MatterLocality } from '@counsel-os/contracts';
import { WorkspaceConflictError, type WorkspaceStore } from './workspace';

export const PROVENANCE_FILENAME = 'provenance.json';
const MAX_RECEIPTS_PER_MATTER = 2000;

export const ProvenanceSourceInput = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ProvenanceSourceInput = z.infer<typeof ProvenanceSourceInput>;

export const ProvenanceGates = z.object({
  appliedEdits: z.number().int().nonnegative().optional(),
  skippedEdits: z.number().int().nonnegative().optional(),
  openBrackets: z.number().int().nonnegative().optional(),
  qaErrors: z.number().int().nonnegative().optional(),
  cleanCommentsStripped: z.boolean().optional(),
  readyToSign: z.boolean().optional(),
});
export type ProvenanceGates = z.infer<typeof ProvenanceGates>;

export const ProvenanceActorRef = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  kind: z.string().trim().min(1).max(60).optional(),
  capacity: z.string().trim().max(160).optional(),
  jurisdiction: z.string().trim().max(120).optional(),
});
export type ProvenanceActorRef = z.infer<typeof ProvenanceActorRef>;

export const ProvenanceReceipt = z.object({
  id: z.string().min(1),
  matterId: z.string().min(1),
  createdAt: z.string(),
  artifactPath: z.string().min(1),
  artifactKind: ArtifactKind,
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/),
  artifactBytes: z.number().int().nonnegative(),
  sourceInputs: z.array(ProvenanceSourceInput).default([]),
  tool: z.string().min(1),
  providerId: z.string().optional(),
  modelLocality: z.enum(['local', 'cloud']).optional(),
  author: z.string().optional(),
  actor: ProvenanceActorRef.optional(),
  disengagementRef: z.string().trim().min(1).max(160).optional(),
  matterLocality: MatterLocality.optional(),
  gates: ProvenanceGates.optional(),
  prevReceiptHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  signedWithKey: z.boolean().optional(),
  receiptHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ProvenanceReceipt = z.infer<typeof ProvenanceReceipt>;

export const MatterProvenanceFile = z.object({
  version: z.literal(1).default(1),
  receipts: z.array(ProvenanceReceipt).default([]),
  prunedCount: z.number().int().nonnegative().optional(),
});
export type MatterProvenanceFile = z.infer<typeof MatterProvenanceFile>;

export interface VerifiedProvenanceReceipt {
  receipt: ProvenanceReceipt;
  artifactIntegrity: 'verified' | 'modified_after_generation' | 'missing';
  receiptTampered: boolean;
  tamperReason?: string;
  currentSha256?: string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertSafeMatterId(matterId: string): string {
  const trimmed = matterId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
    throw new Error(`Invalid matter ID for provenance: "${matterId}"`);
  }
  return trimmed;
}

export function provenancePathForMatter(matterId: string): string {
  return `matters/${assertSafeMatterId(matterId)}/${PROVENANCE_FILENAME}`;
}

function computeReceiptDigest(r: Omit<ProvenanceReceipt, 'receiptHash'>, hmacKey?: string): string {
  const canonical = JSON.stringify({
    id: r.id,
    matterId: r.matterId,
    createdAt: r.createdAt,
    artifactPath: r.artifactPath,
    artifactKind: r.artifactKind,
    artifactSha256: r.artifactSha256,
    artifactBytes: r.artifactBytes,
    sourceInputs: r.sourceInputs,
    tool: r.tool,
    providerId: r.providerId ?? null,
    modelLocality: r.modelLocality ?? null,
    author: r.author ?? null,
    matterLocality: r.matterLocality ?? null,
    gates: r.gates ?? null,
    prevReceiptHash: r.prevReceiptHash ?? null,
    signedWithKey: Boolean(r.signedWithKey),
    // Only include K2 fields when present so pre-K2 receipts verify with byte-identical hashes.
    ...(r.actor !== undefined ? { actor: r.actor } : {}),
    ...(r.disengagementRef !== undefined ? { disengagementRef: r.disengagementRef } : {}),
  });
  if (hmacKey) {
    return createHmac('sha256', hmacKey).update(canonical).digest('hex');
  }
  return createHash('sha256').update(canonical).digest('hex');
}

export function readMatterProvenance(
  workspace: WorkspaceStore,
  matterId: string,
): { file: MatterProvenanceFile; version: string | null; parseError?: string } {
  const path = provenancePathForMatter(matterId);
  if (!workspace.exists(path)) {
    return { file: { version: 1, receipts: [] }, version: null };
  }
  try {
    const version = workspace.version(path);
    const raw = JSON.parse(workspace.readText(path)) as unknown;
    return { file: MatterProvenanceFile.parse(raw), version };
  } catch (err) {
    return {
      file: { version: 1, receipts: [] },
      version: null,
      parseError: `Malformed provenance log (${path}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Records a SHA-256 (or keyed HMAC-SHA-256) hash-chained Integrity Receipt for an
 * emitted legal work-product artifact inside `matters/<id>/provenance.json`.
 * Normalizes paths (L5), retains up to 2,000 receipts with pruning counter (M4),
 * and retries optimistic concurrency conflicts.
 */
export function recordProvenanceReceipt(
  workspace: WorkspaceStore,
  input: {
    matterId: string;
    artifactPath: string;
    artifactKind: z.infer<typeof ArtifactKind>;
    artifactBytes: Uint8Array;
    sourceInputs?: Array<{ path: string; bytes: Uint8Array }>;
    tool: string;
    providerId?: string;
    modelLocality?: 'local' | 'cloud';
    author?: string;
    actor?: ProvenanceActorRef;
    disengagementRef?: string;
    matterLocality?: z.infer<typeof MatterLocality>;
    gates?: ProvenanceGates;
    hmacKey?: string;
  },
): ProvenanceReceipt {
  const safeMatterId = assertSafeMatterId(input.matterId);
  const path = provenancePathForMatter(safeMatterId);
  // L5: Normalize artifactPath and sourceInput paths so `./` or Unicode forms always match cleanly
  const normalizedArtifact = workspace.resolveSafe(input.artifactPath).normalized;
  const normalizedSources = (input.sourceInputs ?? []).map(s => ({
    path: workspace.resolveSafe(s.path).normalized,
    sha256: sha256Hex(s.bytes),
  }));

  for (let attempt = 0; attempt < 8; attempt++) {
    const { file, version, parseError } = readMatterProvenance(workspace, safeMatterId);
    if (parseError) {
      throw new Error(`Refusing to overwrite corrupted provenance log: ${parseError}`);
    }
    const prevHash = file.receipts[0]?.receiptHash;
    const base: Omit<ProvenanceReceipt, 'receiptHash'> = {
      id: `rcpt-${randomUUID().slice(0, 10)}`,
      matterId: safeMatterId,
      createdAt: new Date().toISOString(),
      artifactPath: normalizedArtifact,
      artifactKind: input.artifactKind,
      artifactSha256: sha256Hex(input.artifactBytes),
      artifactBytes: input.artifactBytes.byteLength,
      sourceInputs: normalizedSources,
      tool: input.tool,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelLocality ? { modelLocality: input.modelLocality } : {}),
      ...(input.author ? { author: input.author } : {}),
      ...(input.actor ? { actor: ProvenanceActorRef.parse(input.actor) } : {}),
      ...(input.disengagementRef?.trim() ? { disengagementRef: input.disengagementRef.trim() } : {}),
      ...(input.matterLocality ? { matterLocality: input.matterLocality } : {}),
      ...(input.gates ? { gates: input.gates } : {}),
      ...(prevHash ? { prevReceiptHash: prevHash } : {}),
      ...(input.hmacKey ? { signedWithKey: true } : {}),
    };
    const receipt: ProvenanceReceipt = {
      ...base,
      receiptHash: computeReceiptDigest(base, input.hmacKey),
    };

    const combined = [receipt, ...file.receipts];
    const extraPruned = combined.length > MAX_RECEIPTS_PER_MATTER ? combined.length - MAX_RECEIPTS_PER_MATTER : 0;
    const nextReceipts = combined.slice(0, MAX_RECEIPTS_PER_MATTER);
    const nextPruned = (file.prunedCount ?? 0) + extraPruned;

    try {
      workspace.writeText(
        path,
        `${JSON.stringify({ version: 1, receipts: nextReceipts, ...(nextPruned > 0 ? { prunedCount: nextPruned } : {}) }, null, 2)}\n`,
        { expectedVersion: version },
      );
      return receipt;
    } catch (err) {
      if (err instanceof WorkspaceConflictError && attempt < 7) continue;
      throw err;
    }
  }
  throw new Error(`Failed to record provenance receipt for "${normalizedArtifact}" after concurrent write retries.`);
}

/**
 * Live-verifies every provenance receipt in a matter against:
 * 1. Canonical digest (SHA-256 or HMAC-SHA-256 when keyed) + hash chain continuity,
 * 2. Matter ownership check (catches receipts copied from another matter, L5),
 * 3. Current on-disk SHA-256 of the artifact file.
 */
export function verifyMatterProvenance(
  workspace: WorkspaceStore,
  matterId: string,
  filterArtifactPath?: string,
  opts?: { hmacKey?: string },
): { receipts: VerifiedProvenanceReceipt[]; prunedCount: number; parseError?: string } {
  const safeMatterId = assertSafeMatterId(matterId);
  const { file, parseError } = readMatterProvenance(workspace, safeMatterId);
  if (parseError) return { receipts: [], prunedCount: 0, parseError };

  const targetNorm = filterArtifactPath
    ? workspace.resolveSafe(filterArtifactPath).normalized.normalize('NFKC').toLowerCase()
    : null;
  const safeFoldedMatter = safeMatterId.normalize('NFKC').toLowerCase();
  const out: VerifiedProvenanceReceipt[] = [];

  for (let i = 0; i < file.receipts.length; i++) {
    const r = file.receipts[i]!;
    const recArtNorm = r.artifactPath.normalize('NFKC').toLowerCase();
    if (targetNorm && recArtNorm !== targetNorm) continue;

    const { receiptHash, ...rest } = r;
    const expectedDigest = computeReceiptDigest(rest, r.signedWithKey ? opts?.hmacKey : undefined);
    let receiptTampered = expectedDigest !== receiptHash;
    let tamperReason: string | undefined = receiptTampered ? 'Receipt digest mismatch.' : undefined;

    // L5: Flag receipts copied from another matter!
    if (r.matterId.normalize('NFKC').toLowerCase() !== safeFoldedMatter) {
      receiptTampered = true;
      tamperReason = `Receipt belongs to matter "${r.matterId}", not "${safeMatterId}".`;
    }

    // Check hash chain against immediate predecessor (receipts are stored newest-first)
    const olderNeighbor = file.receipts[i + 1];
    if (olderNeighbor && r.prevReceiptHash && r.prevReceiptHash !== olderNeighbor.receiptHash) {
      receiptTampered = true;
      tamperReason = 'Receipt hash chain continuity broken.';
    }

    let artifactIntegrity: VerifiedProvenanceReceipt['artifactIntegrity'] = 'missing';
    let currentSha256: string | undefined;
    try {
      const { normalized } = workspace.resolveSafe(r.artifactPath);
      const info = workspace.classifyPath(normalized);
      if (
        info.kind === 'matter' &&
        info.matterId?.normalize('NFKC').toLowerCase() === safeFoldedMatter &&
        workspace.exists(normalized)
      ) {
        currentSha256 = sha256Hex(workspace.readBytes(normalized));
        artifactIntegrity = currentSha256 === r.artifactSha256 ? 'verified' : 'modified_after_generation';
      }
    } catch {
      artifactIntegrity = 'missing';
    }

    out.push({
      receipt: r,
      artifactIntegrity,
      receiptTampered,
      ...(tamperReason ? { tamperReason } : {}),
      ...(currentSha256 ? { currentSha256 } : {}),
    });
  }
  return { receipts: out, prunedCount: file.prunedCount ?? 0 };
}
