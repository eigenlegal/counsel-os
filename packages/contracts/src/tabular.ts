import { z } from 'zod';
import { MatterLocality } from './policy';

/** Safe single-segment identifier for a tabular review table or column. */
export const TabularId = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    v => !/[/\\\0]/.test(v) && v !== '.' && v !== '..' && !/\.\./.test(v),
    'identifier must not contain path separators or traversal sequences',
  );
export type TabularId = z.infer<typeof TabularId>;

export const TabularColumnFormat = z.enum([
  'short_text',
  'yes_no',
  'date',
  'currency',
  'list',
]);
export type TabularColumnFormat = z.infer<typeof TabularColumnFormat>;

export const TabularColumn = z.object({
  id: TabularId,
  label: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(1200),
  outputFormat: TabularColumnFormat.default('short_text'),
  presetKey: z.string().trim().max(80).optional(),
});
export type TabularColumn = z.infer<typeof TabularColumn>;

export const TabularCitationMatchMode = z.enum(['exact', 'normalized_whitespace']);
export type TabularCitationMatchMode = z.infer<typeof TabularCitationMatchMode>;

export const TabularCitation = z.object({
  quote: z.string().trim().min(1).max(2000),
  location: z.string().trim().max(240).optional(),
  matched: z.boolean().default(false),
  matchMode: TabularCitationMatchMode.optional(),
  charOffset: z.number().int().nonnegative().optional(),
  page: z.number().int().positive().optional(),
  paragraph: z.number().int().positive().optional(),
  reason: z.string().max(400).optional(),
});
export type TabularCitation = z.infer<typeof TabularCitation>;

/**
 * Deterministic Kernel verification status for a single extracted cell.
 * - `green`: Model returned an answer AND deterministic Kernel verification confirmed
 *   verbatim token-bounded quote grounding in the extracted document text.
 * - `needs_review`: Answer returned without verified verbatim grounding, partial/ambiguous
 *   coverage, or unverifiable quote(s).
 * - `not_found`: Clause / fact is absent from the document (honest coverage — never `green`).
 * - `error`: Extraction failed, timed out, cancelled, or blocked by privacy policy.
 * - `pending` / `running`: Lifecycle states prior to completion.
 */
export const TabularCellVerificationStatus = z.enum([
  'pending',
  'running',
  'green',
  'needs_review',
  'not_found',
  'error',
]);
export type TabularCellVerificationStatus = z.infer<typeof TabularCellVerificationStatus>;

/** Lawyer L2 sign-off state for a cell or row. */
export const TabularReviewStatus = z.enum(['unreviewed', 'reviewed', 'flagged']);
export type TabularReviewStatus = z.infer<typeof TabularReviewStatus>;

export const TabularCellConfidence = z.enum(['high', 'medium', 'low']);
export type TabularCellConfidence = z.infer<typeof TabularCellConfidence>;

export const TabularCellGrounding = z.object({
  checkedCount: z.number().int().nonnegative(),
  groundedCount: z.number().int().nonnegative(),
  ungroundedCount: z.number().int().nonnegative(),
  reason: z.string().max(600).optional(),
});
export type TabularCellGrounding = z.infer<typeof TabularCellGrounding>;

export const TabularPriorReview = z.object({
  reviewStatus: z.enum(['reviewed', 'flagged']),
  reviewNote: z.string().max(1000).optional(),
  reviewedAt: z.string().optional(),
  reviewedBy: z.string().max(200).optional(),
  judgmentId: z.string().max(160).optional(),
  previousValue: z.string().max(4000).nullable().optional(),
  invalidatedAt: z.string(),
  reason: z.string().max(400),
});
export type TabularPriorReview = z.infer<typeof TabularPriorReview>;

/** Maximum characters allowed per row extraction note in persisted tabular review tables. */
export const MAX_TABULAR_EXTRACTION_NOTE_CHARS = 600;

export const TabularCell = z.object({
  columnId: TabularId,
  value: z.string().max(4000).nullable().default(null),
  verificationStatus: TabularCellVerificationStatus.default('pending'),
  /**
   * Preserves the cell's pre-run verification status on disk while `verificationStatus === 'running'`
   * so crash recovery can accurately reconcile prior lawyer sign-offs and restore state on cancel.
   */
  preRunVerificationStatus: TabularCellVerificationStatus.optional(),
  /** SHA-256 digest of the source document version from which this cell was extracted. */
  docSha256: z.string().max(64).optional(),
  confidence: TabularCellConfidence.nullable().default(null),
  citations: z.array(TabularCitation).max(12).default([]),
  grounding: TabularCellGrounding.optional(),
  reviewStatus: TabularReviewStatus.default('unreviewed'),
  reviewNote: z.string().max(1000).optional(),
  reviewedAt: z.string().optional(),
  reviewedBy: z.string().max(200).optional(),
  judgmentId: z.string().max(160).optional(),
  priorReview: TabularPriorReview.optional(),
  providerId: z.string().max(200).optional(),
  modelLocality: z.enum(['local', 'cloud']).optional(),
  policyLocality: MatterLocality.optional(),
  error: z.string().max(600).optional(),
  updatedAt: z.string().optional(),
});
export type TabularCell = z.infer<typeof TabularCell>;

export const TabularRow = z.object({
  docPath: z.string().trim().min(1).max(600),
  docLabel: z.string().trim().min(1).max(240),
  docExt: z.string().trim().max(20).default(''),
  docSha256: z.string().max(64).optional(),
  textStatus: z.enum(['ready', 'partial', 'unavailable']).optional(),
  extractionNotes: z.array(z.string().max(MAX_TABULAR_EXTRACTION_NOTE_CHARS)).max(20).default([]),
  rowReviewStatus: TabularReviewStatus.default('unreviewed'),
  rowReviewedAt: z.string().optional(),
  cells: z.record(z.string(), TabularCell).default({}),
});
export type TabularRow = z.infer<typeof TabularRow>;

export const TabularReviewTable = z.object({
  schemaVersion: z.literal(1).default(1),
  id: TabularId,
  matterId: TabularId,
  title: z.string().trim().min(1).max(200),
  presetId: z.string().trim().max(80).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  columns: z.array(TabularColumn).max(40).default([]),
  rows: z.array(TabularRow).max(200).default([]),
  lastRunAt: z.string().optional(),
  lastRunProviderId: z.string().max(200).optional(),
  lastRunLocality: MatterLocality.optional(),
});
export type TabularReviewTable = z.infer<typeof TabularReviewTable>;

export const TabularTableSummary = z.object({
  id: TabularId,
  matterId: TabularId,
  title: z.string(),
  presetId: z.string().optional(),
  rowCount: z.number().int().nonnegative(),
  columnCount: z.number().int().nonnegative(),
  greenCount: z.number().int().nonnegative(),
  needsReviewCount: z.number().int().nonnegative(),
  notFoundCount: z.number().int().nonnegative(),
  flaggedCount: z.number().int().nonnegative(),
  reviewedCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
  lastRunAt: z.string().optional(),
});
export type TabularTableSummary = z.infer<typeof TabularTableSummary>;

export const TabularExportFormat = z.enum(['csv', 'xlsx']);
export type TabularExportFormat = z.infer<typeof TabularExportFormat>;

export const TabularRunMode = z.enum(['all', 'failed', 'pending', 'cells']);
export type TabularRunMode = z.infer<typeof TabularRunMode>;

export interface TabularColumnPresetDefinition {
  id: string;
  name: string;
  description: string;
  columns: Array<Omit<TabularColumn, 'id'> & { id: string }>;
}

/** Built-in reusable column presets for common legal multi-document reviews. */
export const TABULAR_REVIEW_PRESETS: readonly TabularColumnPresetDefinition[] = [
  {
    id: 'nda_review',
    name: 'NDA Review',
    description: 'Standard confidentiality, survival, residuals, non-solicit, liability cap, and governing law matrix.',
    columns: [
      {
        id: 'governing-law',
        label: 'Governing Law',
        prompt: 'Identify the governing law jurisdiction and exclusive venue/forum, if stated.',
        outputFormat: 'short_text',
        presetKey: 'nda_review.governing_law',
      },
      {
        id: 'confidentiality-survival',
        label: 'Survival Term',
        prompt: 'State the duration of confidentiality obligations after expiration or termination, including any carve-out for trade secrets.',
        outputFormat: 'short_text',
        presetKey: 'nda_review.survival',
      },
      {
        id: 'residual-knowledge',
        label: 'Residual Knowledge',
        prompt: 'Does the agreement contain a residual knowledge or unaided memory clause? Summarize its scope and which party benefits.',
        outputFormat: 'yes_no',
        presetKey: 'nda_review.residuals',
      },
      {
        id: 'liability-cap',
        label: 'Liability Cap',
        prompt: 'State any cap on damages or exclusion of consequential damages, noting whether confidentiality breaches are capped or uncapped.',
        outputFormat: 'currency',
        presetKey: 'nda_review.liability_cap',
      },
      {
        id: 'non-solicitation',
        label: 'Non-Solicitation',
        prompt: 'Is there an employee or customer non-solicitation clause? Note duration, scope, and whether it is mutual or one-way.',
        outputFormat: 'short_text',
        presetKey: 'nda_review.non_solicit',
      },
      {
        id: 'assignment-consent',
        label: 'Assignment Consent',
        prompt: 'State whether assignment requires prior written consent and whether change-of-control or M&A transfers are carved out.',
        outputFormat: 'short_text',
        presetKey: 'nda_review.assignment',
      },
    ],
  },
  {
    id: 'commercial_diligence',
    name: 'M&A / Contract Diligence',
    description: 'Key commercial risk flags across customer or vendor contracts for deal diligence.',
    columns: [
      {
        id: 'governing-law',
        label: 'Governing Law',
        prompt: 'Identify the governing law and dispute resolution / venue provision.',
        outputFormat: 'short_text',
        presetKey: 'diligence.governing_law',
      },
      {
        id: 'change-of-control',
        label: 'Change of Control',
        prompt: 'Does a change of control or merger trigger termination rights, consent requirements, or deemed assignment?',
        outputFormat: 'yes_no',
        presetKey: 'diligence.change_of_control',
      },
      {
        id: 'assignment-consent',
        label: 'Assignment Consent',
        prompt: 'Summarize restrictions on assignment and any permitted affiliate or M&A carve-outs.',
        outputFormat: 'short_text',
        presetKey: 'diligence.assignment',
      },
      {
        id: 'auto-renewal',
        label: 'Auto-Renewal & Notice',
        prompt: 'Does the agreement auto-renew? State the renewal term and exact opt-out notice window.',
        outputFormat: 'short_text',
        presetKey: 'diligence.auto_renewal',
      },
      {
        id: 'liability-cap',
        label: 'Liability Cap',
        prompt: 'State the general liability cap formula/amount and any super-caps or uncapped carve-outs (e.g., IP indemnity, confidentiality, gross negligence).',
        outputFormat: 'currency',
        presetKey: 'diligence.liability_cap',
      },
      {
        id: 'mfn-exclusivity',
        label: 'Exclusivity / MFN',
        prompt: 'Does the agreement contain any exclusivity, non-compete, or most-favored-nation (MFN) pricing obligation?',
        outputFormat: 'yes_no',
        presetKey: 'diligence.exclusivity_mfn',
      },
    ],
  },
  {
    id: 'lease_review',
    name: 'Commercial Lease Review',
    description: 'Term, base rent, renewal notice, assignment/subletting, and default cure periods.',
    columns: [
      {
        id: 'lease-term',
        label: 'Term & Expiration',
        prompt: 'State the lease commencement date, initial term length, and expiration date.',
        outputFormat: 'date',
        presetKey: 'lease.term',
      },
      {
        id: 'base-rent',
        label: 'Base Rent & Escalation',
        prompt: 'State the monthly or annual base rent, security deposit, and annual escalation percentage or schedule.',
        outputFormat: 'currency',
        presetKey: 'lease.rent',
      },
      {
        id: 'renewal-option',
        label: 'Renewal / Opt-Out Notice',
        prompt: 'State any renewal option or auto-renewal clause and the exact deadline or notice window to exercise or opt out.',
        outputFormat: 'short_text',
        presetKey: 'lease.renewal',
      },
      {
        id: 'assignment-sublet',
        label: 'Assignment & Subletting',
        prompt: 'State landlord consent requirements for assignment or subletting, recapture rights, and any permitted corporate transfer carve-outs.',
        outputFormat: 'short_text',
        presetKey: 'lease.assignment',
      },
      {
        id: 'default-cure',
        label: 'Default & Cure Period',
        prompt: 'State monetary and non-monetary tenant default cure periods and notice requirements.',
        outputFormat: 'short_text',
        presetKey: 'lease.default_cure',
      },
      {
        id: 'governing-law',
        label: 'Governing Law',
        prompt: 'Identify the governing law jurisdiction stated in the lease.',
        outputFormat: 'short_text',
        presetKey: 'lease.governing_law',
      },
    ],
  },
  {
    id: 'saas_msa',
    name: 'Commercial SaaS / MSA',
    description: 'Fees, SLA, IP ownership, indemnity, liability cap, auto-renewal, and data privacy terms.',
    columns: [
      {
        id: 'auto-renewal',
        label: 'Auto-Renewal',
        prompt: 'Does the subscription auto-renew? State the renewal length, notice period to cancel, and any fee uplift cap.',
        outputFormat: 'short_text',
        presetKey: 'saas.auto_renewal',
      },
      {
        id: 'liability-cap',
        label: 'Liability Cap',
        prompt: 'State the liability cap (e.g., 12 months fees) and all uncapped or super-capped carve-outs.',
        outputFormat: 'currency',
        presetKey: 'saas.liability_cap',
      },
      {
        id: 'ip-indemnity',
        label: 'IP Indemnity',
        prompt: 'Summarize intellectual property indemnification obligations, who is protected, and any cap or exclusions.',
        outputFormat: 'short_text',
        presetKey: 'saas.ip_indemnity',
      },
      {
        id: 'data-security',
        label: 'Data & Breach Notice',
        prompt: 'State data ownership, security standards, and security incident notification timeline.',
        outputFormat: 'short_text',
        presetKey: 'saas.data_security',
      },
      {
        id: 'termination-convenience',
        label: 'Termination Rights',
        prompt: 'Can either party terminate for convenience or only for uncured material breach? Note notice periods and refund rules.',
        outputFormat: 'short_text',
        presetKey: 'saas.termination',
      },
      {
        id: 'governing-law',
        label: 'Governing Law',
        prompt: 'Identify the governing law and venue/arbitration clause.',
        outputFormat: 'short_text',
        presetKey: 'saas.governing_law',
      },
    ],
  },
];

export function findTabularPreset(presetId: string | undefined | null): TabularColumnPresetDefinition | undefined {
  if (!presetId) return undefined;
  return TABULAR_REVIEW_PRESETS.find(p => p.id === presetId);
}

/** Supported extensions for documents selectable into a Tabular Review table. */
export const TABULAR_SUPPORTED_EXTENSIONS = new Set(['docx', 'pdf', 'md', 'txt']);
