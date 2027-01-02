import {
  isLoopbackURL,
  type LiveModelsResult,
  type VendorModel,
} from '@counsel-os/contracts';
import { readKey, redact, type SecretStore } from '@counsel-os/platform';
import {
  createLoopbackNoProxyFetch,
  findVendor,
  inspectOllamaModelLocality,
  isOllamaCloudModel,
  normalizeOllamaBaseURL,
  validateProviderBaseURL,
  type OllamaModelDescriptor,
} from './catalog';

export interface DiscoverModelsOptions {
  vendor: string;
  apiKey?: string;
  baseURL?: string;
  secrets?: SecretStore;
  env?: NodeJS.ProcessEnv;
  isolated?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface ModelFilterMeta {
  supportedGenerationMethods?: readonly string[];
  outputModalities?: readonly string[];
  localOnly?: boolean;
}

const EMBEDDING_RE =
  /(?:^|[-_/:.])(embed|embedding|embeddings|minilm|bge|e5|rerank|reranker|nomic-embed|mxbai-embed)(?:$|[-_/:.])/i;
const AUDIO_SPEECH_RE =
  /(?:^|[-_/:.])(whisper|tts|transcribe|transcription|audio|speech|realtime|voxtral|playai|chirp|lyria)(?:$|[-_/:.])/i;
const IMAGE_VIDEO_RE =
  /(?:^|[-_/:.])(dall-e|gpt-image|chatgpt-image|imagen|veo|sora|flux|stable-diffusion|sdxl|image-generation|image-preview|image|nano-banana)(?:$|[-_/:.])/i;
const MODERATION_LEGACY_RE =
  /(?:^|[-_/:.])(moderation|omni-moderation|llama-guard|prompt-guard|shieldgemma|aqa|babbage|davinci|curie|ada|robotics|computer-use)(?:$|[-_/:.])/i;
const OPENAI_LEGACY_NON_CHAT_RE = /^(?:text-|code-|gpt-3\.5-turbo-instruct|davinci|babbage|curie|ada)/i;
const OPENAI_ALLOWED_PREFIX_RE = /^(?:gpt-|o[134](?:$|[-.])|chatgpt-|codex-|ft:(?:gpt-|o[134]|chatgpt-))/i;

/**
 * Filters a provider's `/models` catalog down to chat / reasoning-capable models,
 * excluding embeddings, audio/speech/transcription, image/video generation,
 * moderation/guardrail, and legacy non-chat completion endpoints.
 */
export function isChatCapableModel(vendor: string, rawId: string, meta: ModelFilterMeta = {}): boolean {
  const id = rawId.trim();
  if (!id) return false;
  const lower = id.toLowerCase();

  if (vendor === 'ollama' && meta.localOnly && isOllamaCloudModel(lower)) {
    return false;
  }
  if (EMBEDDING_RE.test(lower)) return false;
  if (AUDIO_SPEECH_RE.test(lower)) return false;
  if (IMAGE_VIDEO_RE.test(lower)) return false;
  if (MODERATION_LEGACY_RE.test(lower)) return false;

  if (vendor === 'openai') {
    if (OPENAI_LEGACY_NON_CHAT_RE.test(lower)) return false;
    if (!OPENAI_ALLOWED_PREFIX_RE.test(lower)) return false;
  }

  if (vendor === 'google') {
    if (meta.supportedGenerationMethods && meta.supportedGenerationMethods.length > 0) {
      if (!meta.supportedGenerationMethods.includes('generateContent')) return false;
    }
    if (lower.includes('learnlm') || lower.includes('deep-research')) return false;
  }

  if (vendor === 'openrouter') {
    if (meta.outputModalities && meta.outputModalities.length > 0) {
      if (!meta.outputModalities.includes('text')) return false;
    }
  }

  return true;
}

function dedupeModels(models: VendorModel[]): VendorModel[] {
  const seen = new Set<string>();
  const out: VendorModel[] = [];
  for (const m of models) {
    const id = m.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      ...(m.label && m.label.trim() ? { label: m.label.trim() } : { label: id }),
      ...(m.contextTokens && m.contextTokens > 0 ? { contextTokens: m.contextTokens } : {}),
    });
  }
  return out;
}

function safeErrorText(err: unknown, secret: string | undefined): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redact(raw, secret);
}

/**
 * Queries a provider's official `/models` (or Ollama `/api/tags`) endpoint using
 * read-only GET requests (zero prompts sent, credentials sent strictly via headers,
 * never query params) and filters results to chat/reasoning-capable models.
 *
 * Always falls back cleanly to curated suggestions if offline, restricted, or
 * unsupported by the vendor's control plane.
 */
export async function discoverVendorModels(opts: DiscoverModelsOptions): Promise<LiveModelsResult> {
  const vendor = findVendor(opts.vendor);
  if (!vendor) {
    return {
      vendor: opts.vendor,
      models: [],
      source: 'curated',
      warning: `Unknown provider "${opts.vendor}".`,
    };
  }

  const effectiveBaseURL = opts.baseURL?.trim() || vendor.defaultBaseURL;
  if (effectiveBaseURL) {
    validateProviderBaseURL(effectiveBaseURL);
  }

  const env = opts.env ?? process.env;
  const isolated = Boolean(opts.isolated);
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const customEndpoint =
    opts.baseURL !== undefined &&
    opts.baseURL.trim() !== '' &&
    opts.baseURL.trim().replace(/\/+$/, '') !== (vendor.defaultBaseURL ?? '').trim().replace(/\/+$/, '');

  const storedKey = readKey(opts.secrets, vendor.prefix, { baseURL: opts.baseURL }) ?? undefined;
  const envKey = !isolated && !customEndpoint && vendor.keyEnv ? env[vendor.keyEnv]?.trim() || undefined : undefined;
  const apiKey = opts.apiKey?.trim() || storedKey || envKey;

  const fallback = (warning: string, authError?: boolean): LiveModelsResult => ({
    vendor: vendor.prefix,
    models: vendor.curatedModels,
    source: 'curated',
    warning,
    ...(authError ? { authError: true } : {}),
  });

  if (vendor.prefix === 'azure' || vendor.prefix === 'bedrock' || vendor.prefix === 'vertex') {
    return fallback(
      `Live model listing is not available for ${vendor.name}; select a model or enter your deployment/model ID directly.`,
    );
  }

  const selectFetch = (url: string): typeof fetch => {
    if (opts.fetch) return opts.fetch;
    return isLoopbackURL(url) ? createLoopbackNoProxyFetch() : fetch;
  };

  const signal = AbortSignal.timeout(timeoutMs);

  try {
    if (vendor.prefix === 'ollama') {
      const rawHost = opts.baseURL?.trim() || env['OLLAMA_HOST'] || vendor.defaultBaseURL || 'http://127.0.0.1:11434';
      const base = normalizeOllamaBaseURL(rawHost.startsWith('http') ? rawHost : `http://${rawHost}`);
      validateProviderBaseURL(base);
      const localOnly = isLoopbackURL(base);
      const ollamaFetch = selectFetch(base);
      const res = await ollamaFetch(`${base}/api/tags`, {
        method: 'GET',
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (!res.ok) {
        return fallback(`Ollama returned HTTP ${res.status}. Is Ollama running?`);
      }
      const body = (await res.json()) as { models?: OllamaModelDescriptor[] };
      const candidates = (body.models ?? []).filter(m => {
        const id = (m.name ?? m.model ?? '').trim();
        if (!isChatCapableModel('ollama', id, { localOnly })) return false;
        if (localOnly) {
          if (typeof m.remote_model === 'string' && m.remote_model.trim().length > 0) return false;
          if (typeof m.remote_host === 'string' && m.remote_host.trim().length > 0) return false;
          if (m.details?.parent_model && isOllamaCloudModel(m.details.parent_model)) return false;
        }
        return true;
      });
      const verifiedIds = localOnly
        ? (
            await Promise.all(
              candidates.map(async m => {
                const id = (m.name ?? m.model ?? '').trim();
                const inspection = await inspectOllamaModelLocality({
                  model: id,
                  baseURL: base,
                  fetch: ollamaFetch,
                  timeoutMs: Math.min(timeoutMs, 2_000),
                });
                return inspection.verifiedLocal ? id : null;
              }),
            )
          ).filter((id): id is string => id !== null)
        : candidates.map(m => (m.name ?? m.model ?? '').trim()).filter(Boolean);

      const models = dedupeModels(verifiedIds.map(id => ({ id, label: id })));
      if (models.length === 0) {
        return {
          vendor: vendor.prefix,
          models: [],
          source: 'live',
          warning: localOnly
            ? 'Ollama is running, but no verified local chat models are installed yet.'
            : 'Ollama returned no chat models.',
        };
      }
      return { vendor: vendor.prefix, models, source: 'live' };
    }

    if (vendor.prefix === 'lmstudio') {
      const base = (effectiveBaseURL ?? 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
      const res = await selectFetch(base)(`${base}/models`, {
        method: 'GET',
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (!res.ok) {
        return fallback(`LM Studio returned HTTP ${res.status}.`);
      }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = dedupeModels(
        (body.data ?? [])
          .map(m => m.id ?? '')
          .filter(id => isChatCapableModel('lmstudio', id))
          .map(id => ({ id, label: id })),
      );
      return {
        vendor: vendor.prefix,
        models,
        source: 'live',
        ...(models.length === 0 ? { warning: 'LM Studio is running, but no chat models are loaded.' } : {}),
      };
    }

    if (vendor.prefix === 'openai-compatible') {
      if (!effectiveBaseURL) {
        return fallback('Enter a base URL to query models from an OpenAI-compatible server, or type a custom model ID.');
      }
      const base = effectiveBaseURL.replace(/\/+$/, '');
      const headers: Record<string, string> = {};
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const res = await selectFetch(base)(`${base}/models`, {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (res.status === 401 || res.status === 403) {
        return fallback('Server rejected this API key. Check your key or enter a model ID manually.', true);
      }
      if (!res.ok) {
        return fallback(`Server returned HTTP ${res.status} on /models; enter your model ID manually.`);
      }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = dedupeModels(
        (body.data ?? [])
          .map(m => m.id ?? '')
          .filter(id => isChatCapableModel('openai-compatible', id))
          .map(id => ({ id, label: id })),
      );
      if (models.length === 0) {
        return fallback('No chat models returned by /models; enter your custom model ID directly.');
      }
      return { vendor: vendor.prefix, models, source: 'live' };
    }

    if (vendor.prefix === 'anthropic') {
      if (!apiKey) {
        return fallback('Enter your Anthropic API key to load live models, or type a custom model ID.');
      }
      const rawBase = (effectiveBaseURL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
      const modelsUrl = rawBase.endsWith('/v1') ? `${rawBase}/models?limit=100` : `${rawBase}/v1/models?limit=100`;
      const res = await selectFetch(modelsUrl)(modelsUrl, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (res.status === 401 || res.status === 403) {
        return fallback('Anthropic rejected this API key. Check that you copied the full key.', true);
      }
      if (!res.ok) {
        return fallback(`Anthropic returned HTTP ${res.status}; showing fallback models.`);
      }
      const body = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string; created_at?: string }>;
      };
      const sorted = [...(body.data ?? [])].sort((a, b) =>
        (b.created_at ?? '').localeCompare(a.created_at ?? ''),
      );
      const models = dedupeModels(
        sorted
          .filter(m => typeof m.id === 'string' && isChatCapableModel('anthropic', m.id))
          .map(m => ({ id: m.id!, label: m.display_name || m.id! })),
      );
      if (models.length === 0) {
        return fallback('Anthropic returned no chat models; showing fallback models.');
      }
      return { vendor: vendor.prefix, models, source: 'live' };
    }

    if (vendor.prefix === 'google') {
      if (!apiKey) {
        return fallback('Enter your Google Gemini API key to load live models, or type a custom model ID.');
      }
      const base = (effectiveBaseURL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const url = `${base}/models?pageSize=200`;
      const res = await selectFetch(url)(url, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return fallback('Google Gemini rejected this API key. Check that you copied the full key.', true);
      }
      if (!res.ok) {
        return fallback(`Google Gemini returned HTTP ${res.status}; showing fallback models.`);
      }
      const body = (await res.json()) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          supportedGenerationMethods?: string[];
          inputTokenLimit?: number;
        }>;
      };
      const models = dedupeModels(
        (body.models ?? [])
          .map(m => ({
            id: (m.name ?? '').replace(/^models\//, ''),
            label: m.displayName || (m.name ?? '').replace(/^models\//, ''),
            supportedGenerationMethods: m.supportedGenerationMethods,
            contextTokens: typeof m.inputTokenLimit === 'number' && m.inputTokenLimit > 0 ? m.inputTokenLimit : undefined,
          }))
          .filter(m =>
            isChatCapableModel('google', m.id, {
              supportedGenerationMethods: m.supportedGenerationMethods,
            }),
          )
          .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))
          .map(m => ({
            id: m.id,
            label: m.label,
            ...(m.contextTokens ? { contextTokens: m.contextTokens } : {}),
          })),
      );
      if (models.length === 0) {
        return fallback('Google Gemini returned no chat models; showing fallback models.');
      }
      return { vendor: vendor.prefix, models, source: 'live' };
    }

    if (vendor.prefix === 'openrouter') {
      const base = (effectiveBaseURL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
      const headers: Record<string, string> = {};
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const res = await selectFetch(base)(`${base}/models`, {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
      if (res.status === 401 || res.status === 403) {
        return fallback('OpenRouter rejected this API key. Check that you copied the full key.', true);
      }
      if (!res.ok) {
        return fallback(`OpenRouter returned HTTP ${res.status}; showing fallback models.`);
      }
      const body = (await res.json()) as {
        data?: Array<{
          id?: string;
          name?: string;
          context_length?: number;
          architecture?: { output_modalities?: string[] };
        }>;
      };
      const models = dedupeModels(
        (body.data ?? [])
          .filter(
            m =>
              typeof m.id === 'string' &&
              isChatCapableModel('openrouter', m.id, {
                outputModalities: m.architecture?.output_modalities,
              }),
          )
          .map(m => ({
            id: m.id!,
            label: m.name || m.id!,
            ...(typeof m.context_length === 'number' && m.context_length > 0
              ? { contextTokens: Math.floor(m.context_length) }
              : {}),
          })),
      );
      if (models.length === 0) {
        return fallback('OpenRouter returned no chat models; showing fallback models.');
      }
      return { vendor: vendor.prefix, models, source: 'live' };
    }

    // OpenAI and OpenAI-compatible hosted vendors (openai, mistral, groq, xai, deepseek)
    const defaultBases: Record<string, string> = {
      openai: 'https://api.openai.com/v1',
      mistral: 'https://api.mistral.ai/v1',
      groq: 'https://api.groq.com/openai/v1',
      xai: 'https://api.x.ai/v1',
      deepseek: 'https://api.deepseek.com/v1',
    };
    const base = (effectiveBaseURL ?? defaultBases[vendor.prefix] ?? '').replace(/\/+$/, '');
    if (!base) {
      return fallback(`Live model listing is not configured for ${vendor.name}; enter a model ID manually.`);
    }
    if (!apiKey) {
      return fallback(`Enter your ${vendor.name} API key to load live models, or type a custom model ID.`);
    }

    const res = await selectFetch(base)(`${base}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
      redirect: 'error',
      credentials: 'omit',
    });
    if (res.status === 401 || res.status === 403) {
      return fallback(`${vendor.name} rejected this API key. Check that you copied the full key.`, true);
    }
    if (!res.ok) {
      return fallback(`${vendor.name} returned HTTP ${res.status}; showing fallback models.`);
    }
    const body = (await res.json()) as { data?: Array<{ id?: string; created?: number }> };
    const sorted = [...(body.data ?? [])].sort((a, b) => {
      const ca = typeof a.created === 'number' ? a.created : 0;
      const cb = typeof b.created === 'number' ? b.created : 0;
      if (cb !== ca) return cb - ca;
      return (a.id ?? '').localeCompare(b.id ?? '');
    });
    const models = dedupeModels(
      sorted
        .filter(m => typeof m.id === 'string' && isChatCapableModel(vendor.prefix, m.id))
        .map(m => ({ id: m.id!, label: m.id! })),
    );
    if (models.length === 0) {
      return fallback(`${vendor.name} returned no chat models; showing fallback models.`);
    }
    return { vendor: vendor.prefix, models, source: 'live' };
  } catch (err) {
    return fallback(
      `Could not load live models from ${vendor.name} (${safeErrorText(err, apiKey)}); pick a fallback model or enter a custom model ID.`,
    );
  }
}
