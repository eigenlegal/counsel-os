import { z } from 'zod';
import { ArtifactKind, ArtifactSummary } from './documents';

export const TaskId = z.enum([
  'review',
  'redline',
  'draft',
  'research',
  'extract',
  'summarize',
  'compare',
  'remember',
  'docket',
  'retro',
  'chat',
]);
export type TaskId = z.infer<typeof TaskId>;

export const RunStatus = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'waiting_children',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const ApprovalKind = z.enum(['practice_update', 'counterparty_update', 'tool_call', 'batch_run']);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

export const ApprovalStatus = z.enum(['pending', 'approved', 'rejected', 'conflict']);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ApprovalRequest = z.object({
  id: z.string(),
  threadId: z.string(),
  runId: z.string().optional(),
  kind: ApprovalKind,
  status: ApprovalStatus,
  targetPath: z.string().optional(),
  rationale: z.string(),
  proposedContent: z.string().optional(),
  expectedVersion: z.string().nullable().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const InlineCardKind = z.enum([
  'round_convergence',
  'brackets',
  'restraint_check',
  'learned_override',
  'outbound_kit',
  'precall_brief',
  'execution_package',
  'obligation_ledger',
  'portfolio_summary',
  'client_brief',
  'dealset_crosscheck',
  'provenance_receipt',
  'intake_verdict',
]);
export type InlineCardKind = z.infer<typeof InlineCardKind>;

export const RunEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string() }),
  z.object({ type: z.literal('tool_call'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal('tool_result'),
    id: z.string(),
    name: z.string(),
    output: z.unknown(),
    isError: z.boolean().optional(),
  }),
  z.object({ type: z.literal('approval_requested'), approval: ApprovalRequest }),
  z.object({
    type: z.literal('artifact'),
    id: z.string(),
    path: z.string(),
    kind: ArtifactKind,
    summary: ArtifactSummary,
  }),
  z.object({
    type: z.literal('citation'),
    sourceId: z.string(),
    title: z.string(),
    url: z.string().optional(),
    sourceKind: z.string().optional(),
  }),
  z.object({
    type: z.literal('card'),
    cardKind: InlineCardKind,
    title: z.string(),
    summary: z.string(),
    data: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal('warning'), message: z.string() }),
  z.object({ type: z.literal('done'), output: z.unknown(), usage: Usage }),
  z.object({ type: z.literal('error'), message: z.string(), rawText: z.string().optional() }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

export function isTerminalRunEvent(event: RunEvent): boolean {
  return event.type === 'done' || event.type === 'error';
}
