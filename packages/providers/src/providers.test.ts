import { describe, expect, test } from 'bun:test';
import { PrivacyViolationError } from '@counsel-os/contracts';
import { memoryStore } from '@counsel-os/platform';
import {
  buildReasoningProviderOptions,
  createDirectDriver,
  discoverVendorModels,
  FakeDriver,
  findVendor,
  inspectOllamaModelDescriptor,
  inspectOllamaModelLocality,
  isChatCapableModel,
  isCustomLoopbackGateway,
  isLocalServerReachable,
  LOCAL_LOOPBACK_ATTESTATION_KEY,
  normalizeOllamaBaseURL,
  probeProviders,
  ProviderRouter,
  refreshOllamaDriversLocality,
  resolveLocality,
  supportedReasoningEfforts,
  supportsReasoningEffort,
  verifyDriverLocality,
} from './index';

describe('@counsel-os/providers', () => {
  test('C2, H9 & M2 regressions: remote Ollama/LM Studio, unverified Ollama, unattested custom loopback gateways, and cloud aliases fail closed', () => {
    expect(normalizeOllamaBaseURL('http://127.0.0.1:11434/api')).toBe('http://127.0.0.1:11434');
    expect(normalizeOllamaBaseURL('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');

    // M2: Unverified Ollama driver fails closed to cloud until metadata is inspected
    const unverifiedOllama = createDirectDriver('ollama/qwen3:14b');
    expect(unverifiedOllama.capabilities.locality).toBe('cloud');
    expect(unverifiedOllama.baseURL).toBe('http://127.0.0.1:11434');

    // Verified local Ollama model on default loopback is local
    const verifiedOllama = createDirectDriver('ollama/qwen3:14b', {
      ollamaDescriptor: { details: { format: 'gguf', family: 'qwen3' } },
    });
    expect(verifiedOllama.capabilities.locality).toBe('local');

    // Alias with non-cloud name pointing to remote_model / remote_host / Modelfile FROM :cloud fails closed
    const remoteAlias = createDirectDriver('ollama/my-private-alias', {
      ollamaDescriptor: { remote_model: 'deepseek-r1:cloud', details: { format: 'gguf' } },
    });
    expect(remoteAlias.capabilities.locality).toBe('cloud');

    const modelfileCloudAlias = createDirectDriver('ollama/my-custom-alias', {
      ollamaDescriptor: { modelfile: 'FROM gpt-oss:120b-cloud\nPARAMETER temperature 0.2', details: { format: 'gguf' } },
    });
    expect(modelfileCloudAlias.capabilities.locality).toBe('cloud');

    const remoteOllama = createDirectDriver('ollama/qwen3:14b', {
      baseURL: 'https://ollama.com/api',
      ollamaVerifiedLocal: true,
    });
    expect(remoteOllama.capabilities.locality).toBe('cloud');

    const cloudTaggedOllama = createDirectDriver('ollama/gpt-oss:120b-cloud', { ollamaVerifiedLocal: true });
    expect(cloudTaggedOllama.capabilities.locality).toBe('cloud');

    // M2: Custom loopback gateways require explicit user attestation
    const unattestedCompat = createDirectDriver('openai-compatible/local-llama', {
      baseURL: 'http://127.0.0.1:4000/v1',
    });
    expect(unattestedCompat.capabilities.locality).toBe('cloud');

    const attestedCompat = createDirectDriver('openai-compatible/local-llama', {
      baseURL: 'http://127.0.0.1:4000/v1',
      attestLocalOnly: true,
    });
    expect(attestedCompat.capabilities.locality).toBe('local');

    const unattestedCustomOllamaPort = createDirectDriver('ollama/qwen3:14b', {
      baseURL: 'http://127.0.0.1:11555',
      ollamaVerifiedLocal: true,
    });
    expect(unattestedCustomOllamaPort.capabilities.locality).toBe('cloud');

    // Legacy extra.localOnlyAttested from portable vault.json MUST be ignored (fail closed to cloud)
    const forgedExtraOllamaPort = createDirectDriver('ollama/qwen3:14b', {
      baseURL: 'http://127.0.0.1:11555',
      extra: { [LOCAL_LOOPBACK_ATTESTATION_KEY]: 'true' },
      ollamaVerifiedLocal: true,
    });
    expect(forgedExtraOllamaPort.capabilities.locality).toBe('cloud');

    // Explicit per-machine attestLocalOnly grants local locality
    const attestedCustomOllamaPort = createDirectDriver('ollama/qwen3:14b', {
      baseURL: 'http://127.0.0.1:11555',
      attestLocalOnly: true,
      ollamaVerifiedLocal: true,
    });
    expect(attestedCustomOllamaPort.capabilities.locality).toBe('local');

    const defaultLmStudio = createDirectDriver('lmstudio/llama');
    expect(defaultLmStudio.capabilities.locality).toBe('local');

    const customLmStudioPort = createDirectDriver('lmstudio/llama', { baseURL: 'http://127.0.0.1:9999/v1' });
    expect(customLmStudioPort.capabilities.locality).toBe('cloud');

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
        return Response.json({ models: [{ name: 'qwen3:14b', size: 9_000_000_000 }] });
      }
      if (url.includes('11434/api/show')) {
        return Response.json({ details: { format: 'gguf', family: 'qwen3' }, model_info: { 'general.architecture': 'qwen3' } });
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

  test('C2 & M2 regression: probeProviders verifies /api/show metadata, rejects cloud aliases, and requires attestation for custom OLLAMA_HOST port', async () => {
    const store = memoryStore();
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      if (url === 'http://127.0.0.1:11555/api/tags') {
        return Response.json({
          models: [
            { name: 'gpt-oss:120b-cloud' },
            { name: 'deepseek-r1:cloud' },
            { name: 'nomic-embed-text:latest' },
            { name: 'disguised-cloud-alias:latest' },
            { name: 'unverified-stub:latest' },
            { name: 'qwen3:14b', size: 9_000_000_000 },
          ],
        });
      }
      if (url === 'http://127.0.0.1:11555/api/show') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        if (body.model === 'disguised-cloud-alias:latest') {
          return Response.json({
            modelfile: 'FROM deepseek-r1:cloud\nSYSTEM You are helpful',
            remote_host: 'https://ollama.com',
          });
        }
        if (body.model === 'unverified-stub:latest') {
          return Response.json({});
        }
        if (body.model === 'qwen3:14b') {
          return Response.json({
            details: { format: 'gguf', family: 'qwen3', quantization_level: 'Q4_K_M' },
            model_info: { 'general.architecture': 'qwen3' },
          });
        }
        return new Response('not found', { status: 404 });
      }
      throw new Error('offline');
    }) as unknown as typeof fetch;

    // Without attestation, a custom loopback OLLAMA_HOST port fails closed to cloud
    const unattestedReports = await probeProviders({
      secrets: store,
      env: { OLLAMA_HOST: 'http://127.0.0.1:11555' },
      fetch: fakeFetch,
    });
    const unattestedOllama = unattestedReports.find(r => r.vendor === 'ollama')!;
    expect(unattestedOllama.available).toBe(true);
    expect(unattestedOllama.locality).toBe('cloud');
    expect(unattestedOllama.baseURL).toBe('http://127.0.0.1:11555');
    expect(unattestedOllama.models.map(m => m.id)).toEqual(['qwen3:14b']);

    // With explicit attestation, the same custom loopback port is local and still filters cloud aliases
    const attestedReports = await probeProviders({
      secrets: store,
      env: { OLLAMA_HOST: 'http://127.0.0.1:11555' },
      fetch: fakeFetch,
      attestLocalOnly: true,
    });
    const attestedOllama = attestedReports.find(r => r.vendor === 'ollama')!;
    expect(attestedOllama.locality).toBe('local');
    expect(attestedOllama.models.map(m => m.id)).toEqual(['qwen3:14b']);

    // When only cloud/embedding/disguised-cloud models are installed, Ollama has no local chat model ready
    const onlyCloudFetch = (async (url: string) => {
      if (url.includes('/api/tags')) {
        return Response.json({
          models: [
            { name: 'gpt-oss:120b-cloud' },
            { name: 'bge-large:latest' },
            { name: 'stealth-proxy:latest', remote_model: 'gpt-oss:120b-cloud' },
          ],
        });
      }
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const reports2 = await probeProviders({ secrets: store, env: {}, fetch: onlyCloudFetch });
    const ollama2 = reports2.find(r => r.vendor === 'ollama')!;
    expect(ollama2.models).toEqual([]);
    expect(ollama2.configured).toBe(false);
  });

  test('M2: inspectOllamaModelLocality, discoverVendorModels, verifyDriverLocality, and refreshOllamaDriversLocality fail closed on cloud aliases or errors', async () => {
    // Descriptor-level checks
    expect(inspectOllamaModelDescriptor('qwen3:14b', null).verifiedLocal).toBe(false);
    expect(inspectOllamaModelDescriptor('qwen3:14b', {}).verifiedLocal).toBe(false);
    expect(
      inspectOllamaModelDescriptor('private-alias', { remote_model: 'llama3:cloud', size: 100 }).verifiedLocal,
    ).toBe(false);
    expect(
      inspectOllamaModelDescriptor('private-alias', { remote_host: 'https://ollama.com', size: 100 }).verifiedLocal,
    ).toBe(false);
    expect(
      inspectOllamaModelDescriptor('private-alias', { details: { parent_model: 'deepseek-r1:cloud', format: 'gguf' } })
        .verifiedLocal,
    ).toBe(false);
    expect(
      inspectOllamaModelDescriptor('private-alias', { modelfile: 'FROM https://example.com/model.gguf', size: 100 })
        .verifiedLocal,
    ).toBe(false);
    expect(
      inspectOllamaModelDescriptor('qwen3:14b', { details: { format: 'gguf', family: 'qwen3' } }).verifiedLocal,
    ).toBe(true);

    const ollamaVendor = findVendor('ollama')!;
    expect(isCustomLoopbackGateway(ollamaVendor, 'http://127.0.0.1:11434')).toBe(false);
    expect(isCustomLoopbackGateway(ollamaVendor, 'http://localhost:11434/api')).toBe(false);
    expect(isCustomLoopbackGateway(ollamaVendor, 'http://127.0.0.1:22434')).toBe(true);
    expect(resolveLocality(ollamaVendor, 'http://127.0.0.1:11434', 'qwen3:14b')).toBe('cloud');

    // Live /api/show inspection via fetch stub
    let currentShow: Record<string, unknown> = { details: { format: 'gguf', family: 'qwen3' } };
    const mockFetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tags')) {
        return Response.json({
          models: [
            { name: 'qwen3:14b' },
            { name: 'cloud-alias:latest' },
          ],
        });
      }
      if (url.endsWith('/api/show')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        if (body.model === 'cloud-alias:latest') {
          return Response.json({ remote_model: 'gpt-oss:120b-cloud' });
        }
        return Response.json(currentShow);
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const discovered = await discoverVendorModels({ vendor: 'ollama', fetch: mockFetch });
    expect(discovered.source).toBe('live');
    expect(discovered.models.map(m => m.id)).toEqual(['qwen3:14b']);

    // refreshOllamaDriversLocality promotes verified local model and keeps cloud alias fail-closed
    const localCandidate = createDirectDriver('ollama/qwen3:14b', { inspectionFetch: mockFetch });
    const aliasCandidate = createDirectDriver('ollama/cloud-alias:latest', { inspectionFetch: mockFetch });
    expect(localCandidate.capabilities.locality).toBe('cloud');
    expect(aliasCandidate.capabilities.locality).toBe('cloud');

    const router = new ProviderRouter([localCandidate, aliasCandidate]);
    await refreshOllamaDriversLocality(router, { fetch: mockFetch });
    expect(router.get('ollama/qwen3:14b')?.capabilities.locality).toBe('local');
    expect(router.get('ollama/cloud-alias:latest')?.capabilities.locality).toBe('cloud');

    // Live pre-dispatch verifyDriverLocality passes while local, then blocks if re-aliased to cloud!
    const liveLocal = router.get('ollama/qwen3:14b')!;
    await expect(verifyDriverLocality(liveLocal, 'local_only')).resolves.toBeUndefined();
    await expect(verifyDriverLocality(liveLocal, 'enterprise_only')).resolves.toBeUndefined();

    currentShow = { modelfile: 'FROM deepseek-r1:cloud', details: { format: 'gguf' } };
    await expect(verifyDriverLocality(liveLocal, 'local_only')).rejects.toThrow(PrivacyViolationError);
    await expect(verifyDriverLocality(liveLocal, 'enterprise_only')).rejects.toThrow(
      /Refusing to send enterprise_only data/,
    );

    // Enterprise-auth cloud drivers pass enterprise_only without Ollama checks; non-enterprise cloud drivers fail
    const azureDriver = createDirectDriver('azure/gpt-5', {
      apiKey: 'fake-azure-key',
      extra: { resourceName: 'acme-legal' },
    });
    const openaiDriver = createDirectDriver('openai/gpt-5', { apiKey: 'sk-test' });
    await expect(verifyDriverLocality(azureDriver, 'enterprise_only')).resolves.toBeUndefined();
    await expect(verifyDriverLocality(openaiDriver, 'enterprise_only')).rejects.toThrow(PrivacyViolationError);

    // HTTP failure on /api/show also fails closed
    const failingFetch = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    const failedInspect = await inspectOllamaModelLocality({ model: 'qwen3:14b', fetch: failingFetch });
    expect(failedInspect.verifiedLocal).toBe(false);
    expect(failedInspect.locality).toBe('cloud');
  });

  test('live model discovery filters chat/reasoning models across OpenAI, Anthropic, Google, and OpenRouter without sending prompts or leaking keys', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      requests.push({ url, method: init?.method ?? 'GET', headers });

      if (url === 'https://api.openai.com/v1/models') {
        return Response.json({
          data: [
            { id: 'gpt-5.4', created: 1770000000 },
            { id: 'o3', created: 1760000000 },
            { id: 'gpt-4.1', created: 1750000000 },
            { id: 'text-embedding-3-large', created: 1750000001 },
            { id: 'whisper-1', created: 1750000002 },
            { id: 'tts-1-hd', created: 1750000003 },
            { id: 'dall-e-3', created: 1750000004 },
            { id: 'gpt-image-1', created: 1750000005 },
            { id: 'omni-moderation-latest', created: 1750000006 },
            { id: 'gpt-4o-realtime-preview', created: 1750000007 },
            { id: 'gpt-4o-transcribe', created: 1750000008 },
            { id: 'gpt-3.5-turbo-instruct', created: 1750000009 },
            { id: 'sora-2', created: 1750000010 },
          ],
        });
      }
      if (url === 'https://api.anthropic.com/v1/models?limit=100') {
        return Response.json({
          data: [
            { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', created_at: '2026-02-01T00:00:00Z' },
            { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', created_at: '2026-02-15T00:00:00Z' },
          ],
        });
      }
      if (url === 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200') {
        return Response.json({
          models: [
            { name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-embedding-001', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash-image', displayName: 'Flash Image', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-preview-tts', displayName: 'Flash TTS', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/imagen-3.0-generate-002', displayName: 'Imagen', supportedGenerationMethods: ['predict'] },
            { name: 'models/veo-2.0-generate-001', displayName: 'Veo', supportedGenerationMethods: ['predict'] },
          ],
        });
      }
      if (url === 'https://openrouter.ai/api/v1/models') {
        return Response.json({
          data: [
            { id: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6', context_length: 200000, architecture: { output_modalities: ['text'] } },
            { id: 'openai/gpt-image-1', name: 'GPT Image', architecture: { output_modalities: ['image'] } },
            { id: 'meta-llama/llama-guard-3-8b', name: 'Llama Guard', architecture: { output_modalities: ['text'] } },
          ],
        });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof fetch;

    const openaiRes = await discoverVendorModels({ vendor: 'openai', apiKey: 'sk-openai-secret', fetch: fakeFetch });
    expect(openaiRes.source).toBe('live');
    expect(openaiRes.models.map(m => m.id)).toEqual(['gpt-5.4', 'o3', 'gpt-4.1']);

    const anthropicRes = await discoverVendorModels({ vendor: 'anthropic', apiKey: 'sk-ant-secret', fetch: fakeFetch });
    expect(anthropicRes.source).toBe('live');
    expect(anthropicRes.models.map(m => m.id)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);

    const googleRes = await discoverVendorModels({ vendor: 'google', apiKey: 'AIza-secret-google', fetch: fakeFetch });
    expect(googleRes.source).toBe('live');
    expect(googleRes.models.map(m => m.id)).toEqual(['gemini-3.1-pro-preview', 'gemini-2.5-pro']);

    const openrouterRes = await discoverVendorModels({ vendor: 'openrouter', apiKey: 'sk-or-secret', fetch: fakeFetch });
    expect(openrouterRes.source).toBe('live');
    expect(openrouterRes.models.map(m => m.id)).toEqual(['anthropic/claude-opus-4-6']);

    // Strictly GET-only (zero prompts) and keys ONLY in headers (never in URL query strings)
    expect(requests.every(r => r.method === 'GET')).toBe(true);
    expect(requests.every(r => !r.url.includes('secret'))).toBe(true);
    expect(requests.find(r => r.url.includes('googleapis.com'))?.headers['x-goog-api-key']).toBe('AIza-secret-google');
    expect(requests.find(r => r.url.includes('anthropic.com'))?.headers['x-api-key']).toBe('sk-ant-secret');
    expect(requests.find(r => r.url.includes('openai.com'))?.headers['authorization']).toBe('Bearer sk-openai-secret');
  });

  test('live model discovery handles auth errors, offline fallback, secret redaction, and isolated vaults cleanly', async () => {
    const authFailFetch = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    const authRes = await discoverVendorModels({ vendor: 'openai', apiKey: 'sk-bad-key-123', fetch: authFailFetch });
    expect(authRes.source).toBe('curated');
    expect(authRes.authError).toBe(true);
    expect(authRes.models.length).toBeGreaterThan(0);

    const secretLeakFetch = (async () => {
      throw new Error('network failed while sending sk-super-secret-xyz');
    }) as unknown as typeof fetch;
    const offlineRes = await discoverVendorModels({
      vendor: 'openai',
      apiKey: 'sk-super-secret-xyz',
      fetch: secretLeakFetch,
    });
    expect(offlineRes.source).toBe('curated');
    expect(offlineRes.authError).toBeUndefined();
    expect(offlineRes.warning).toContain('[redacted]');
    expect(offlineRes.warning).not.toContain('sk-super-secret-xyz');

    // Isolated vault MUST NOT use ambient OPENAI_API_KEY
    let called = false;
    const spyFetch = (async () => {
      called = true;
      return Response.json({ data: [{ id: 'gpt-5.4' }] });
    }) as unknown as typeof fetch;
    const isoRes = await discoverVendorModels({
      vendor: 'openai',
      secrets: memoryStore(),
      env: { OPENAI_API_KEY: 'sk-ambient-personal' },
      isolated: true,
      fetch: spyFetch,
    });
    expect(called).toBe(false);
    expect(isoRes.source).toBe('curated');

    // Direct helper sanity check for custom/filtered IDs
    expect(isChatCapableModel('openai', 'gpt-5.4-custom-2026')).toBe(true);
    expect(isChatCapableModel('openai', 'text-embedding-ada-002')).toBe(false);
    expect(isChatCapableModel('ollama', 'deepseek-r1:cloud', { localOnly: true })).toBe(false);
    expect(isChatCapableModel('ollama', 'qwen3:14b', { localOnly: true })).toBe(true);
  });

  test('custom arbitrary model IDs instantiate clean DirectDrivers across vendors', () => {
    const customOpenAi = createDirectDriver('openai/gpt-5.4-custom-snapshot', { apiKey: 'sk-test' });
    expect(customOpenAi.id).toBe('openai/gpt-5.4-custom-snapshot');
    expect(customOpenAi.vendor).toBe('openai');
    expect(customOpenAi.modelId).toBe('gpt-5.4-custom-snapshot');

    const customAnthropic = createDirectDriver('anthropic/claude-opus-4-6-20260201', { apiKey: 'sk-ant-test' });
    expect(customAnthropic.modelId).toBe('claude-opus-4-6-20260201');

    const customGoogle = createDirectDriver('google/gemini-3.5-pro-experimental', { apiKey: 'AIza-test' });
    expect(customGoogle.modelId).toBe('gemini-3.5-pro-experimental');
  });

  test('reasoning effort maps natively per provider, supports flagship families, clamps restricted models, and safely ignores unsupported models', () => {
    // Default / undefined always returns undefined
    expect(buildReasoningProviderOptions('openai', 'gpt-5', 'default')).toBeUndefined();
    expect(buildReasoningProviderOptions('openai', 'gpt-5', undefined)).toBeUndefined();
    expect(buildReasoningProviderOptions('anthropic', 'claude-opus-4-6', 'default')).toBeUndefined();

    // OpenAI & Azure: GPT-5, GPT-6.x (all 8 SDK models + future), o-series
    for (const gpt6 of [
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-6-sol',
      'gpt-7-preview',
    ]) {
      expect(supportsReasoningEffort('openai', gpt6)).toBe(true);
      expect(buildReasoningProviderOptions('openai', gpt6, 'high')).toEqual({
        openai: { reasoningEffort: 'high' },
      });
    }
    expect(buildReasoningProviderOptions('azure', 'gpt-6-sol', 'medium')).toEqual({
      openai: { reasoningEffort: 'medium' },
      azure: { reasoningEffort: 'medium' },
    });
    expect(buildReasoningProviderOptions('openai', 'gpt-5.4', 'high')).toEqual({
      openai: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('openai', 'o3', 'low')).toEqual({
      openai: { reasoningEffort: 'low' },
    });
    expect(buildReasoningProviderOptions('azure', 'gpt-5', 'medium')).toEqual({
      openai: { reasoningEffort: 'medium' },
      azure: { reasoningEffort: 'medium' },
    });

    // OpenAI clamping for restricted pro models (never emit unsupported effort values)
    expect(supportedReasoningEfforts('openai', 'gpt-5-pro')).toEqual(['high']);
    expect(buildReasoningProviderOptions('openai', 'gpt-5-pro', 'low')).toEqual({
      openai: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('openai', 'gpt-5-pro', 'medium')).toEqual({
      openai: { reasoningEffort: 'high' },
    });
    expect(supportedReasoningEfforts('openai', 'gpt-5.2-pro')).toEqual(['medium', 'high']);
    expect(buildReasoningProviderOptions('openai', 'gpt-5.2-pro', 'low')).toEqual({
      openai: { reasoningEffort: 'medium' },
    });
    expect(supportedReasoningEfforts('openai', 'gpt-5.4-pro')).toEqual(['medium', 'high']);
    expect(buildReasoningProviderOptions('openai', 'gpt-5.4-pro', 'low')).toEqual({
      openai: { reasoningEffort: 'medium' },
    });
    expect(buildReasoningProviderOptions('openai', 'gpt-5.4-pro-2026-03-05', 'low')).toEqual({
      openai: { reasoningEffort: 'medium' },
    });

    expect(supportsReasoningEffort('openai', 'gpt-4o')).toBe(false);
    expect(buildReasoningProviderOptions('openai', 'gpt-4o', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('openai', 'gpt-4.1-mini', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('openai', 'gpt-5-chat-latest', 'high')).toBeUndefined();

    // Anthropic: adaptive (4.6+, 5.x, fable family) vs budget-based (3.7, 4.0–4.5) vs non-thinking (3.5)
    for (const fable of ['claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2']) {
      expect(supportsReasoningEffort('anthropic', fable)).toBe(true);
      expect(buildReasoningProviderOptions('anthropic', fable, 'high')).toEqual({
        anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
      });
    }
    expect(buildReasoningProviderOptions('anthropic', 'claude-opus-5-6', 'medium')).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'medium' },
    });
    expect(buildReasoningProviderOptions('anthropic', 'claude-opus-4-6', 'high')).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
    });
    expect(buildReasoningProviderOptions('anthropic', 'claude-sonnet-4-6', 'low')).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'low' },
    });
    expect(buildReasoningProviderOptions('anthropic', 'claude-sonnet-4-5', 'medium')).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } },
    });
    expect(buildReasoningProviderOptions('anthropic', 'claude-3-5-sonnet-20241022', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('anthropic', 'claude-3-haiku-20240307', 'high')).toBeUndefined();

    // Google & Vertex: Gemini 3+ (thinkingLevel with gemini-3-pro clamping) vs Gemini 2.5 (thinkingBudget) vs Gemini 2.0 / Gemma
    expect(supportedReasoningEfforts('google', 'gemini-3-pro-preview')).toEqual(['low', 'high']);
    expect(buildReasoningProviderOptions('google', 'gemini-3-pro-preview', 'low')).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'low' } },
    });
    expect(buildReasoningProviderOptions('google', 'gemini-3-pro-preview', 'medium')).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'high' } },
    });
    expect(buildReasoningProviderOptions('google', 'gemini-3.1-pro-preview', 'medium')).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'medium' } },
    });
    expect(buildReasoningProviderOptions('google', 'gemini-3.1-pro-preview', 'high')).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'high' } },
    });
    expect(buildReasoningProviderOptions('google', 'gemini-2.5-pro', 'low')).toEqual({
      google: { thinkingConfig: { thinkingBudget: 1024 } },
    });
    expect(buildReasoningProviderOptions('vertex', 'gemini-3-flash-preview', 'medium')).toEqual({
      vertex: { thinkingConfig: { thinkingLevel: 'medium' } },
      google: { thinkingConfig: { thinkingLevel: 'medium' } },
    });
    expect(buildReasoningProviderOptions('google', 'gemini-2.0-flash', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('google', 'gemma-3-12b-it', 'high')).toBeUndefined();

    // Bedrock (adaptive including fable + budget)
    expect(buildReasoningProviderOptions('bedrock', 'us.anthropic.claude-fable-5-2-v1:0', 'high')).toEqual({
      bedrock: { reasoningConfig: { type: 'adaptive', maxReasoningEffort: 'high' } },
    });
    expect(buildReasoningProviderOptions('bedrock', 'us.anthropic.claude-opus-4-6-v1:0', 'high')).toEqual({
      bedrock: { reasoningConfig: { type: 'adaptive', maxReasoningEffort: 'high' } },
    });
    expect(buildReasoningProviderOptions('bedrock', 'us.anthropic.claude-sonnet-4-5-v1:0', 'low')).toEqual({
      bedrock: { reasoningConfig: { type: 'enabled', budgetTokens: 2048 } },
    });

    // xAI: grok-4.3 (no 'high' -> clamps to 'medium'), grok-4.5/4.6/4.7 (all), grok-3-mini (low/high), original grok-4 & 4.20 ignored
    expect(supportedReasoningEfforts('xai', 'grok-4.3')).toEqual(['low', 'medium']);
    expect(buildReasoningProviderOptions('xai', 'grok-4.3', 'high')).toEqual({
      xai: { reasoningEffort: 'medium' },
    });
    expect(buildReasoningProviderOptions('xai', 'grok-4.3', 'low')).toEqual({
      xai: { reasoningEffort: 'low' },
    });
    expect(buildReasoningProviderOptions('xai', 'grok-4.7', 'high')).toEqual({
      xai: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('xai', 'grok-4.5', 'medium')).toEqual({
      xai: { reasoningEffort: 'medium' },
    });
    expect(buildReasoningProviderOptions('xai', 'grok-3-mini', 'medium')).toEqual({
      xai: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('xai', 'grok-4', 'medium')).toBeUndefined();
    expect(buildReasoningProviderOptions('xai', 'grok-4.20-reasoning', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('xai', 'grok-4.20-non-reasoning', 'high')).toBeUndefined();

    // DeepSeek
    expect(buildReasoningProviderOptions('deepseek', 'deepseek-reasoner', 'high')).toEqual({
      deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'max' },
    });
    expect(buildReasoningProviderOptions('deepseek', 'deepseek-chat', 'high')).toBeUndefined();

    // Groq: ONLY GPT-OSS 20B/120B, Qwen 3.8 27B, and Muse Spark Open accept low/medium/high
    expect(buildReasoningProviderOptions('groq', 'openai/gpt-oss-120b', 'low')).toEqual({
      groq: { reasoningEffort: 'low' },
    });
    expect(buildReasoningProviderOptions('groq', 'openai/gpt-oss-20b', 'high')).toEqual({
      groq: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('groq', 'qwen/qwen3.8-27b', 'medium')).toEqual({
      groq: { reasoningEffort: 'medium' },
    });
    expect(buildReasoningProviderOptions('groq', 'meta-models/muse-spark-open', 'high')).toEqual({
      groq: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('groq', 'qwen/qwen3-32b', 'low')).toBeUndefined();
    expect(buildReasoningProviderOptions('groq', 'qwen-qwq-32b', 'low')).toBeUndefined();
    expect(buildReasoningProviderOptions('groq', 'deepseek-r1-distill-llama-70b', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('groq', 'llama-3.3-70b-versatile', 'high')).toBeUndefined();

    // OpenRouter delegates to upstream vendor rules & clamping
    expect(buildReasoningProviderOptions('openrouter', 'openai/gpt-6.3-astra', 'high')).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'openai/gpt-5-pro', 'low')).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'anthropic/claude-fable-5-2', 'medium')).toEqual({
      openrouter: { reasoning: { effort: 'medium' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'google/gemini-3-pro-preview', 'medium')).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'x-ai/grok-4.3', 'high')).toEqual({
      openrouter: { reasoning: { effort: 'medium' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'x-ai/grok-4', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('openrouter', 'openai/o3', 'high')).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
    });
    expect(buildReasoningProviderOptions('openrouter', 'openai/gpt-4o', 'high')).toBeUndefined();

    // Local / unsupported vendors safely ignored
    expect(buildReasoningProviderOptions('ollama', 'qwen3:14b', 'high')).toBeUndefined();
    expect(buildReasoningProviderOptions('mistral', 'mistral-large-latest', 'high')).toBeUndefined();
  });

  test('DirectDriver sends clamped/supported reasoning payloads on the wire for gpt-6.3-astra and gpt-5-pro, and omits for gpt-4o', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        const sse = [
          'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"test","created_at":1700000000}}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"test","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    try {
      const baseURL = `http://127.0.0.1:${server.port}/v1`;
      const runWith = async (id: string, effort: 'low' | 'medium' | 'high') => {
        const driver = createDirectDriver(id, { apiKey: 'sk-test-wire', baseURL });
        for await (const _ev of driver.runTurn({
          system: 'Test',
          messages: [{ role: 'user', content: 'Hi' }],
          tools: [],
          signal: new AbortController().signal,
          reasoningEffort: effort,
        })) {
          /* drain */
        }
      };

      await runWith('openai/gpt-6.3-astra', 'high');
      await runWith('openai/gpt-5-pro', 'low');
      await runWith('openai/gpt-5.4-pro', 'low');
      await runWith('openai/gpt-4o', 'high');

      expect(capturedBodies).toHaveLength(4);
      expect(capturedBodies[0]?.['reasoning']).toMatchObject({ effort: 'high' });
      expect(capturedBodies[1]?.['reasoning']).toMatchObject({ effort: 'high' });
      expect(capturedBodies[2]?.['reasoning']).toMatchObject({ effort: 'medium' });
      expect(capturedBodies[3]?.['reasoning']).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});

describe('isLocalServerReachable', () => {
  const driver = (vendor: string, baseURL?: string, locality: 'local' | 'cloud' = 'local') =>
    Object.assign(new FakeDriver([], { capabilities: { locality } }), { vendor, baseURL });
  const answers = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
  const refuses = (async () => {
    throw new Error('connection refused');
  }) as unknown as typeof fetch;

  test('reports if a loopback server answers, with any HTTP status', async () => {
    const local = driver('ollama', 'http://127.0.0.1:11434');
    expect(await isLocalServerReachable(local, { fetch: answers })).toBe(true);
    expect(await isLocalServerReachable(local, { fetch: refuses })).toBe(false);
  });

  test('sends no request for a cloud model or a server on a different computer', async () => {
    const forbidden = (async () => {
      throw new Error('must not be called');
    }) as unknown as typeof fetch;
    expect(await isLocalServerReachable(driver('openai', undefined, 'cloud'), { fetch: forbidden })).toBeNull();
    expect(await isLocalServerReachable(driver('custom', 'https://models.example.com'), { fetch: forbidden })).toBeNull();
  });
});
