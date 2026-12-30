import { z } from 'zod';
import { MatterLocality } from './policy';

export const PLAYBOOK_IMPORT_MAX_FILES = 10;
export const PLAYBOOK_IMPORT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const PLAYBOOK_IMPORT_MAX_BATCH_BYTES = 100 * 1024 * 1024;

export const PlaybookImportStatus = z.enum([
  'staging',
  'running',
  'ready',
  'slip_created',
  'completed',
  'failed',
  'cancelled',
]);
export type PlaybookImportStatus = z.infer<typeof PlaybookImportStatus>;

export const PlaybookSide = z.enum(['customer', 'vendor', 'both']);
export type PlaybookSide = z.infer<typeof PlaybookSide>;

export const PlaybookConfidence = z.enum(['high', 'moderate', 'low']);
export type PlaybookConfidence = z.infer<typeof PlaybookConfidence>;

export const PlaybookLocalityResolution = z.enum([
  'standard',
  'upgrade_practice_local_only',
  'confirm_anonymized',
]);
export type PlaybookLocalityResolution = z.infer<typeof PlaybookLocalityResolution>;

export const PlaybookAuthorStat = z.object({
  name: z.string(),
  edits: z.number().int().nonnegative(),
  comments: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
});
export type PlaybookAuthorStat = z.infer<typeof PlaybookAuthorStat>;

export const PlaybookRedlineSnippet = z.object({
  refId: z.string(),
  fileId: z.string(),
  fileName: z.string(),
  kind: z.enum(['insertion', 'deletion', 'replacement', 'comment']),
  location: z.string(),
  paragraphIndex: z.number().int().nullable(),
  section: z.string(),
  original: z.string(),
  revised: z.string(),
  authors: z.array(z.string()),
  authorRole: z.enum(['ours', 'other', 'all']).optional(),
  commentText: z.string().optional(),
});
export type PlaybookRedlineSnippet = z.infer<typeof PlaybookRedlineSnippet>;

export const PlaybookScannedFile = z.object({
  fileId: z.string(),
  name: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
  sourceKind: z.enum(['upload', 'workspace', 'sample']),
  workspacePath: z.string().optional(),
  matterId: z.string().optional(),
  matterLocality: MatterLocality.optional(),
  changedParagraphs: z.number().int().nonnegative(),
  insertedFragments: z.number().int().nonnegative(),
  deletedFragments: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  authors: z.array(z.string()),
  warnings: z.array(z.string()),
  truncated: z.boolean().default(false),
  error: z.string().optional(),
});
export type PlaybookScannedFile = z.infer<typeof PlaybookScannedFile>;

export const PlaybookCandidatePosition = z.object({
  id: z.string(),
  topic: z.string(),
  title: z.string(),
  action: z.enum(['add', 'update_existing']),
  existingHeading: z.string().optional(),
  green: z.string(),
  yellow: z.string(),
  red: z.string(),
  preferredClause: z.string().optional(),
  conflictNote: z.string().optional(),
  confidence: PlaybookConfidence,
  docCount: z.number().int().positive(),
  singleDealWarning: z.boolean(),
  selected: z.boolean(),
  evidenceRefIds: z.array(z.string()),
  evidence: z.array(PlaybookRedlineSnippet),
  leakWarnings: z.array(z.string()).default([]),
});
export type PlaybookCandidatePosition = z.infer<typeof PlaybookCandidatePosition>;

export const PlaybookImportConfig = z.object({
  ourAuthors: z.array(z.string()).default([]),
  includeAllAuthors: z.boolean().default(false),
  side: PlaybookSide.default('both'),
  agreementFocus: z.string().max(120).default('Mixed'),
  keepLocalOnly: z.boolean().default(false),
  providerId: z.string().optional(),
});
export type PlaybookImportConfig = z.infer<typeof PlaybookImportConfig>;

export const PlaybookImportProgress = z.object({
  sessionId: z.string(),
  phase: z.enum(['observing', 'synthesizing', 'done']),
  completedFiles: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  currentFileName: z.string().optional(),
  message: z.string(),
});
export type PlaybookImportProgress = z.infer<typeof PlaybookImportProgress>;

export const PlaybookImportSessionView = z.object({
  sessionId: z.string(),
  status: PlaybookImportStatus,
  createdAt: z.string(),
  updatedAt: z.string(),
  files: z.array(PlaybookScannedFile),
  authors: z.array(PlaybookAuthorStat),
  config: PlaybookImportConfig,
  effectiveLocality: MatterLocality,
  practiceLocality: MatterLocality,
  requiresLocalityDecision: z.boolean(),
  providerUsed: z.string().optional(),
  candidates: z.array(PlaybookCandidatePosition),
  draftingVoiceNote: z.string().optional(),
  draftingVoiceLeakWarnings: z.array(z.string()).default([]),
  fileIssues: z.array(z.object({ fileId: z.string(), fileName: z.string(), issue: z.string() })),
  approvalId: z.string().optional(),
  error: z.string().optional(),
});
export type PlaybookImportSessionView = z.infer<typeof PlaybookImportSessionView>;

export const PlaybookEditableCandidate = z.object({
  id: z.string(),
  topic: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  action: z.enum(['add', 'update_existing']),
  existingHeading: z.string().optional(),
  green: z.string().min(1).max(1200),
  yellow: z.string().min(1).max(1200),
  red: z.string().min(1).max(1200),
  preferredClause: z.string().max(2000).optional(),
  conflictNote: z.string().max(800).optional(),
});
export type PlaybookEditableCandidate = z.infer<typeof PlaybookEditableCandidate>;
