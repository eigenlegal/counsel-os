import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { z } from 'zod';
import { localIsoDate } from './docket';
import { WorkspaceConflictError, type WorkspaceStore } from './workspace';

export const LEDGER_FILENAME = 'obligations.json';
const TOP_LEVEL_LEDGER_RE = /^matters\/[^/]+\/obligations\.json$/;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseIsoDateToDay(raw: string): number | null {
  if (!isValidIsoDate(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function subtractDaysFromIsoDate(isoDate: string, days: number): string | undefined {
  const day = parseIsoDateToDay(isoDate);
  if (day === null || !Number.isFinite(days) || days < 0) return undefined;
  const dt = new Date((day - Math.floor(days)) * 86_400_000);
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Advances a `YYYY-MM-DD` date by 1 month, 3 months, or 1 year, clamping end-of-month
 * cleanly (e.g. Jan 31 + 1 month -> Feb 28/29; Feb 29 + 1 year -> Feb 28) (H3).
 */
export function advanceIsoDateByRecurrence(
  isoDate: string,
  recurring: 'one_time' | 'monthly' | 'quarterly' | 'annually',
): string | undefined {
  if (recurring === 'one_time' || !isValidIsoDate(isoDate)) return undefined;
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const addMonths = recurring === 'monthly' ? 1 : recurring === 'quarterly' ? 3 : 12;
  const totalMonths = y * 12 + (m - 1) + addMonths;
  const nextY = Math.floor(totalMonths / 12);
  const nextM = (totalMonths % 12) + 1;
  const daysInNextMonth = new Date(Date.UTC(nextY, nextM, 0)).getUTCDate();
  const nextD = Math.min(d, daysInNextMonth);
  return `${String(nextY).padStart(4, '0')}-${String(nextM).padStart(2, '0')}-${String(nextD).padStart(2, '0')}`;
}

export const ObligationCategory = z.enum([
  'renewal',
  'payment',
  'notice',
  'compliance',
  'deliverable',
  'audit',
  'other',
]);
export type ObligationCategory = z.infer<typeof ObligationCategory>;

export const ObligationStatus = z.enum(['open', 'completed', 'waived']);
export type ObligationStatus = z.infer<typeof ObligationStatus>;

export const ObligationOwner = z.enum(['us', 'counterparty', 'mutual']);
export type ObligationOwner = z.infer<typeof ObligationOwner>;

export const ContractStatus = z.enum(['active', 'renewed', 'terminated', 'expired']);
export type ContractStatus = z.infer<typeof ContractStatus>;

export const ContractDocumentType = z.enum([
  'MSA',
  'NDA',
  'SOW',
  'DPA',
  'Order Form',
  'Lease',
  'Employment',
  'Other',
]);
export type ContractDocumentType = z.infer<typeof ContractDocumentType>;

export const ContractObligation = z.object({
  id: z.string().min(1),
  description: z.string().min(1).max(600),
  dueDate: z.string().optional(),
  recurring: z.enum(['one_time', 'monthly', 'quarterly', 'annually']).default('one_time'),
  owner: ObligationOwner.default('mutual'),
  category: ObligationCategory.default('other'),
  status: ObligationStatus.default('open'),
  clauseRef: z.string().max(120).optional(),
  lastCompletedAt: z.string().optional(),
  completedCount: z.number().int().nonnegative().optional(),
});
export type ContractObligation = z.infer<typeof ContractObligation>;

export const ExecutedContractRecord = z.object({
  id: z.string().min(1),
  matterId: z.string().min(1),
  title: z.string().min(1).max(200),
  counterparty: z.string().min(1).max(200),
  documentType: ContractDocumentType.default('Other'),
  status: ContractStatus.default('active'),
  executedPath: z.string().max(400).optional(),
  effectiveDate: z.string().optional(),
  expirationDate: z.string().optional(),
  autoRenew: z.boolean().default(false),
  renewalNoticeDays: z.number().int().min(0).max(730).optional(),
  renewalNoticeDeadline: z.string().optional(),
  liabilityCap: z.string().max(400).optional(),
  governingLaw: z.string().max(160).optional(),
  indemnitySummary: z.string().max(500).optional(),
  paymentTerms: z.string().max(300).optional(),
  specialCommitments: z.array(z.string().max(300)).max(30).default([]),
  obligations: z.array(ContractObligation).max(100).default([]),
  recordedAt: z.string(),
  updatedAt: z.string(),
});
export type ExecutedContractRecord = z.infer<typeof ExecutedContractRecord>;

export const MatterLedgerFile = z.object({
  version: z.literal(1).default(1),
  contracts: z.array(ExecutedContractRecord).default([]),
});
export type MatterLedgerFile = z.infer<typeof MatterLedgerFile>;

export interface RecordExecutedContractInput {
  id?: string;
  title: string;
  counterparty: string;
  documentType?: ContractDocumentType;
  status?: ContractStatus;
  executedPath?: string;
  effectiveDate?: string;
  expirationDate?: string;
  autoRenew?: boolean;
  renewalNoticeDays?: number;
  renewalNoticeDeadline?: string;
  liabilityCap?: string;
  governingLaw?: string;
  indemnitySummary?: string;
  paymentTerms?: string;
  specialCommitments?: string[];
  obligations?: Array<{
    id?: string;
    description: string;
    dueDate?: string;
    recurring?: 'one_time' | 'monthly' | 'quarterly' | 'annually';
    owner?: ObligationOwner;
    category?: ObligationCategory;
    status?: ObligationStatus;
    clauseRef?: string;
  }>;
}

function assertSafeMatterId(matterId: string): string {
  const trimmed = matterId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
    throw new Error(`Invalid matter ID for ledger: "${matterId}"`);
  }
  return trimmed;
}

export function isTopLevelLedgerPath(relPath: string): boolean {
  return TOP_LEVEL_LEDGER_RE.test(relPath);
}

export function ledgerPathForMatter(matterId: string): string {
  return `matters/${assertSafeMatterId(matterId)}/${LEDGER_FILENAME}`;
}

function validateOptionalDate(label: string, val?: string): string | undefined {
  if (!val || !val.trim()) return undefined;
  const trimmed = val.trim();
  if (!isValidIsoDate(trimmed)) {
    throw new Error(`Invalid ${label} "${trimmed}". Expected YYYY-MM-DD.`);
  }
  return trimmed;
}

/** Reads a ledger directly from its exact workspace path (preserves non-folded/Unicode folder names, M7). */
export function readLedgerAtPath(
  workspace: WorkspaceStore,
  relPath: string,
): { ledger: MatterLedgerFile; version: string | null; parseError?: string } {
  if (!workspace.exists(relPath)) {
    return { ledger: { version: 1, contracts: [] }, version: null };
  }
  try {
    const version = workspace.version(relPath);
    const raw = JSON.parse(workspace.readText(relPath)) as unknown;
    const parsed = MatterLedgerFile.parse(raw);
    return { ledger: parsed, version };
  } catch (err) {
    return {
      ledger: { version: 1, contracts: [] },
      version: null,
      parseError: `Malformed ledger (${relPath}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function readMatterLedger(
  workspace: WorkspaceStore,
  matterId: string,
): { ledger: MatterLedgerFile; version: string | null; parseError?: string } {
  return readLedgerAtPath(workspace, ledgerPathForMatter(matterId));
}

function mutateLedgerWithRetry<T>(
  workspace: WorkspaceStore,
  path: string,
  mutator: (ledger: MatterLedgerFile) => { nextLedger: MatterLedgerFile; result: T },
): T {
  const MAX_RETRIES = 8;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const { ledger, version, parseError } = readLedgerAtPath(workspace, path);
    if (parseError) {
      throw new Error(`Refusing to overwrite corrupted ledger: ${parseError}`);
    }
    const { nextLedger, result } = mutator(ledger);
    try {
      workspace.writeText(path, `${JSON.stringify(nextLedger, null, 2)}\n`, { expectedVersion: version });
      return result;
    } catch (err) {
      if (err instanceof WorkspaceConflictError && attempt < MAX_RETRIES - 1) {
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Failed to update ledger "${path}" after ${MAX_RETRIES} concurrent write retries.`);
}

export function recordExecutedContract(
  workspace: WorkspaceStore,
  matterId: string,
  input: RecordExecutedContractInput,
): { record: ExecutedContractRecord; path: string; warnings: string[]; updatedExisting: boolean } {
  const safeMatterId = assertSafeMatterId(matterId);
  const path = ledgerPathForMatter(safeMatterId);

  let verifiedExecutedPath: string | undefined;
  if (input.executedPath && input.executedPath.trim()) {
    const { abs, normalized } = workspace.resolveSafe(input.executedPath.trim());
    const info = workspace.classifyPath(normalized);
    if (
      info.kind !== 'matter' ||
      !info.matterId ||
      info.matterId.normalize('NFKC').toLowerCase() !== safeMatterId.normalize('NFKC').toLowerCase()
    ) {
      throw new Error(`Executed document "${input.executedPath}" must belong to matter "${safeMatterId}".`);
    }
    if (!workspace.exists(normalized)) {
      throw new Error(`Executed document does not exist: "${normalized}".`);
    }
    // L2: Reject directories!
    let isRegularFile = false;
    try {
      isRegularFile = statSync(abs).isFile();
    } catch {
      isRegularFile = false;
    }
    if (!isRegularFile) {
      throw new Error(`Executed document "${normalized}" is a directory, not a file.`);
    }
    verifiedExecutedPath = normalized;
  }

  const inputEffectiveDate = validateOptionalDate('effectiveDate', input.effectiveDate);
  const inputExpirationDate = validateOptionalDate('expirationDate', input.expirationDate);
  const inputRenewalDeadline = validateOptionalDate('renewalNoticeDeadline', input.renewalNoticeDeadline);

  // M8: Reject duplicate obligation IDs upfront
  if (input.obligations) {
    const seenObIds = new Set<string>();
    for (const ob of input.obligations) {
      const id = ob.id?.trim();
      if (id) {
        if (seenObIds.has(id)) {
          throw new Error(`Duplicate obligation ID "${id}" in contract "${input.title}".`);
        }
        seenObIds.add(id);
      }
    }
  }

  return mutateLedgerWithRetry(workspace, path, existingLedger => {
    // H2: Match existing contract by explicit id, OR by executedPath, OR by normalized (title, counterparty)
    const normTitle = input.title.trim().toLowerCase();
    const normCp = input.counterparty.trim().toLowerCase();
    const prev =
      (input.id?.trim() ? existingLedger.contracts.find(c => c.id === input.id!.trim()) : undefined) ??
      (verifiedExecutedPath ? existingLedger.contracts.find(c => c.executedPath === verifiedExecutedPath) : undefined) ??
      existingLedger.contracts.find(
        c => c.title.trim().toLowerCase() === normTitle && c.counterparty.trim().toLowerCase() === normCp,
      );

    const effectiveDate = inputEffectiveDate ?? prev?.effectiveDate;
    const expirationDate = inputExpirationDate ?? prev?.expirationDate;
    // M9: Validate date ordering
    if (effectiveDate && expirationDate) {
      const effDay = parseIsoDateToDay(effectiveDate)!;
      const expDay = parseIsoDateToDay(expirationDate)!;
      if (expDay < effDay) {
        throw new Error(
          `expirationDate (${expirationDate}) cannot be earlier than effectiveDate (${effectiveDate}).`,
        );
      }
    }

    const autoRenew = input.autoRenew !== undefined ? Boolean(input.autoRenew) : (prev?.autoRenew ?? false);
    const renewalNoticeDays =
      typeof input.renewalNoticeDays === 'number' && Number.isFinite(input.renewalNoticeDays)
        ? Math.max(0, Math.min(730, Math.round(input.renewalNoticeDays)))
        : prev?.renewalNoticeDays;

    const computedRenewalDeadline =
      inputRenewalDeadline ??
      (autoRenew && expirationDate && renewalNoticeDays !== undefined
        ? subtractDaysFromIsoDate(expirationDate, renewalNoticeDays)
        : prev?.renewalNoticeDeadline);

    const warnings: string[] = [];
    if (autoRenew && !computedRenewalDeadline && !expirationDate) {
      warnings.push(
        'autoRenew is enabled without an expirationDate or renewalNoticeDeadline; no renewal docket alert can be scheduled until a date is added.',
      );
    }

    // H2: Preserve existing obligations & their statuses when caller omits `obligations`, or merge statuses by ID
    let mergedObligations: ContractObligation[];
    if (input.obligations === undefined) {
      mergedObligations = prev?.obligations ?? [];
    } else {
      const prevById = new Map((prev?.obligations ?? []).map(o => [o.id, o]));
      mergedObligations = input.obligations.map(ob => {
        const id = ob.id?.trim() || `ob-${randomUUID().slice(0, 8)}`;
        const existingOb = prevById.get(id);
        return {
          id,
          description: ob.description.trim(),
          ...(ob.dueDate !== undefined
            ? { dueDate: validateOptionalDate('obligation dueDate', ob.dueDate) }
            : existingOb?.dueDate
              ? { dueDate: existingOb.dueDate }
              : {}),
          recurring: ob.recurring ?? existingOb?.recurring ?? 'one_time',
          owner: ob.owner ?? existingOb?.owner ?? 'mutual',
          category: ob.category ?? existingOb?.category ?? 'other',
          status: ob.status ?? existingOb?.status ?? 'open',
          ...(ob.clauseRef?.trim()
            ? { clauseRef: ob.clauseRef.trim() }
            : existingOb?.clauseRef
              ? { clauseRef: existingOb.clauseRef }
              : {}),
          ...(existingOb?.lastCompletedAt ? { lastCompletedAt: existingOb.lastCompletedAt } : {}),
          ...(existingOb?.completedCount !== undefined ? { completedCount: existingOb.completedCount } : {}),
        };
      });
    }

    const now = new Date().toISOString();
    const targetId = prev?.id ?? (input.id?.trim() || `ctr-${randomUUID().slice(0, 8)}`);

    const record: ExecutedContractRecord = ExecutedContractRecord.parse({
      id: targetId,
      matterId: safeMatterId,
      title: input.title.trim(),
      counterparty: input.counterparty.trim(),
      documentType: input.documentType ?? prev?.documentType ?? 'Other',
      status: input.status ?? prev?.status ?? 'active',
      ...(verifiedExecutedPath ?? prev?.executedPath ? { executedPath: verifiedExecutedPath ?? prev?.executedPath } : {}),
      ...(effectiveDate ? { effectiveDate } : {}),
      ...(expirationDate ? { expirationDate } : {}),
      autoRenew,
      ...(renewalNoticeDays !== undefined ? { renewalNoticeDays } : {}),
      ...(computedRenewalDeadline ? { renewalNoticeDeadline: computedRenewalDeadline } : {}),
      ...(input.liabilityCap?.trim() ?? prev?.liabilityCap
        ? { liabilityCap: (input.liabilityCap?.trim() || prev?.liabilityCap)! }
        : {}),
      ...(input.governingLaw?.trim() ?? prev?.governingLaw
        ? { governingLaw: (input.governingLaw?.trim() || prev?.governingLaw)! }
        : {}),
      ...(input.indemnitySummary?.trim() ?? prev?.indemnitySummary
        ? { indemnitySummary: (input.indemnitySummary?.trim() || prev?.indemnitySummary)! }
        : {}),
      ...(input.paymentTerms?.trim() ?? prev?.paymentTerms
        ? { paymentTerms: (input.paymentTerms?.trim() || prev?.paymentTerms)! }
        : {}),
      specialCommitments:
        input.specialCommitments !== undefined
          ? input.specialCommitments.map(s => s.trim()).filter(Boolean)
          : (prev?.specialCommitments ?? []),
      obligations: mergedObligations,
      recordedAt: prev?.recordedAt ?? now,
      updatedAt: now,
    });

    const nextContracts = existingLedger.contracts.filter(c => c.id !== record.id);
    nextContracts.push(record);
    return {
      nextLedger: { version: 1, contracts: nextContracts },
      result: { record, path, warnings, updatedExisting: Boolean(prev) },
    };
  });
}

export function updateObligationStatus(
  workspace: WorkspaceStore,
  matterId: string,
  contractId: string,
  obligationId: string,
  status: ObligationStatus,
): { contract: ExecutedContractRecord; rolledForwardTo?: string } {
  const safeMatterId = assertSafeMatterId(matterId);
  const path = ledgerPathForMatter(safeMatterId);

  return mutateLedgerWithRetry(workspace, path, ledger => {
    const contract = ledger.contracts.find(c => c.id === contractId);
    if (!contract) throw new Error(`Contract "${contractId}" not found in matter "${safeMatterId}".`);

    const ob = contract.obligations.find(o => o.id === obligationId);
    if (!ob) throw new Error(`Obligation "${obligationId}" not found in contract "${contractId}".`);

    const now = new Date().toISOString();
    let rolledForwardTo: string | undefined;

    // H3: Completing a recurring obligation advances its dueDate to the next occurrence instead of ending it forever!
    if (status === 'completed' && ob.recurring !== 'one_time' && ob.dueDate) {
      const nextDue = advanceIsoDateByRecurrence(ob.dueDate, ob.recurring);
      if (nextDue) {
        ob.dueDate = nextDue;
        ob.status = 'open';
        ob.lastCompletedAt = now;
        ob.completedCount = (ob.completedCount ?? 0) + 1;
        rolledForwardTo = nextDue;
      } else {
        ob.status = status;
        ob.lastCompletedAt = now;
      }
    } else {
      ob.status = status;
      if (status === 'completed') {
        ob.lastCompletedAt = now;
        ob.completedCount = (ob.completedCount ?? 0) + 1;
      }
    }
    contract.updatedAt = now;
    return {
      nextLedger: ledger,
      result: { contract, ...(rolledForwardTo ? { rolledForwardTo } : {}) },
    };
  });
}

export function updateContractStatus(
  workspace: WorkspaceStore,
  matterId: string,
  contractId: string,
  status: ContractStatus,
): ExecutedContractRecord {
  const safeMatterId = assertSafeMatterId(matterId);
  const path = ledgerPathForMatter(safeMatterId);

  return mutateLedgerWithRetry(workspace, path, ledger => {
    const contract = ledger.contracts.find(c => c.id === contractId);
    if (!contract) throw new Error(`Contract "${contractId}" not found in matter "${safeMatterId}".`);
    contract.status = status;
    contract.updatedAt = new Date().toISOString();
    return { nextLedger: ledger, result: contract };
  });
}

export interface PortfolioQueryOptions {
  excludeMatterIds?: ReadonlySet<string>;
  counterparty?: string;
  documentType?: ContractDocumentType;
  autoRenew?: boolean;
  governingLaw?: string;
  keyword?: string;
  obligationStatus?: ObligationStatus;
  dueWithinDays?: number;
  asOfDate?: string;
}

export interface PortfolioObligationMatch {
  matterId: string;
  contractId: string;
  contractTitle: string;
  counterparty: string;
  obligation: ContractObligation;
  daysUntil?: number;
}

export interface PortfolioQueryResult {
  contracts: ExecutedContractRecord[];
  matchingObligations: PortfolioObligationMatch[];
  totalPermittedContracts: number;
  excludedMattersCount: number;
  malformedLedgers: Array<{ matterId: string; path: string; error: string }>;
}

/**
 * Queries executed contracts and ongoing obligations across all PERMITTED matters.
 * Strictly enforces `excludeMatterIds` (NFKC case-folded) BEFORE reading any ledger file
 * so `local_only` / `enterprise_only` deals never leak into cloud model context.
 */
export function queryPortfolio(
  workspace: WorkspaceStore,
  opts: PortfolioQueryOptions = {},
): PortfolioQueryResult {
  const asOf = opts.asOfDate ?? localIsoDate(new Date());
  const todayDay = parseIsoDateToDay(asOf);
  if (todayDay === null) throw new Error(`Invalid asOfDate: ${asOf}`);

  const excludedSet = new Set<string>();
  for (const id of opts.excludeMatterIds ?? []) {
    excludedSet.add(id.normalize('NFKC').toLowerCase());
  }

  const excludedSeen = new Set<string>();
  const allPermittedContracts: ExecutedContractRecord[] = [];
  const malformedLedgers: Array<{ matterId: string; path: string; error: string }> = [];

  for (const file of workspace.walkFiles('matters')) {
    // M6: Only accept top-level `matters/<id>/obligations.json` (never nested backups!)
    if (!isTopLevelLedgerPath(file.path)) continue;
    const rawMatterId = file.path.split('/')[1]!;
    const folded = rawMatterId.normalize('NFKC').toLowerCase();
    if (excludedSet.has(folded)) {
      excludedSeen.add(folded);
      continue;
    }

    // M7: Read directly from `file.path` so Unicode / case-sensitive matter folders are never lost!
    const { ledger, parseError } = readLedgerAtPath(workspace, file.path);
    if (parseError) {
      malformedLedgers.push({ matterId: rawMatterId, path: file.path, error: parseError });
      continue;
    }
    for (const c of ledger.contracts) {
      allPermittedContracts.push({ ...c, matterId: rawMatterId });
    }
  }

  const cpFilter = opts.counterparty?.trim().toLowerCase();
  const lawFilter = opts.governingLaw?.trim().toLowerCase();
  const kwFilter = opts.keyword?.trim().toLowerCase();

  let matchedContracts = allPermittedContracts.filter(c => {
    if (cpFilter && !c.counterparty.toLowerCase().includes(cpFilter)) return false;
    if (opts.documentType && c.documentType !== opts.documentType) return false;
    if (typeof opts.autoRenew === 'boolean' && c.autoRenew !== opts.autoRenew) return false;
    if (lawFilter && !(c.governingLaw ?? '').toLowerCase().includes(lawFilter)) return false;
    if (kwFilter) {
      const haystack = [
        c.title,
        c.counterparty,
        c.documentType,
        c.liabilityCap ?? '',
        c.governingLaw ?? '',
        c.indemnitySummary ?? '',
        c.paymentTerms ?? '',
        ...c.specialCommitments,
        ...c.obligations.map(o => `${o.description} ${o.clauseRef ?? ''}`),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(kwFilter)) return false;
    }
    return true;
  });

  // M4: When querying `dueWithinDays`, default to open obligations, include active renewal/expiration dates,
  // and filter matchedContracts to only contracts with matching items!
  const effectiveObStatus: ObligationStatus | undefined =
    opts.obligationStatus ?? (typeof opts.dueWithinDays === 'number' ? 'open' : undefined);

  const matchingObligations: PortfolioObligationMatch[] = [];
  const contractsWithMatchingObs = new Set<string>();

  for (const c of matchedContracts) {
    const coveredRenewalDates = new Set<string>();
    const coveredExpDates = new Set<string>();

    for (const ob of c.obligations) {
      if (ob.dueDate && ob.category === 'renewal') coveredRenewalDates.add(ob.dueDate);
      if (ob.dueDate && c.expirationDate && ob.dueDate === c.expirationDate) coveredExpDates.add(ob.dueDate);
      if (effectiveObStatus && ob.status !== effectiveObStatus) continue;
      let daysUntil: number | undefined;
      if (ob.dueDate) {
        const d = parseIsoDateToDay(ob.dueDate);
        if (d !== null) daysUntil = d - todayDay;
      }
      if (typeof opts.dueWithinDays === 'number') {
        if (daysUntil === undefined || daysUntil > opts.dueWithinDays) continue;
      }
      contractsWithMatchingObs.add(`${c.matterId}::${c.id}`);
      matchingObligations.push({
        matterId: c.matterId,
        contractId: c.id,
        contractTitle: c.title,
        counterparty: c.counterparty,
        obligation: ob,
        ...(daysUntil !== undefined ? { daysUntil } : {}),
      });
    }

    // M4: Include active contract renewal notice & expiration dates when querying open/due items
    if (c.status === 'active' && (!effectiveObStatus || effectiveObStatus === 'open')) {
      if (c.autoRenew && c.renewalNoticeDeadline && !coveredRenewalDates.has(c.renewalNoticeDeadline)) {
        const d = parseIsoDateToDay(c.renewalNoticeDeadline);
        if (d !== null) {
          const daysUntil = d - todayDay;
          if (typeof opts.dueWithinDays !== 'number' || daysUntil <= opts.dueWithinDays) {
            contractsWithMatchingObs.add(`${c.matterId}::${c.id}`);
            matchingObligations.push({
              matterId: c.matterId,
              contractId: c.id,
              contractTitle: c.title,
              counterparty: c.counterparty,
              obligation: {
                id: `${c.id}-renewal-notice`,
                description: `Auto-renewal opt-out notice deadline (${c.renewalNoticeDays ?? 'notice'} days prior)`,
                dueDate: c.renewalNoticeDeadline,
                recurring: 'one_time',
                owner: 'us',
                category: 'renewal',
                status: 'open',
              },
              daysUntil,
            });
          }
        }
      }
      if (c.expirationDate && !coveredExpDates.has(c.expirationDate)) {
        const d = parseIsoDateToDay(c.expirationDate);
        if (d !== null) {
          const daysUntil = d - todayDay;
          if (typeof opts.dueWithinDays !== 'number' || daysUntil <= opts.dueWithinDays) {
            contractsWithMatchingObs.add(`${c.matterId}::${c.id}`);
            matchingObligations.push({
              matterId: c.matterId,
              contractId: c.id,
              contractTitle: c.title,
              counterparty: c.counterparty,
              obligation: {
                id: `${c.id}-expiration`,
                description: `Agreement expiration date${c.autoRenew ? ' (auto-renews)' : ''}`,
                dueDate: c.expirationDate,
                recurring: 'one_time',
                owner: 'mutual',
                category: 'renewal',
                status: 'open',
              },
              daysUntil,
            });
          }
        }
      }
    }
  }

  if (typeof opts.dueWithinDays === 'number') {
    matchedContracts = matchedContracts.filter(c => contractsWithMatchingObs.has(`${c.matterId}::${c.id}`));
  }

  matchingObligations.sort((a, b) => (a.daysUntil ?? 99_999) - (b.daysUntil ?? 99_999));

  return {
    contracts: matchedContracts,
    matchingObligations,
    totalPermittedContracts: allPermittedContracts.length,
    excludedMattersCount: excludedSeen.size,
    malformedLedgers,
  };
}
