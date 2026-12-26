import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ArtifactKind, MatterLocality } from '@counsel-os/contracts';
import { WorkspaceConflictError, type WorkspaceStore } from './workspace';

export const PROVENANCE_FILENAME = 'provenance.json';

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
  matterLocality: MatterLocality.optional(),
  gates: ProvenanceGates.optional(),
  receiptHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ProvenanceReceipt = z.infer<typeof ProvenanceReceipt>;

export const MatterProvenanceFile = z.object({
  version: z.literal(1).default(1),
  receipts: z.array(ProvenanceReceipt).default([]),
});
export type MatterProvenanceFile = z.infer<typeof MatterProvenanceFile>;

export interface VerifiedProvenanceReceipt {
  receipt: ProvenanceReceipt;
  artifactIntegrity: 'verified' | 'modified_after_generation' | 'missing';
  receiptTampered: boolean;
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

function computeReceiptDigest(r: Omit<ProvenanceReceipt, 'receiptHash'>): string {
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
  });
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
 * Records a verifiable SHA-256 Provenance Receipt for an emitted legal work-product
 * artifact (redline, clean execution copy, comparison, or Client Decision Brief PDF)
 * inside `matters/<id>/provenance.json`, using optimistic concurrency retries.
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
    matterLocality?: z.infer<typeof MatterLocality>;
    gates?: ProvenanceGates;
  },
): ProvenanceReceipt {
  const safeMatterId = assertSafeMatterId(input.matterId);
  const path = provenancePathForMatter(safeMatterId);
  const base: Omit<ProvenanceReceipt, 'receiptHash'> = {
    id: `rcpt-${randomUUID().slice(0, 10)}`,
    matterId: safeMatterId,
    createdAt: new Date().toISOString(),
    artifactPath: input.artifactPath,
    artifactKind: input.artifactKind,
    artifactSha256: sha256Hex(input.artifactBytes),
    artifactBytes: input.artifactBytes.byteLength,
    sourceInputs: (input.sourceInputs ?? []).map(s => ({
      path: s.path,
      sha256: sha256Hex(s.bytes),
    })),
    tool: input.tool,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.modelLocality ? { modelLocality: input.modelLocality } : {}),
    ...(input.author ? { author: input.author } : {}),
    ...(input.matterLocality ? { matterLocality: input.matterLocality } : {}),
    ...(input.gates ? { gates: input.gates } : {}),
  };
  const receipt: ProvenanceReceipt = {
    ...base,
    receiptHash: computeReceiptDigest(base),
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    const { file, version, parseError } = readMatterProvenance(workspace, safeMatterId);
    if (parseError) {
      throw new Error(`Refusing to overwrite corrupted provenance log: ${parseError}`);
    }
    const nextReceipts = [receipt, ...file.receipts].slice(0, 200);
    try {
      workspace.writeText(path, `${JSON.stringify({ version: 1, receipts: nextReceipts }, null, 2)}\n`, {
        expectedVersion: version,
      });
      return receipt;
    } catch (err) {
      if (err instanceof WorkspaceConflictError && attempt < 7) continue;
      throw err;
    }
  }
  return receipt;
}

/**
 * Live-verifies every provenance receipt in a matter against both its own canonical
 * SHA-256 receipt digest AND the current on-disk SHA-256 of the artifact file.
 */
export function verifyMatterProvenance(
  workspace: WorkspaceStore,
  matterId: string,
  filterArtifactPath?: string,
): { receipts: VerifiedProvenanceReceipt[]; parseError?: string } {
  const safeMatterId = assertSafeMatterId(matterId);
  const { file, parseError } = readMatterProvenance(workspace, safeMatterId);
  if (parseError) return { receipts: [], parseError };

  const targetNorm = filterArtifactPath ? workspace.resolveSafe(filterArtifactPath).normalized.toLowerCase() : null;
  const out: VerifiedProvenanceReceipt[] = [];

  for (const r of file.receipts) {
    if (targetNorm && r.artifactPath.toLowerCase() !== targetNorm) continue;
    const { receiptHash, ...rest } = r;
    const expectedDigest = computeReceiptDigest(rest);
    const receiptTampered = expectedDigest !== receiptHash;

    let artifactIntegrity: VerifiedProvenanceReceipt['artifactIntegrity'] = 'missing';
    let currentSha256: string | undefined;
    try {
      const { normalized } = workspace.resolveSafe(r.artifactPath);
      const info = workspace.classifyPath(normalized);
      if (
        info.kind === 'matter' &&
        info.matterId?.normalize('NFKC').toLowerCase() === safeMatterId.normalize('NFKC').toLowerCase() &&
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
      ...(currentSha256 ? { currentSha256 } : {}),
    });
  }
  return { receipts: out };
}
