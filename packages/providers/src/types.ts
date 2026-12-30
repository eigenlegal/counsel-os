import type { ZodType } from 'zod';
import type { ProviderCapabilities, ReasoningEffort, RunEvent } from '@counsel-os/contracts';

export interface ToolDef<I = unknown, O = unknown> {
  name: string;
  description: string;
  inputSchema: ZodType<I>;
  /** Optional raw JSON Schema (e.g. from external MCP tools) forwarded directly to the model (H4). */
  rawJsonSchema?: Record<string, unknown>;
  execute(input: I, ctx: ToolExecutionContext): Promise<O>;
}

export interface ToolExecutionContext {
  signal: AbortSignal;
  matterId?: string | null;
  threadId?: string;
  runId?: string;
}

export interface ImageAttachment {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: Uint8Array;
  name?: string;
}

export type TurnMessage =
  | { role: 'user'; content: string; images?: ImageAttachment[] }
  | { role: 'assistant'; content: string };

export interface TurnRequest {
  system: string;
  messages: TurnMessage[];
  tools: ToolDef[];
  outputSchema?: ZodType<unknown>;
  maxTokens?: number;
  maxToolSteps?: number;
  enableWebSearch?: boolean;
  reasoningEffort?: ReasoningEffort;
  signal: AbortSignal;
}

export interface ProviderDriver {
  readonly id: string;
  readonly vendor: string;
  readonly kind: 'direct' | 'harness';
  readonly capabilities: ProviderCapabilities;
  readonly baseURL?: string;
  runTurn(req: TurnRequest): AsyncIterable<RunEvent>;
}

export async function runToolSafely(
  tools: ToolDef[],
  name: string,
  rawInput: unknown,
  ctx: ToolExecutionContext,
): Promise<{ output: unknown; isError: boolean }> {
  if (ctx.signal.aborted) {
    return { output: 'run cancelled before tool execution', isError: true };
  }
  const tool = tools.find(t => t.name === name);
  if (!tool) return { output: `unknown tool: ${name}`, isError: true };
  const parsed = tool.inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { output: `invalid tool input for ${name}: ${parsed.error.message}`, isError: true };
  }
  try {
    const out = await tool.execute(parsed.data, ctx);
    return { output: out, isError: false };
  } catch (err) {
    return { output: err instanceof Error ? err.message : String(err), isError: true };
  }
}
