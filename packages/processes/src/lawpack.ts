import { z } from 'zod';
import { ArtifactKind, MatterLocality, VaultKind } from '@counsel-os/contracts';
import type { ProviderDriver } from '@counsel-os/providers';
import type { WorkspaceStore } from '@counsel-os/storage';
import {
  ClockConsequenceSeverity,
  KernelEntityId,
  NormHierarchy,
  PositionRelation,
  PositionSeverity,
  type ActPrecondition,
  type Actor,
  type Clock,
  type Fact,
  type MatterKernelPolicy,
  type Norm,
  type UpsertClockInput,
  type UpsertFactInput,
  type UpsertNormInput,
} from '@counsel-os/kernel';
import { ConnectorManifest, type PartnerNormQuery } from './partner-connector';
import type { SemanticExtractor } from './semantic-extractor';

export const LawPackId = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'lawpack id must be alphanumeric with dots, dashes, or underscores');
export type LawPackId = z.infer<typeof LawPackId>;

export const ProcessId = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'process id must be alphanumeric with dots, dashes, or underscores');
export type ProcessId = z.infer<typeof ProcessId>;

export const LawPackNormSourceManifest = z.object({
  id: KernelEntityId,
  name: z.string().trim().min(1).max(160),
  jurisdiction: z.string().trim().min(1).max(120),
  hierarchy: NormHierarchy,
  connectorId: z.string().trim().min(1).max(80).optional(),
  connectorManifest: ConnectorManifest.optional(),
  queryTemplate: z
    .object({
      query: z.string().trim().min(1).max(500),
      jurisdiction: z.string().trim().max(120).optional(),
      citations: z.array(z.string().trim().min(1).max(300)).max(64).optional(),
      limit: z.number().int().positive().max(100).optional(),
    })
    .optional(),
});
export type LawPackNormSourceManifest = z.infer<typeof LawPackNormSourceManifest>;

export interface LawPackNormSource extends LawPackNormSourceManifest {
  /** Deterministic bundled norms (work fully offline and on `local_only` matters). */
  staticNorms?: ReadonlyArray<Omit<UpsertNormInput, 'matterId'>>;
  /** Optional dynamic query builder for a PartnerConnectorPlugin. */
  buildQuery?: (ctx: {
    matterId: string;
    facts: readonly Fact[];
    matterPolicy: MatterKernelPolicy;
    inputs?: Record<string, unknown>;
  }) => PartnerNormQuery | null;
}

export const LawPackClockRuleManifest = z.object({
  id: KernelEntityId,
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).optional(),
  triggerEvent: z.string().trim().min(1).max(300),
  offsetDays: z.number().int().min(-3650).max(3650),
  jurisdiction: z.string().trim().min(1).max(120).default('general'),
  consequenceSeverity: ClockConsequenceSeverity,
  governingNormId: KernelEntityId.optional(),
});
export type LawPackClockRuleManifest = z.infer<typeof LawPackClockRuleManifest>;

export interface ClockRuleContext {
  matterId: string;
  facts: readonly Fact[];
  norms: readonly Norm[];
  matterPolicy: MatterKernelPolicy;
  now: Date;
}

export interface LawPackClockRule extends LawPackClockRuleManifest {
  evaluate: (ctx: ClockRuleContext) => UpsertClockInput[];
}

export const VerifierStatus = z.enum(['pass', 'fail', 'warn', 'not_applicable']);
export type VerifierStatus = z.infer<typeof VerifierStatus>;

export const DeterministicVerifierManifest = z.object({
  id: KernelEntityId,
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600),
  severity: PositionSeverity,
  blocking: z.boolean().default(true),
  positionRelation: PositionRelation.default('exposure'),
  remediationGeneratorIds: z.array(KernelEntityId).max(16).default([]),
});
export type DeterministicVerifierManifest = z.infer<typeof DeterministicVerifierManifest>;

export interface VerifierContext {
  runId: string;
  matterId: string;
  actor: Actor;
  matterPolicy: MatterKernelPolicy;
  effectiveLocality?: MatterLocality;
  facts: readonly Fact[];
  norms: readonly Norm[];
  clocks: readonly Clock[];
  workspace: WorkspaceStore;
  semanticExtractor?: SemanticExtractor;
  inputs?: Record<string, unknown>;
  now: Date;
}

export const VerifierCheckOutputSchema = z
  .object({
    passed: z.boolean(),
    status: VerifierStatus,
    severity: PositionSeverity.optional(),
    title: z.string().trim().min(1).max(240),
    summary: z.string().trim().min(1).max(2000),
    factIds: z.array(KernelEntityId),
    normIds: z.array(KernelEntityId),
    clockIds: z.array(KernelEntityId).optional(),
    positionRelation: PositionRelation.optional(),
    evidence: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    v => !(v.status === 'pass' && !v.passed),
    'Verifier output contradiction: status "pass" requires passed=true.',
  )
  .refine(
    v => !(v.status === 'fail' && v.passed),
    'Verifier output contradiction: status "fail" requires passed=false.',
  );

export interface VerifierCheckOutput {
  passed: boolean;
  status: VerifierStatus;
  severity?: PositionSeverity;
  title: string;
  summary: string;
  factIds: string[];
  normIds: string[];
  clockIds?: string[];
  positionRelation?: PositionRelation;
  evidence?: Record<string, unknown>;
}

export interface DeterministicVerifier extends DeterministicVerifierManifest {
  /**
   * Returns the grounded semantic data that this verifier reads. The runner collects every
   * verbatim citation in it, verifies each quote again, and links the quotes to the finding.
   */
  citedEvidence?: (facts: readonly Fact[]) => unknown;
  run: (ctx: VerifierContext) => Promise<VerifierCheckOutput> | VerifierCheckOutput;
}

export const ArtifactGeneratorManifest = z.object({
  id: KernelEntityId,
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).optional(),
  artifactKind: ArtifactKind,
  actKind: z.string().trim().min(1).max(120),
});
export type ArtifactGeneratorManifest = z.infer<typeof ArtifactGeneratorManifest>;

export interface ArtifactGeneratorContext {
  runId: string;
  processId: string;
  lawPackId: string;
  matterId: string;
  actor: Actor;
  matterPolicy: MatterKernelPolicy;
  facts: readonly Fact[];
  norms: readonly Norm[];
  clocks: readonly Clock[];
  verifierResults: ReadonlyArray<{
    verifier: DeterministicVerifierManifest;
    output: VerifierCheckOutput;
  }>;
  workspace: WorkspaceStore;
  provider?: ProviderDriver;
  semanticExtractor?: SemanticExtractor;
  inputs?: Record<string, unknown>;
  now: Date;
}

export interface GeneratedRemediationArtifact {
  /** Filename or relative path under `matters/<matterId>/processes/<runId>/remediations/`. */
  fileName: string;
  artifactKind: ArtifactKind;
  title: string;
  summary: string;
  content: string | Uint8Array;
  findingVerifierIds: string[];
  /**
   * Clocks whose deadlines are in `content`. The gate refuses the draft when one of them changes.
   * When this is absent, the runner assumes all Clocks of the run.
   */
  clockIds?: string[];
  preconditions?: ActPrecondition[];
}

export interface ArtifactGenerator extends ArtifactGeneratorManifest {
  /** Return `null` when no remediation artifact is needed for the current verifier results. */
  generate: (
    ctx: ArtifactGeneratorContext,
  ) => Promise<GeneratedRemediationArtifact | null> | GeneratedRemediationArtifact | null;
}

export const ProcessExecutionPolicy = z.object({
  /** Minimum vault autonomy ceiling required to auto-execute without an L2 actor gate. */
  minimumAutonomyForAutoExecute: z.literal('L3').default('L3'),
  /** When false, this process always pauses at the L2 Safety Driver gate even in L3 vaults (e.g. prose-based audits). */
  allowAutoExecute: z.boolean().default(true),
  /** When true, every applicable verifier must pass (`status === 'pass' && passed === true`) before L3 auto-execution; warnings and failures pause at the L2 gate. */
  requireAllVerifiersPassForAutoExecute: z.boolean().default(true),
  /** When true, any failed or warned critical/high finding forces an L2 actor gate even in an L3 vault. */
  requireNoCriticalOrHighFindingsForAutoExecute: z.boolean().default(true),
});
export type ProcessExecutionPolicy = z.infer<typeof ProcessExecutionPolicy>;

export const ProcessDefinitionManifest = z.object({
  id: ProcessId,
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000),
  taskClass: z.string().trim().min(1).max(120),
  supportedVaultKinds: z.array(VaultKind).min(1).default(['company', 'client', 'personal']),
  normSourceIds: z.array(KernelEntityId).max(64).default([]),
  clockRuleIds: z.array(KernelEntityId).max(64).default([]),
  verifierIds: z.array(KernelEntityId).max(64).default([]),
  artifactGeneratorIds: z.array(KernelEntityId).max(64).default([]),
  policy: ProcessExecutionPolicy.default({
    minimumAutonomyForAutoExecute: 'L3',
    allowAutoExecute: true,
    requireAllVerifiersPassForAutoExecute: true,
    requireNoCriticalOrHighFindingsForAutoExecute: true,
  }),
});
export type ProcessDefinitionManifest = z.infer<typeof ProcessDefinitionManifest>;

export interface IngestFactsContext {
  runId: string;
  matterId: string;
  workspace: WorkspaceStore;
  matterPolicy: MatterKernelPolicy;
  effectiveLocality?: MatterLocality;
  existingFacts: readonly Fact[];
  /** Freshly discovered & sanitized workspace document facts for this run. */
  discoveredFacts?: readonly UpsertFactInput[];
  semanticExtractor?: SemanticExtractor;
  inputs?: Record<string, unknown>;
  now: Date;
}

export type ProcessExecutionPolicyInput = Omit<ProcessExecutionPolicy, 'allowAutoExecute'> & {
  allowAutoExecute?: boolean;
};

export interface ProcessDefinition extends Omit<ProcessDefinitionManifest, 'supportedVaultKinds' | 'policy'> {
  supportedVaultKinds?: VaultKind[];
  policy: ProcessExecutionPolicyInput;
  /** Optional LawPack-specific fact ingestion hook (runs alongside built-in workspace fact discovery). */
  ingestFacts?: (ctx: IngestFactsContext) => Promise<UpsertFactInput[]> | UpsertFactInput[];
}

export const LawPackManifest = z.object({
  id: LawPackId,
  version: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).optional(),
  domain: z.string().trim().min(1).max(120),
  normSources: z.array(LawPackNormSourceManifest).default([]),
  clockRules: z.array(LawPackClockRuleManifest).default([]),
  deterministicVerifiers: z.array(DeterministicVerifierManifest).default([]),
  artifactGenerators: z.array(ArtifactGeneratorManifest).default([]),
  processes: z.array(ProcessDefinitionManifest).min(1),
});
export type LawPackManifest = z.infer<typeof LawPackManifest>;

/**
 * Full declarative LawPack contract combining validated metadata with deterministic
 * runtime evaluators (normSources, clockRules, deterministicVerifiers, artifactGenerators, processes).
 */
export interface LawPack {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly description?: string;
  readonly domain: string;
  readonly normSources: readonly LawPackNormSource[];
  readonly clockRules: readonly LawPackClockRule[];
  readonly deterministicVerifiers: readonly DeterministicVerifier[];
  readonly artifactGenerators: readonly ArtifactGenerator[];
  readonly processes: readonly ProcessDefinition[];
}

export interface RegisteredProcessSummary {
  processId: string;
  name: string;
  description: string;
  taskClass: string;
  supportedVaultKinds: VaultKind[];
  lawPackId: string;
  lawPackVersion: string;
  domain: string;
  normSourceCount: number;
  clockRuleCount: number;
  verifierCount: number;
  artifactGeneratorCount: number;
  policy: ProcessExecutionPolicy;
}

/** Validates a LawPack's declarative schema and internal referential integrity. */
export function validateLawPack(pack: LawPack): LawPackManifest {
  const manifest = LawPackManifest.parse({
    id: pack.id,
    version: pack.version,
    name: pack.name,
    description: pack.description,
    domain: pack.domain,
    normSources: pack.normSources.map(s => ({
      id: s.id,
      name: s.name,
      jurisdiction: s.jurisdiction,
      hierarchy: s.hierarchy,
      connectorId: s.connectorId,
      connectorManifest: s.connectorManifest,
      queryTemplate: s.queryTemplate,
    })),
    clockRules: pack.clockRules.map(c => ({
      id: c.id,
      name: c.name,
      description: c.description,
      triggerEvent: c.triggerEvent,
      offsetDays: c.offsetDays,
      jurisdiction: c.jurisdiction,
      consequenceSeverity: c.consequenceSeverity,
      governingNormId: c.governingNormId,
    })),
    deterministicVerifiers: pack.deterministicVerifiers.map(v => ({
      id: v.id,
      name: v.name,
      description: v.description,
      severity: v.severity,
      blocking: v.blocking,
      positionRelation: v.positionRelation,
      remediationGeneratorIds: v.remediationGeneratorIds,
    })),
    artifactGenerators: pack.artifactGenerators.map(g => ({
      id: g.id,
      name: g.name,
      description: g.description,
      artifactKind: g.artifactKind,
      actKind: g.actKind,
    })),
    processes: pack.processes.map(p => ({
      id: p.id,
      name: p.name,
      description: p.description,
      taskClass: p.taskClass,
      supportedVaultKinds: p.supportedVaultKinds ?? ['company', 'client', 'personal'],
      normSourceIds: p.normSourceIds,
      clockRuleIds: p.clockRuleIds,
      verifierIds: p.verifierIds,
      artifactGeneratorIds: p.artifactGeneratorIds,
      policy: p.policy,
    })),
  });

  const normSourceIds = new Set(manifest.normSources.map(s => s.id));
  const clockRuleIds = new Set(manifest.clockRules.map(c => c.id));
  const verifierIds = new Set(manifest.deterministicVerifiers.map(v => v.id));
  const generatorIds = new Set(manifest.artifactGenerators.map(g => g.id));

  for (const v of manifest.deterministicVerifiers) {
    for (const genId of v.remediationGeneratorIds) {
      if (!generatorIds.has(genId)) {
        throw new Error(
          `LawPack "${manifest.id}": verifier "${v.id}" references unknown artifactGenerator "${genId}".`,
        );
      }
    }
  }

  const seenProcessIds = new Set<string>();
  for (const proc of manifest.processes) {
    if (seenProcessIds.has(proc.id)) {
      throw new Error(`LawPack "${manifest.id}": duplicate process id "${proc.id}".`);
    }
    seenProcessIds.add(proc.id);
    for (const id of proc.normSourceIds) {
      if (!normSourceIds.has(id)) {
        throw new Error(`LawPack "${manifest.id}": process "${proc.id}" references unknown normSource "${id}".`);
      }
    }
    for (const id of proc.clockRuleIds) {
      if (!clockRuleIds.has(id)) {
        throw new Error(`LawPack "${manifest.id}": process "${proc.id}" references unknown clockRule "${id}".`);
      }
    }
    for (const id of proc.verifierIds) {
      if (!verifierIds.has(id)) {
        throw new Error(`LawPack "${manifest.id}": process "${proc.id}" references unknown verifier "${id}".`);
      }
    }
    for (const id of proc.artifactGeneratorIds) {
      if (!generatorIds.has(id)) {
        throw new Error(`LawPack "${manifest.id}": process "${proc.id}" references unknown artifactGenerator "${id}".`);
      }
    }
  }

  return manifest;
}

export class LawPackRegistry {
  private readonly packs = new Map<string, { pack: LawPack; manifest: LawPackManifest }>();
  private readonly processes = new Map<string, { pack: LawPack; process: ProcessDefinition }>();

  register(pack: LawPack): LawPackManifest {
    const manifest = validateLawPack(pack);
    for (const proc of pack.processes) {
      const existing = this.processes.get(proc.id);
      if (existing && existing.pack.id !== pack.id) {
        throw new Error(
          `Process id "${proc.id}" is already registered by LawPack "${existing.pack.id}".`,
        );
      }
    }
    // Remove previous process mappings if re-registering the same pack id
    const prev = this.packs.get(pack.id);
    if (prev) {
      for (const proc of prev.pack.processes) {
        this.processes.delete(proc.id);
      }
    }
    this.packs.set(pack.id, { pack, manifest });
    for (const proc of pack.processes) {
      this.processes.set(proc.id, { pack, process: proc });
    }
    return manifest;
  }

  getLawPack(id: string): LawPack | null {
    return this.packs.get(id)?.pack ?? null;
  }

  listLawPacks(): LawPackManifest[] {
    return [...this.packs.values()]
      .map(entry => entry.manifest)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  getProcess(processId: string): { pack: LawPack; process: ProcessDefinition } | null {
    return this.processes.get(processId) ?? null;
  }

  listProcesses(): RegisteredProcessSummary[] {
    return [...this.processes.values()]
      .map(({ pack, process }) => ({
        processId: process.id,
        name: process.name,
        description: process.description,
        taskClass: process.taskClass,
        supportedVaultKinds: [...(process.supportedVaultKinds ?? ['company', 'client', 'personal'])],
        lawPackId: pack.id,
        lawPackVersion: pack.version,
        domain: pack.domain,
        normSourceCount: process.normSourceIds.length,
        clockRuleCount: process.clockRuleIds.length,
        verifierCount: process.verifierIds.length,
        artifactGeneratorCount: process.artifactGeneratorIds.length,
        policy: ProcessExecutionPolicy.parse(process.policy),
      }))
      .sort((a, b) => a.processId.localeCompare(b.processId));
  }
}
