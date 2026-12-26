import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localIsoDate } from './docket';
import type { WorkspaceStore } from './workspace';

export const LEDGER_FILENAME = 'obligations.json';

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
});
export type ContractObligation = z.infer<typeof ContractObligation>;

export const ExecutedContractRecord = z.object({
  id: z.string().min(1),
  matterId: z.string().min(1),
  title: z.string().min(1).max(200),
  counterparty: z.string().min(1).max(200),
  documentType: ContractDocumentType.default('Other'),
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

export function readMatterLedger(
  workspace: WorkspaceStore,
  matterId: string,
): { ledger: MatterLedgerFile; parseError?: string } {
  const path = ledgerPathForMatter(matterId);
  if (!workspace.exists(path)) {
    return { ledger: { version: 1, contracts: [] } };
  }
  try {
    const raw = JSON.parse(workspace.readText(path)) as unknown;
    const parsed = MatterLedgerFile.parse(raw);
    return { ledger: parsed };
  } catch (err) {
    return {
      ledger: { version: 1, contracts: [] },
      parseError: `Malformed ledger (${path}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function recordExecutedContract(
  workspace: WorkspaceStore,
  matterId: string,
  input: RecordExecutedContractInput,
): { record: ExecutedContractRecord; path: string } {
  const safeMatterId = assertSafeMatterId(matterId);
  const path = ledgerPathForMatter(safeMatterId);

  let verifiedExecutedPath: string | undefined;
  if (input.executedPath && input.executedPath.trim()) {
    const { normalized } = workspace.resolveSafe(input.executedPath.trim());
    const info = workspace.classifyPath(normalized);
    if (info.kind !== 'matter' || !info.matterId || info.matterId.normalize('NFKC').toLowerCase() !== safeMatterId.normalize('NFKC').toLowerCase()) {
      throw new Error(
        `Executed document "${input.executedPath}" must belong to matter "${safeMatterId}".`,
      );
    }
    if (!workspace.exists(normalized)) {
      throw new Error(`Executed document does not exist: "${normalized}".`);
    }
    verifiedExecutedPath = normalized;
  }

  const effectiveDate = validateOptionalDate('effectiveDate', input.effectiveDate);
  const expirationDate = validateOptionalDate('expirationDate', input.expirationDate);
  const explicitRenewalDeadline = validateOptionalDate('renewalNoticeDeadline', input.renewalNoticeDeadline);
  const autoRenew = Boolean(input.autoRenew);
  const renewalNoticeDays =
    typeof input.renewalNoticeDays === 'number' && Number.isFinite(input.renewalNoticeDays)
      ? Math.max(0, Math.min(730, Math.round(input.renewalNoticeDays)))
      : undefined;
  const computedRenewalDeadline =
    explicitRenewalDeadline ??
    (autoRenew && expirationDate && renewalNoticeDays !== undefined
      ? subtractDaysFromIsoDate(expirationDate, renewalNoticeDays)
      : undefined);

  const normalizedObligations: ContractObligation[] = (input.obligations ?? []).map(ob => ({
    id: ob.id?.trim() || `ob-${randomUUID().slice(0, 8)}`,
    description: ob.description.trim(),
    ...(ob.dueDate ? { dueDate: validateOptionalDate('obligation dueDate', ob.dueDate) } : {}),
    recurring: ob.recurring ?? 'one_time',
    owner: ob.owner ?? 'mutual',
    category: ob.category ?? 'other',
    status: ob.status ?? 'open',
    ...(ob.clauseRef?.trim() ? { clauseRef: ob.clauseRef.trim() } : {}),
  }));

  const existingRead = readMatterLedger(workspace, safeMatterId);
  if (existingRead.parseError) {
    throw new Error(`Refusing to overwrite corrupted ledger: ${existingRead.parseError}`);
  }

  const now = new Date().toISOString();
  const targetId = input.id?.trim() || `ctr-${randomUUID().slice(0, 8)}`;
  const prev = existingRead.ledger.contracts.find(c => c.id === targetId);

  const record: ExecutedContractRecord = ExecutedContractRecord.parse({
    id: targetId,
    matterId: safeMatterId,
    title: input.title.trim(),
    counterparty: input.counterparty.trim(),
    documentType: input.documentType ?? 'Other',
    ...(verifiedExecutedPath ? { executedPath: verifiedExecutedPath } : {}),
    ...(effectiveDate ? { effectiveDate } : {}),
    ...(expirationDate ? { expirationDate } : {}),
    autoRenew,
    ...(renewalNoticeDays !== undefined ? { renewalNoticeDays } : {}),
    ...(computedRenewalDeadline ? { renewalNoticeDeadline: computedRenewalDeadline } : {}),
    ...(input.liabilityCap?.trim() ? { liabilityCap: input.liabilityCap.trim() } : {}),
    ...(input.governingLaw?.trim() ? { governingLaw: input.governingLaw.trim() } : {}),
    ...(input.indemnitySummary?.trim() ? { indemnitySummary: input.indemnitySummary.trim() } : {}),
    ...(input.paymentTerms?.trim() ? { paymentTerms: input.paymentTerms.trim() } : {}),
    specialCommitments: (input.specialCommitments ?? []).map(s => s.trim()).filter(Boolean),
    obligations: normalizedObligations,
    recordedAt: prev?.recordedAt ?? now,
    updatedAt: now,
  });

  const nextContracts = existingRead.ledger.contracts.filter(c => c.id !== record.id);
  nextContracts.push(record);
  const nextLedger: MatterLedgerFile = { version: 1, contracts: nextContracts };
  workspace.writeText(path, `${JSON.stringify(nextLedger, null, 2)}\n`);
  return { record, path };
}

export function updateObligationStatus(
  workspace: WorkspaceStore,
  matterId: string,
  contractId: string,
  obligationId: string,
  status: ObligationStatus,
): ExecutedContractRecord {
  const safeMatterId = assertSafeMatterId(matterId);
  const path = ledgerPathForMatter(safeMatterId);
  const { ledger, parseError } = readMatterLedger(workspace, safeMatterId);
  if (parseError) throw new Error(parseError);

  const contract = ledger.contracts.find(c => c.id === contractId);
  if (!contract) throw new Error(`Contract "${contractId}" not found in matter "${safeMatterId}".`);

  const ob = contract.obligations.find(o => o.id === obligationId);
  if (!ob) throw new Error(`Obligation "${obligationId}" not found in contract "${contractId}".`);

  ob.status = status;
  contract.updatedAt = new Date().toISOString();
  workspace.writeText(path, `${JSON.stringify(ledger, null, 2)}\n`);
  return contract;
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
    if (!file.path.endsWith(`/${LEDGER_FILENAME}`)) continue;
    const info = workspace.classifyPath(file.path);
    if (info.kind !== 'matter' || !info.matterId) continue;
    const folded = info.matterId.normalize('NFKC').toLowerCase();
    if (excludedSet.has(folded)) {
      excludedSeen.add(folded);
      continue;
    }

    const { ledger, parseError } = readMatterLedger(workspace, info.matterId);
    if (parseError) {
      malformedLedgers.push({ matterId: info.matterId, path: file.path, error: parseError });
      continue;
    }
    for (const c of ledger.contracts) {
      // Normalize matterId to canonical on-disk matter folder ID so callers cannot spoof it in JSON
      allPermittedContracts.push({ ...c, matterId: info.matterId });
    }
  }

  const cpFilter = opts.counterparty?.trim().toLowerCase();
  const lawFilter = opts.governingLaw?.trim().toLowerCase();
  const kwFilter = opts.keyword?.trim().toLowerCase();

  const matchedContracts = allPermittedContracts.filter(c => {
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

  const matchingObligations: PortfolioObligationMatch[] = [];
  for (const c of matchedContracts) {
    for (const ob of c.obligations) {
      if (opts.obligationStatus && ob.status !== opts.obligationStatus) continue;
      let daysUntil: number | undefined;
      if (ob.dueDate) {
        const d = parseIsoDateToDay(ob.dueDate);
        if (d !== null) daysUntil = d - todayDay;
      }
      if (typeof opts.dueWithinDays === 'number') {
        if (daysUntil === undefined || daysUntil > opts.dueWithinDays) continue;
      }
      matchingObligations.push({
        matterId: c.matterId,
        contractId: c.id,
        contractTitle: c.title,
        counterparty: c.counterparty,
        obligation: ob,
        ...(daysUntil !== undefined ? { daysUntil } : {}),
      });
    }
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
