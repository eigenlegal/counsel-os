import { z } from 'zod';
import { MatterLocality } from './policy';

export const WordScope = z.enum(['selection', 'document']);
export type WordScope = z.infer<typeof WordScope>;

export const WordPartySide = z.enum([
  'customer',
  'vendor',
  'buyer',
  'seller',
  'licensor',
  'licensee',
  'disclosing',
  'receiving',
  'neutral',
]);
export type WordPartySide = z.infer<typeof WordPartySide>;

export const WordFallbackStance = z.enum(['balanced', 'protective', 'aggressive']);
export type WordFallbackStance = z.infer<typeof WordFallbackStance>;

export const WordFindingSeverity = z.enum(['high', 'medium', 'low']);
export type WordFindingSeverity = z.infer<typeof WordFindingSeverity>;

export const WordGroundingCheck = z.object({
  grounded: z.boolean(),
  matchType: z.enum(['exact', 'normalized', 'ungrounded']),
  matchedText: z.string().optional(),
});
export type WordGroundingCheck = z.infer<typeof WordGroundingCheck>;

export const WordReviewFinding = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: WordFindingSeverity,
  clauseQuote: z.string(),
  playbookBasis: z.string(),
  analysis: z.string(),
  proposedReplacement: z.string().optional(),
  commentText: z.string().optional(),
  grounding: WordGroundingCheck,
});
export type WordReviewFinding = z.infer<typeof WordReviewFinding>;

export const WordReviewResult = z.object({
  matterId: z.string().min(1),
  locality: MatterLocality,
  providerId: z.string().min(1),
  scope: WordScope,
  riskLevel: WordFindingSeverity,
  summary: z.string(),
  findings: z.array(WordReviewFinding),
  playbookUsed: z.boolean(),
  lawPackUsed: z.string().optional(),
  warnings: z.array(z.string()).default([]),
});
export type WordReviewResult = z.infer<typeof WordReviewResult>;

export const WordExplainCitation = z.object({
  quote: z.string(),
  grounding: WordGroundingCheck,
});
export type WordExplainCitation = z.infer<typeof WordExplainCitation>;

export const WordExplainObligation = z.object({
  party: z.string(),
  obligation: z.string(),
});
export type WordExplainObligation = z.infer<typeof WordExplainObligation>;

export const WordExplainResult = z.object({
  matterId: z.string().min(1),
  locality: MatterLocality,
  providerId: z.string().min(1),
  scope: WordScope,
  plainEnglish: z.string(),
  keyObligations: z.array(WordExplainObligation),
  risks: z.array(z.string()),
  citations: z.array(WordExplainCitation),
  warnings: z.array(z.string()).default([]),
});
export type WordExplainResult = z.infer<typeof WordExplainResult>;

export const WordFallbackResult = z.object({
  matterId: z.string().min(1),
  locality: MatterLocality,
  providerId: z.string().min(1),
  partySide: z.string().min(1),
  stance: WordFallbackStance,
  targetQuote: z.string(),
  grounding: WordGroundingCheck,
  proposedClause: z.string(),
  rationale: z.string(),
  commentText: z.string(),
  warnings: z.array(z.string()).default([]),
});
export type WordFallbackResult = z.infer<typeof WordFallbackResult>;

export const WordQaFinding = z.object({
  type: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string(),
  detail: z.string(),
  locations: z.array(z.string()),
  anchorQuote: z.string().optional(),
});
export type WordQaFinding = z.infer<typeof WordQaFinding>;

export const WordBracketFinding = z.object({
  text: z.string(),
  inner: z.string(),
  section: z.string(),
  context: z.string(),
  index: z.number().int().nonnegative(),
});
export type WordBracketFinding = z.infer<typeof WordBracketFinding>;

export const WordCheckDocumentResult = z.object({
  summary: z.object({
    error: z.number().int().nonnegative(),
    warning: z.number().int().nonnegative(),
    info: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    brackets: z.number().int().nonnegative(),
  }),
  findings: z.array(WordQaFinding),
  brackets: z.array(WordBracketFinding),
  notes: z.array(z.string()),
  paragraphCount: z.number().int().nonnegative(),
});
export type WordCheckDocumentResult = z.infer<typeof WordCheckDocumentResult>;

export const WordAnonymizeCategory = z.enum([
  'person',
  'organization',
  'email',
  'phone',
  'address',
  'date',
  'identifier',
  'amount',
  'other',
]);
export type WordAnonymizeCategory = z.infer<typeof WordAnonymizeCategory>;

export const WordAnonymizeItem = z.object({
  id: z.string().min(1),
  original: z.string().min(1),
  replacement: z.string().min(1),
  category: WordAnonymizeCategory,
  occurrences: z.number().int().positive(),
  sampleContext: z.string(),
  source: z.enum(['deterministic', 'model']),
  approved: z.boolean().default(true),
});
export type WordAnonymizeItem = z.infer<typeof WordAnonymizeItem>;

export const WordAnonymizePlanResult = z.object({
  matterId: z.string().min(1),
  locality: MatterLocality,
  providerId: z.string().optional(),
  usedModel: z.boolean(),
  items: z.array(WordAnonymizeItem),
  warnings: z.array(z.string()).default([]),
});
export type WordAnonymizePlanResult = z.infer<typeof WordAnonymizePlanResult>;

export const WordFillTemplateItem = z.object({
  id: z.string().min(1),
  placeholder: z.string().min(1),
  inner: z.string(),
  section: z.string(),
  context: z.string(),
  index: z.number().int().nonnegative(),
  occurrences: z.number().int().positive().default(1),
  proposedValue: z.string().nullable(),
  status: z.enum(['resolved', 'unresolved']),
  confidence: z.enum(['high', 'medium', 'low', 'none']),
  source: z.string().optional(),
  reason: z.string().optional(),
  approved: z.boolean(),
});
export type WordFillTemplateItem = z.infer<typeof WordFillTemplateItem>;

export const WordFillTemplatePlanResult = z.object({
  matterId: z.string().min(1),
  locality: MatterLocality,
  providerId: z.string().optional(),
  usedModel: z.boolean(),
  items: z.array(WordFillTemplateItem),
  resolvedCount: z.number().int().nonnegative(),
  unresolvedCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()).default([]),
});
export type WordFillTemplatePlanResult = z.infer<typeof WordFillTemplatePlanResult>;

export const WordSessionInfo = z.object({
  sessionId: z.string().min(1),
  label: z.string().min(1),
  allowedOrigin: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type WordSessionInfo = z.infer<typeof WordSessionInfo>;

export const WordSessionCreated = WordSessionInfo.extend({
  token: z.string().min(16),
});
export type WordSessionCreated = z.infer<typeof WordSessionCreated>;
