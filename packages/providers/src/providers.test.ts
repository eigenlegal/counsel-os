import { describe, expect, test } from 'bun:test';
import { PrivacyViolationError } from '@counsel-os/contracts';
import { memoryStore } from '@counsel-os/platform';
import { createDirectDriver, FakeDriver, normalizeOllamaBaseURL, probeProviders, ProviderRouter } from './index';

describe('@counsel-os/providers', () => {
  test('C2 & H9 regressions: remote Ollama/LM Studio and Ollama -cloud models are cloud, and Ollama baseURL strips /api', () => {
    expect(normalizeOllamaBaseURL('http://127.0.0.1:11434/api')).toBe('http://127.0.0.1:11434');
    expect(normalizeOllamaBaseURL('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');

    const localOllama = createDirectDriver('ollama/qwen3:14b');
    expect(localOllama.capabilities.locality).toBe('local');
    expect(localOllama.baseURL).toBe('http://127.0.0.1:11434');

    const remoteOllama = createDirectDriver('ollama/qwen3:14b', { baseURL: 'https://ollama.com/api' });
    expect(remoteOllama.capabilities.locality).toBe('cloud');

    const cloudTaggedOllama = createDirectDriver('ollama/gpt-oss:120b-cloud');
    expect(cloudTaggedOllama.capabilities.locality).toBe('cloud');

    const remoteLmStudio = createDirectDriver('lmstudio/llama', { baseURL: 'https://remote.example/v1' });
    expect(remoteLmStudio.capabilities.locality).toBe('cloud');
  });

  test('router strictly enforces local_only and enterprise_only locality policies', () => {
    const cloud = new FakeDriver([], { id: 'openai/gpt-5', capabilities: { locality: 'cloud', auth: 'apikey' } });
    const bedrock = new FakeDriver([], { id: 'bedrock/claude', capabilities: { locality: 'cloud', auth: 'sigv4' } });
    const local = new FakeDriver([], { id: 'ollama/qwen3:14b', capabilities: { locality: 'local', auth: 'local' } });

    const router = new ProviderRouter([cloud, bedrock, local], 'openai/gpt-5');

    // Explicit cloud request on local_only fails closed
    expect(() => router.route({ requestedId: 'openai/gpt-5', locality: 'local_only' })).toThrow(PrivacyViolationError);

    // Implicit route on local_only selects local model even when cloud is default and higher scored
    const localRoute = router.route({
      task: 'review',
      locality: 'local_only',
      scores: [
        { providerId: 'openai/gpt-5', meanScore: 0.99, meanCostUsd: 0.05, medianMs: 1000 },
        { providerId: 'ollama/qwen3:14b', meanScore: 0.85, meanCostUsd: 0, medianMs: 2000 },
      ],
    });
    expect(localRoute.driver.id).toBe('ollama/qwen3:14b');

    // enterprise_only allows bedrock + local, refuses consumer openai
    expect(() => router.route({ requestedId: 'openai/gpt-5', locality: 'enterprise_only' })).toThrow(
      PrivacyViolationError,
    );
    expect(router.route({ requestedId: 'bedrock/claude', locality: 'enterprise_only' }).driver.id).toBe(
      'bedrock/claude',
    );
  });

  test('provider-neutral probe discovers local Ollama and Keychain keys without assuming Claude', async () => {
    const store = memoryStore({ openai: 'sk-test' });
    const fakeFetch = (async (url: string) => {
      if (url.includes('11434/api/tags')) {
        return Response.json({ models: [{ name: 'qwen3:14b' }] });
      }
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const reports = await probeProviders({ secrets: store, env: {}, fetch: fakeFetch });
    const ollama = reports.find(r => r.vendor === 'ollama')!;
    const openai = reports.find(r => r.vendor === 'openai')!;
    const anthropic = reports.find(r => r.vendor === 'anthropic')!;

    expect(ollama.available).toBe(true);
    expect(ollama.configured).toBe(true);
    expect(ollama.models.map(m => m.id)).toEqual(['qwen3:14b']);
    expect(openai.configured).toBe(true);
    expect(anthropic.configured).toBe(false);
  });

  test('C2 regression: probeProviders filters Ollama cloud-forwarded and embedding models and honors OLLAMA_HOST', async () => {
    const store = memoryStore();
    const fakeFetch = (async (url: string) => {
      if (url === 'http://127.0.0.1:11555/api/tags') {
        return Response.json({
          models: [
            { name: 'gpt-oss:120b-cloud' },
            { name: 'deepseek-r1:cloud' },
            { name: 'nomic-embed-text:latest' },
            { name: 'qwen3:14b' },
          ],
        });
      }
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const reports = await probeProviders({
      secrets: store,
      env: { OLLAMA_HOST: 'http://127.0.0.1:11555' },
      fetch: fakeFetch,
    });
    const ollama = reports.find(r => r.vendor === 'ollama')!;
    expect(ollama.available).toBe(true);
    expect(ollama.locality).toBe('local');
    expect(ollama.baseURL).toBe('http://127.0.0.1:11555');
    expect(ollama.models.map(m => m.id)).toEqual(['qwen3:14b']);

    // When only cloud/embedding models are installed, Ollama has no local chat model ready
    const onlyCloudFetch = (async (url: string) => {
      if (url.includes('/api/tags')) {
        return Response.json({ models: [{ name: 'gpt-oss:120b-cloud' }, { name: 'bge-large:latest' }] });
      }
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const reports2 = await probeProviders({ secrets: store, env: {}, fetch: onlyCloudFetch });
    const ollama2 = reports2.find(r => r.vendor === 'ollama')!;
    expect(ollama2.models).toEqual([]);
    expect(ollama2.configured).toBe(false);
  });
});
