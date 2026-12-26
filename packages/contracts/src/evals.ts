import { z } from 'zod';
import { MatterLocality } from './policy';
import { TaskId } from './runs';

export const EvalCheckKind = z.enum([
  'any_of_terms',
  'all_of_terms',
  'forbidden_terms',
  'section_reference',
  'structured_output',
]);
export type EvalCheckKind = z.infer<typeof EvalCheckKind>;

export const EvalCheck = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(240),
  kind: EvalCheckKind,
  terms: z.array(z.string().min(1).max(200)).min(1).max(20),
  weight: z.number().finite().positive().max(100).default(1),
});
export type EvalCheck = z.infer<typeof EvalCheck>;

export const EvalCaseSource = z.enum([
  'builtin',
  'practice',
  'counterparty',
  'matter',
  'model_generated',
  'custom',
]);
export type EvalCaseSource = z.infer<typeof EvalCaseSource>;

export const EvalCase = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  task: TaskId,
  source: EvalCaseSource,
  sourceLabel: z.string().min(1),
  /** Optional workspace-relative source file (e.g. counterparties/acme.md) for live locality re-resolution at run time. */
  sourcePath: z.string().optional(),
  /** Optional source matter IDs for custom/learned cases so live locality re-resolution tracks post-save policy tightenings (C3). */
  sourceMatterIds: z.array(z.string().min(1)).optional(),
  /** Privacy boundary inherited from source data. Enforced strictly before calling any provider. */
  locality: MatterLocality.default('standard'),
  prompt: z.string().min(1),
  contextDocument: z.string().optional(),
  checks: z.array(EvalCheck).min(1),
  enabled: z.boolean().default(true),
});
export type EvalCase = z.infer<typeof EvalCase>;

export const EvalSuite = z.object({
  version: z.literal(1),
  generatedAt: z.string(),
  practiceHash: z.string().nullable(),
  cases: z.array(EvalCase),
});
export type EvalSuite = z.infer<typeof EvalSuite>;

export const EvalCheckOutcome = z.object({
  id: z.string(),
  label: z.string(),
  passed: z.boolean(),
  weight: z.number(),
  detail: z.string(),
});
export type EvalCheckOutcome = z.infer<typeof EvalCheckOutcome>;

export const EvalCaseRunStatus = z.enum(['completed', 'skipped_privacy', 'failed', 'cancelled']);
export type EvalCaseRunStatus = z.infer<typeof EvalCaseRunStatus>;

export const EvalCaseRunResult = z.object({
  caseId: z.string(),
  caseTitle: z.string(),
  task: TaskId,
  source: EvalCaseSource,
  locality: MatterLocality,
  providerId: z.string(),
  status: EvalCaseRunStatus,
  score: z.number().min(0).max(1).nullable(),
  durationMs: z.number().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  responseText: z.string(),
  checks: z.array(EvalCheckOutcome),
  error: z.string().optional(),
});
export type EvalCaseRunResult = z.infer<typeof EvalCaseRunResult>;

export const EvalProviderSummary = z.object({
  providerId: z.string(),
  locality: z.enum(['local', 'cloud']),
  overallScore: z.number().min(0).max(1).nullable(),
  completedCases: z.number().int().nonnegative(),
  skippedPrivacyCases: z.number().int().nonnegative(),
  failedCases: z.number().int().nonnegative(),
  medianMs: z.number().nonnegative().nullable(),
  totalCostUsd: z.number().nonnegative().nullable(),
  byTask: z.record(
    z.string(),
    z.object({
      meanScore: z.number().min(0).max(1),
      completed: z.number().int().nonnegative(),
    }),
  ),
});
export type EvalProviderSummary = z.infer<typeof EvalProviderSummary>;

export const EvalRunReport = z.object({
  runId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  status: z.enum(['running', 'completed', 'cancelled', 'failed']),
  suiteGeneratedAt: z.string(),
  providerIds: z.array(z.string()),
  totalSteps: z.number().int().nonnegative(),
  completedSteps: z.number().int().nonnegative(),
  summaries: z.array(EvalProviderSummary),
  results: z.array(EvalCaseRunResult),
});
export type EvalRunReport = z.infer<typeof EvalRunReport>;
