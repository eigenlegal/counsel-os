import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { createDirectDriver } from './direct';

const schema = z.object({ verdict: z.string(), note: z.string().optional() });
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Captures the request body offline; the stub answers 400, so no model is called. */
async function requestBody(id: string, extra?: Record<string, string>, reasoningEffort?: 'low'): Promise<any> {
  let body: unknown;
  const log = spyOn(console, 'error').mockImplementation(() => {});
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response('{"error":{"message":"stub"}}', { status: 400 });
  }) as unknown as typeof fetch;
  try {
    const driver = createDirectDriver(id, { apiKey: 'synthetic-key', env: {}, ...(extra ? { extra } : {}) });
    for await (const _ of driver.runTurn({
      system: 's',
      messages: [{ role: 'user', content: 'u' }],
      tools: [],
      outputSchema: schema,
      signal: new AbortController().signal,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    })) {
      // Drain the turn.
    }
  } finally {
    log.mockRestore();
  }
  return body;
}

describe('structured output with optional schema properties', () => {
  const cases: Array<[string, Record<string, string> | undefined]> = [
    ['openai/gpt-5', undefined],
    ['azure/gpt-5', { resourceName: 'synthetic' }],
    ['groq/openai/gpt-oss-120b', undefined],
    ['openrouter/openai/gpt-5', undefined],
  ];
  for (const [id, extra] of cases) {
    test(`${id} sends the schema and does not ask for strict mode`, async () => {
      const body = await requestBody(id, extra);
      const format = body.text?.format ?? body.response_format?.json_schema;
      expect(Object.keys(format.schema.properties)).toEqual(['verdict', 'note']);
      expect(format.schema.required).toEqual(['verdict']);
      expect(format.strict).toBe(false);
    });
  }

  test('keeps the reasoning effort', async () => {
    const body = await requestBody('openai/gpt-5', undefined, 'low');
    expect(body.reasoning.effort).toBe('low');
    expect(body.text.format.strict).toBe(false);
  });
});
