import type { ProviderCapabilities, RunEvent } from '@counsel-os/contracts';
import { runToolSafely, type ProviderDriver, type TurnRequest } from './types';

export interface FakeTurnScript {
  text?: string;
  toolCalls?: Array<{ id?: string; name: string; input: unknown }>;
  finalText?: string;
  error?: string;
  output?: unknown;
}

/**
 * Deterministic in-process driver for unit & E2E tests. Executes real tool
 * calls against the supplied ToolDefs and streams canonical RunEvents.
 */
export class FakeDriver implements ProviderDriver {
  readonly id: string;
  readonly vendor = 'fake';
  readonly kind = 'direct' as const;
  readonly capabilities: ProviderCapabilities;
  readonly recordedRequests: TurnRequest[] = [];
  private readonly steps: FakeTurnScript[];
  private cursor = 0;

  constructor(
    steps: FakeTurnScript[] = [{ text: 'Fake response.' }],
    opts: { id?: string; capabilities?: Partial<ProviderCapabilities> } = {},
  ) {
    this.id = opts.id ?? 'fake/default';
    this.steps = steps;
    this.capabilities = {
      tools: true,
      caching: false,
      thinking: false,
      vision: true,
      webSearch: false,
      contextTokens: 128_000,
      auth: 'local',
      locality: 'local',
      ...opts.capabilities,
    };
  }

  async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
    this.recordedRequests.push(req);
    const step = this.steps[Math.min(this.cursor++, this.steps.length - 1)] ?? { text: '' };
    if (req.signal.aborted) {
      yield { type: 'error', message: 'aborted' };
      return;
    }
    if (step.error) {
      yield { type: 'error', message: step.error };
      return;
    }
    if (step.text) {
      yield { type: 'text', text: step.text };
    }
    for (let i = 0; i < (step.toolCalls?.length ?? 0); i++) {
      const tc = step.toolCalls![i]!;
      const callId = tc.id ?? `call-${i + 1}`;
      yield { type: 'tool_call', id: callId, name: tc.name, input: tc.input };
      const res = await runToolSafely(req.tools, tc.name, tc.input, { signal: req.signal });
      yield { type: 'tool_result', id: callId, name: tc.name, output: res.output, isError: res.isError };
    }
    if (step.finalText) {
      yield { type: 'text', text: step.finalText };
    }
    const output = step.output ?? `${step.text ?? ''}${step.finalText ?? ''}`;
    yield {
      type: 'done',
      output,
      usage: { inputTokens: 100, outputTokens: 50, costUsd: 0 },
    };
  }
}
