import { createHash } from 'node:crypto';
import type { ApprovalRequest, VaultManifest } from '@counsel-os/contracts';
import {
  isTopLevelLedgerPath,
  ledgerPathForMatter,
  provenancePathForMatter,
  queryPortfolio,
  readMatterLedger,
  readMatterProvenance,
  sweepDocket,
  type ContractObligation,
  type DocketEntry,
  type DocketReport,
  type ExecutedContractRecord,
  type ProvenanceActorRef,
  type ProvenanceReceipt,
  type WorkspaceStore,
} from '@counsel-os/storage';
import {
  Act,
  Actor,
  Clock,
  computeFactSha256,
  Fact,
  Norm,
  Position,
  type ActPrecondition,
  type ClockConsequenceSeverity,
  type ClockStatus,
  type DisengagementCategory,
  type JudgmentOutcome,
  type PositionSeverity,
  type PositionStatus,
} from './primitives';

function shortHash(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
}

function slugifyId(raw: string, fallback = 'entity'): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || `${fallback}-${shortHash(raw)}`;
}

// ── Vault Actor Adapter ─────────────────────────────────────────────────────

/** Builds a provenance-ready `ProvenanceActorRef` from a VaultManifest's default actor or a Kernel Actor. */
export function actorRefFromVaultManifest(
  manifest: Pick<VaultManifest, 'id' | 'name' | 'kind' | 'principal' | 'defaultActor'>,
): ProvenanceActorRef {
  return {
    id: `actor:vault:${manifest.id}`,
    name: manifest.defaultActor?.name || manifest.principal || manifest.name,
    kind: manifest.defaultActor ? 'counsel' : manifest.kind === 'personal' ? 'person' : 'organization',
    ...(manifest.defaultActor?.capacity || manifest.defaultActor?.role
      ? { capacity: manifest.defaultActor.capacity ?? manifest.defaultActor.role }
      : {}),
    ...(manifest.defaultActor?.jurisdiction ? { jurisdiction: manifest.defaultActor.jurisdiction } : {}),
  };
}

// ── Ledger Adapter (`packages/storage/src/ledger.ts` -> Primitives) ─────────

export interface AdaptedContractPrimitives {
  actors: Actor[];
  facts: Fact[];
  norms: Norm[];
  positions: Position[];
  clocks: Clock[];
}

function mapObligationStatusToPosition(status: ContractObligation['status']): PositionStatus {
  if (status === 'completed') return 'satisfied';
  if (status === 'waived') return 'waived';
  return 'active';
}

function mapObligationCategoryToClockSeverity(category: ContractObligation['category']): ClockConsequenceSeverity {
  if (category === 'renewal') return 'auto_renew';
  if (category === 'notice') return 'forfeiture';
  if (category === 'payment' || category === 'compliance' || category === 'audit') return 'penalty';
  return 'advisory';
}

function mapObligationCategoryToPositionSeverity(category: ContractObligation['category']): PositionSeverity {
  if (category === 'renewal' || category === 'compliance') return 'high';
  if (category === 'payment' || category === 'notice' || category === 'audit') return 'medium';
  return 'low';
}

/**
 * Non-breaking read adapter: projects an `ExecutedContractRecord` from `obligations.json`
 * into universal `Actor`, `Fact`, `Norm`, `Position`, and `Clock` primitives.
 */
export function adaptExecutedContractToPrimitives(
  contract: ExecutedContractRecord,
  opts: { principalActorId?: string; principalName?: string } = {},
): AdaptedContractPrimitives {
  const principalActorId = opts.principalActorId ?? 'actor:principal';
  const principalName = opts.principalName ?? 'Vault Principal';
  const counterpartyActorId = `actor:counterparty:${slugifyId(contract.counterparty)}`;
  const ledgerPath = ledgerPathForMatter(contract.matterId);
  const ts = contract.updatedAt || contract.recordedAt;

  const principalActor = Actor.parse({
    id: principalActorId,
    name: principalName,
    kind: 'organization',
    capacity: 'Contracting Party',
    delegatedAuthority: [],
    conflictWalls: [],
    createdAt: contract.recordedAt,
    updatedAt: ts,
  });

  const counterpartyActor = Actor.parse({
    id: counterpartyActorId,
    name: contract.counterparty,
    kind: 'organization',
    capacity: 'Counterparty',
    delegatedAuthority: [],
    conflictWalls: [],
    createdAt: contract.recordedAt,
    updatedAt: ts,
  });

  const factSourceRef = {
    kind: contract.executedPath ? ('workspace_file' as const) : ('ledger' as const),
    uri: contract.executedPath ?? ledgerPath,
    label: `${contract.title} (${contract.documentType})`,
  };
  const factContent = `Executed ${contract.documentType} "${contract.title}" with ${contract.counterparty} (status: ${contract.status}).`;
  const factData: Record<string, unknown> = {
    contractId: contract.id,
    documentType: contract.documentType,
    status: contract.status,
    counterparty: contract.counterparty,
    ...(contract.effectiveDate ? { effectiveDate: contract.effectiveDate } : {}),
    ...(contract.expirationDate ? { expirationDate: contract.expirationDate } : {}),
    autoRenew: contract.autoRenew,
    ...(contract.liabilityCap ? { liabilityCap: contract.liabilityCap } : {}),
    ...(contract.governingLaw ? { governingLaw: contract.governingLaw } : {}),
    ...(contract.paymentTerms ? { paymentTerms: contract.paymentTerms } : {}),
  };
  const factId = `fact:ledger:${contract.matterId}:${contract.id}`;
  const contractFact = Fact.parse({
    id: factId,
    matterId: contract.matterId,
    content: factContent,
    data: factData,
    sourceRef: factSourceRef,
    sha256: computeFactSha256({ content: factContent, data: factData, sourceRef: factSourceRef }),
    epistemicStatus: 'verified_record',
    asOf: contract.effectiveDate ?? contract.recordedAt,
    privilegeTags: [],
    legalHold: false,
    createdAt: contract.recordedAt,
    updatedAt: ts,
  });

  const normId = `norm:contract:${contract.matterId}:${contract.id}`;
  const contractNorm = Norm.parse({
    id: normId,
    matterId: contract.matterId,
    title: contract.title,
    jurisdiction: contract.governingLaw?.trim() || 'unspecified',
    hierarchy: 'contract',
    citation: `${contract.title} (${contract.counterparty})`,
    ...(contract.indemnitySummary ? { summary: contract.indemnitySummary } : {}),
    ...(contract.effectiveDate ? { effectiveFrom: contract.effectiveDate } : {}),
    ...(contract.expirationDate ? { effectiveTo: contract.expirationDate } : {}),
    verificationStatus: contract.executedPath ? 'verified_cached' : 'unverified',
    sourceRef: factSourceRef,
    createdAt: contract.recordedAt,
    updatedAt: ts,
  });

  const positions: Position[] = [];
  const clocks: Clock[] = [];
  const coveredRenewalDates = new Set<string>();
  const coveredExpirationDates = new Set<string>();

  for (const ob of contract.obligations) {
    if (ob.dueDate && ob.category === 'renewal') coveredRenewalDates.add(ob.dueDate);
    if (ob.dueDate && contract.expirationDate && ob.dueDate === contract.expirationDate) {
      coveredExpirationDates.add(ob.dueDate);
    }

    const relation = ob.owner === 'counterparty' ? 'right' : 'obligation';
    const subjectActorId = principalActorId;
    const counterActorId = counterpartyActorId;
    positions.push(
      Position.parse({
        id: `pos:ledger:${contract.matterId}:${contract.id}:${ob.id}`,
        matterId: contract.matterId,
        relation,
        subjectActorId,
        counterActorId,
        summary: `${contract.title}: ${ob.description}${ob.clauseRef ? ` (${ob.clauseRef})` : ''}`,
        normIds: [normId],
        factIds: [factId],
        status: mapObligationStatusToPosition(ob.status),
        severity: mapObligationCategoryToPositionSeverity(ob.category),
        createdAt: contract.recordedAt,
        updatedAt: ts,
      }),
    );

    if (ob.dueDate) {
      clocks.push(
        Clock.parse({
          id: `clk:ledger:${contract.matterId}:${contract.id}:${ob.id}`,
          matterId: contract.matterId,
          triggerEvent: `${contract.title}: ${ob.description}`,
          governingNormId: normId,
          jurisdiction: contract.governingLaw?.trim() || 'general',
          computedDeadline: ob.dueDate,
          consequenceSeverity: mapObligationCategoryToClockSeverity(ob.category),
          status: ob.status === 'completed' ? 'satisfied' : ob.status === 'waived' ? 'waived' : 'open',
          description: ob.clauseRef ? `Clause ${ob.clauseRef} (${ob.recurring})` : ob.recurring,
          sourceRef: { kind: 'ledger', uri: ledgerPath, label: contract.counterparty },
          createdAt: contract.recordedAt,
          updatedAt: ts,
        }),
      );
    }
  }

  if (contract.status === 'active') {
    if (
      contract.autoRenew &&
      contract.renewalNoticeDeadline &&
      !coveredRenewalDates.has(contract.renewalNoticeDeadline)
    ) {
      clocks.push(
        Clock.parse({
          id: `clk:ledger:${contract.matterId}:${contract.id}:renewal-notice`,
          matterId: contract.matterId,
          triggerEvent: `${contract.title}: Auto-renewal opt-out notice deadline`,
          governingNormId: normId,
          jurisdiction: contract.governingLaw?.trim() || 'general',
          computedDeadline: contract.renewalNoticeDeadline,
          consequenceSeverity: 'auto_renew',
          status: 'open',
          description: `${contract.renewalNoticeDays ?? 'notice'} days prior to expiration`,
          sourceRef: { kind: 'ledger', uri: ledgerPath, label: contract.counterparty },
          createdAt: contract.recordedAt,
          updatedAt: ts,
        }),
      );
    }
    if (contract.expirationDate && !coveredExpirationDates.has(contract.expirationDate)) {
      clocks.push(
        Clock.parse({
          id: `clk:ledger:${contract.matterId}:${contract.id}:expiration`,
          matterId: contract.matterId,
          triggerEvent: `${contract.title}: Agreement expiration date`,
          governingNormId: normId,
          jurisdiction: contract.governingLaw?.trim() || 'general',
          computedDeadline: contract.expirationDate,
          consequenceSeverity: contract.autoRenew ? 'auto_renew' : 'advisory',
          status: 'open',
          sourceRef: { kind: 'ledger', uri: ledgerPath, label: contract.counterparty },
          createdAt: contract.recordedAt,
          updatedAt: ts,
        }),
      );
    }
  }

  return {
    actors: [principalActor, counterpartyActor],
    facts: [contractFact],
    norms: [contractNorm],
    positions,
    clocks,
  };
}

export function adaptMatterLedgerToPrimitives(
  workspace: WorkspaceStore,
  matterId: string,
  opts: { principalActorId?: string; principalName?: string } = {},
): AdaptedContractPrimitives & { parseError?: string } {
  const { ledger, parseError } = readMatterLedger(workspace, matterId);
  const actorsMap = new Map<string, Actor>();
  const facts: Fact[] = [];
  const norms: Norm[] = [];
  const positions: Position[] = [];
  const clocks: Clock[] = [];

  for (const contract of ledger.contracts) {
    const adapted = adaptExecutedContractToPrimitives({ ...contract, matterId }, opts);
    for (const a of adapted.actors) actorsMap.set(a.id, a);
    facts.push(...adapted.facts);
    norms.push(...adapted.norms);
    positions.push(...adapted.positions);
    clocks.push(...adapted.clocks);
  }

  return {
    actors: [...actorsMap.values()],
    facts,
    norms,
    positions,
    clocks,
    ...(parseError ? { parseError } : {}),
  };
}

export function adaptPortfolioLedgerToPrimitives(
  workspace: WorkspaceStore,
  opts: {
    excludeMatterIds?: ReadonlySet<string>;
    principalActorId?: string;
    principalName?: string;
  } = {},
): AdaptedContractPrimitives & { excludedMattersCount: number; malformedLedgers: Array<{ matterId: string; path: string; error: string }> } {
  const portfolio = queryPortfolio(workspace, { excludeMatterIds: opts.excludeMatterIds });
  const actorsMap = new Map<string, Actor>();
  const facts: Fact[] = [];
  const norms: Norm[] = [];
  const positions: Position[] = [];
  const clocks: Clock[] = [];

  for (const contract of portfolio.contracts) {
    const adapted = adaptExecutedContractToPrimitives(contract, opts);
    for (const a of adapted.actors) actorsMap.set(a.id, a);
    facts.push(...adapted.facts);
    norms.push(...adapted.norms);
    positions.push(...adapted.positions);
    clocks.push(...adapted.clocks);
  }

  return {
    actors: [...actorsMap.values()],
    facts,
    norms,
    positions,
    clocks,
    excludedMattersCount: portfolio.excludedMattersCount,
    malformedLedgers: portfolio.malformedLedgers,
  };
}

// ── Docket Adapter (`packages/storage/src/docket.ts` -> Clock Primitives) ───

function mapDocketTypeToSeverity(type: string): ClockConsequenceSeverity {
  const norm = type.trim().toLowerCase();
  if (/(statute|limitation|filing|court|appeal|jurisdictional|fatal)/.test(norm)) return 'fatal';
  if (/(renewal|auto[_-]?renew|expiration|expiry)/.test(norm)) return 'auto_renew';
  if (/(notice|option|exercise|forfeiture|waiver)/.test(norm)) return 'forfeiture';
  if (/(payment|tax|compliance|regulatory|audit|penalty)/.test(norm)) return 'penalty';
  return 'advisory';
}

function mapDocketStatusToClockStatus(status: DocketEntry['status']): ClockStatus {
  if (status === 'overdue') return 'overdue';
  if (status === 'due_soon') return 'due_soon';
  return 'open';
}

/** Projects a single non-malformed `DocketEntry` into a universal `Clock` primitive. */
export function adaptDocketEntryToClock(entry: DocketEntry, nowIsoStr = new Date().toISOString()): Clock | null {
  if (entry.status === 'malformed' || !entry.date) return null;
  const matterId =
    entry.matterId && !/[/\\\0]/.test(entry.matterId) && entry.matterId !== '.' && entry.matterId !== '..'
      ? entry.matterId
      : undefined;
  const sourceKind = isTopLevelLedgerPath(entry.matterPath) ? ('ledger' as const) : ('docket' as const);
  const id = `clk:docket:${shortHash(`${entry.matterPath}|${entry.date}|${entry.type}|${entry.action}`)}`;
  return Clock.parse({
    id,
    ...(matterId ? { matterId } : {}),
    triggerEvent: entry.action,
    jurisdiction: 'general',
    computedDeadline: entry.date,
    consequenceSeverity: mapDocketTypeToSeverity(entry.type),
    status: mapDocketStatusToClockStatus(entry.status),
    ...(entry.source ? { description: `Source: ${entry.source} (${entry.type})` } : { description: `Type: ${entry.type}` }),
    sourceRef: {
      kind: sourceKind,
      uri: entry.matterPath,
      ...(entry.source ? { label: entry.source } : {}),
    },
    createdAt: nowIsoStr,
    updatedAt: nowIsoStr,
  });
}

export function adaptDocketReportToClocks(report: DocketReport): {
  clocks: Clock[];
  malformedCount: number;
} {
  const ts = `${report.asOf}T00:00:00.000Z`;
  const clocks: Clock[] = [];
  for (const group of [report.overdue, report.dueSoon, report.upcoming]) {
    for (const entry of group) {
      const clock = adaptDocketEntryToClock(entry, ts);
      if (clock) clocks.push(clock);
    }
  }
  return { clocks, malformedCount: report.malformed.length };
}

export function sweepDocketAsClocks(
  workspace: WorkspaceStore,
  opts: { asOf?: Date; asOfDate?: string; windowDays?: number; excludeMatterIds?: ReadonlySet<string> } = {},
): { report: DocketReport; clocks: Clock[]; malformedCount: number } {
  const report = sweepDocket(workspace, opts);
  const { clocks, malformedCount } = adaptDocketReportToClocks(report);
  return { report, clocks, malformedCount };
}

// ── Provenance Adapter (`packages/storage/src/provenance.ts` -> Act) ────────

/** Projects a `ProvenanceReceipt` into a universal `Act` primitive, preserving actor + disengagementRef. */
export function adaptProvenanceReceiptToAct(receipt: ProvenanceReceipt): Act {
  const preconditions: ActPrecondition[] = [];
  if (receipt.gates) {
    if (receipt.gates.openBrackets !== undefined) {
      preconditions.push({
        id: 'gate:open_brackets',
        description: `Zero open brackets (found ${receipt.gates.openBrackets})`,
        satisfied: receipt.gates.openBrackets === 0,
        verifiedBy: 'brackets_scanner',
      });
    }
    if (receipt.gates.qaErrors !== undefined) {
      preconditions.push({
        id: 'gate:qa_errors',
        description: `Zero document QA errors (found ${receipt.gates.qaErrors})`,
        satisfied: receipt.gates.qaErrors === 0,
        verifiedBy: 'docx_qa_checker',
      });
    }
    if (receipt.gates.cleanCommentsStripped !== undefined) {
      preconditions.push({
        id: 'gate:clean_comments_stripped',
        description: 'Clean execution copy has zero comments',
        satisfied: receipt.gates.cleanCommentsStripped,
        verifiedBy: 'execution_package_builder',
      });
    }
    if (receipt.gates.readyToSign !== undefined) {
      preconditions.push({
        id: 'gate:ready_to_sign',
        description: 'Execution package ready to sign',
        satisfied: receipt.gates.readyToSign,
        verifiedBy: 'execution_package_builder',
      });
    }
  }

  const executedByActorId =
    receipt.actor?.id ??
    (receipt.author?.trim() ? `actor:author:${slugifyId(receipt.author)}` : undefined);

  return Act.parse({
    id: `act:prov:${receipt.id}`,
    matterId: receipt.matterId,
    kind: receipt.tool,
    title: `${receipt.artifactKind} (${receipt.artifactPath.split('/').pop() ?? receipt.artifactPath})`,
    preconditions,
    artifactPaths: [receipt.artifactPath],
    receiptHash: receipt.receiptHash,
    status: 'executed',
    ...(executedByActorId ? { executedByActorId } : {}),
    ...(receipt.disengagementRef ? { disengagementRef: receipt.disengagementRef } : {}),
    executedAt: receipt.createdAt,
    createdAt: receipt.createdAt,
    updatedAt: receipt.createdAt,
  });
}

export function adaptMatterProvenanceToActs(
  workspace: WorkspaceStore,
  matterId: string,
): { acts: Act[]; provenancePath: string; parseError?: string } {
  const provenancePath = provenancePathForMatter(matterId);
  const { file, parseError } = readMatterProvenance(workspace, matterId);
  if (parseError) return { acts: [], provenancePath, parseError };
  return {
    acts: file.receipts.map(adaptProvenanceReceiptToAct),
    provenancePath,
  };
}

// ── Approval / Review Slip -> Disengagement Mapping Helper ──────────────────

export function classifyApprovalTaskClass(approval: Pick<ApprovalRequest, 'kind' | 'rationale' | 'targetPath'>): string {
  const rationale = approval.rationale.toLowerCase();
  if (approval.kind === 'practice_update' || approval.kind === 'counterparty_update') {
    if (rationale.includes('word edit') || rationale.includes('redline')) return 'review_slip.redline';
    if (rationale.includes('playbook') || rationale.includes('extract')) return 'review_slip.playbook';
    return 'review_slip';
  }
  if (approval.kind === 'tool_call') {
    if (rationale.includes('redline') || rationale.includes('docx')) return 'redline_approval';
    return 'tool_approval';
  }
  return 'batch_approval';
}

export function inferApprovalOutcome(opts: {
  decision: 'approve' | 'reject';
  proposedContent?: string;
  editedContent?: string;
}): { outcome: JudgmentOutcome; defaultCategory?: DisengagementCategory; defaultDiffSummary?: string } {
  if (opts.decision === 'reject') {
    return {
      outcome: 'rejected',
      defaultCategory: 'commercial_posture',
      defaultDiffSummary: 'Proposal rejected at human approval gate.',
    };
  }
  if (
    opts.editedContent !== undefined &&
    opts.proposedContent !== undefined &&
    opts.editedContent !== opts.proposedContent
  ) {
    const deltaChars = opts.editedContent.length - opts.proposedContent.length;
    const sign = deltaChars >= 0 ? '+' : '';
    return {
      outcome: 'edited',
      defaultCategory: 'drafting_style',
      defaultDiffSummary: `Proposal edited before approval (${sign}${deltaChars} chars).`,
    };
  }
  return { outcome: 'accepted_as_is' };
}
