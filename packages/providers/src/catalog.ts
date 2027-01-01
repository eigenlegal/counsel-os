import { connect as netConnect } from 'node:net';
import { request as httpRequest } from 'node:http';
import type { LanguageModel } from 'ai';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createAzure } from '@ai-sdk/azure';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createGroq } from '@ai-sdk/groq';
import { createMistral } from '@ai-sdk/mistral';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createXai } from '@ai-sdk/xai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createOllama } from 'ai-sdk-ollama';
import {
  isAllowedBaseURL,
  isLoopbackURL,
  prefixOf,
  type AuthKind,
  type Locality,
  type ProviderCapabilities,
  type VendorGroup,
  type VendorHandles,
  type VendorModel,
} from '@counsel-os/contracts';

export interface MakeModelOptions {
  model: string;
  apiKey?: string;
  baseURL?: string;
  extra?: Record<string, string>;
  secrets?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  isolated?: boolean;
}

/**
 * Parses and validates vault-scoped Google Cloud service account / authorized-user
 * credentials JSON for Google Vertex AI so isolated vaults never fall back to
 * `GOOGLE_APPLICATION_CREDENTIALS` or `~/.config/gcloud/application_default_credentials.json`.
 */
export function parseVertexCredentialsJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Google Vertex AI credentialsJson must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Google Vertex AI credentialsJson must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const hasServiceAccount =
    typeof obj['client_email'] === 'string' &&
    obj['client_email'].trim().length > 0 &&
    typeof obj['private_key'] === 'string' &&
    obj['private_key'].trim().length > 0;
  const hasAuthorizedUser =
    obj['type'] === 'authorized_user' &&
    typeof obj['client_id'] === 'string' &&
    obj['client_id'].trim().length > 0 &&
    typeof obj['client_secret'] === 'string' &&
    obj['client_secret'].trim().length > 0 &&
    typeof obj['refresh_token'] === 'string' &&
    obj['refresh_token'].trim().length > 0;
  const hasExternalAccount = obj['type'] === 'external_account';
  if (!hasServiceAccount && !hasAuthorizedUser && !hasExternalAccount) {
    throw new Error(
      'Google Vertex AI credentialsJson must be a service account JSON (client_email + private_key) or authorized_user / external_account credentials.',
    );
  }
  return obj;
}

export interface VendorDefinition {
  prefix: string;
  name: string;
  group: VendorGroup;
  auth: AuthKind;
  locality: Locality | 'by-baseURL';
  handles: VendorHandles | null;
  keyEnv?: string;
  defaultBaseURL?: string;
  curatedModels: VendorModel[];
  capabilities: Omit<ProviderCapabilities, 'auth' | 'locality'>;
  make: (opts: MakeModelOptions) => LanguageModel;
}

/**
 * Direct TCP fetch for loopback HTTP servers (Ollama, LM Studio, local vLLM)
 * that NEVER consults ambient HTTP_PROXY / HTTPS_PROXY environment variables,
 * ensuring `local_only` prompts can never leak off the machine via a proxy.
 */
export function createLoopbackNoProxyFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : null;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.protocol !== 'http:' || !isLoopbackURL(url.href)) {
      return fetch(input, init);
    }
    const method = init?.method ?? req?.method ?? 'GET';
    const headers: Record<string, string> = {};
    const srcHeaders = new Headers(init?.headers ?? req?.headers);
    srcHeaders.forEach((v, k) => {
      headers[k] = v;
    });
    const rawBody =
      init?.body !== undefined
        ? init.body
        : req && method !== 'GET' && method !== 'HEAD'
          ? await req.arrayBuffer()
          : undefined;
    let bodyBuf: Buffer | undefined;
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody === 'string') bodyBuf = Buffer.from(rawBody, 'utf8');
      else if (rawBody instanceof ArrayBuffer) bodyBuf = Buffer.from(rawBody);
      else if (ArrayBuffer.isView(rawBody)) bodyBuf = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
      else if (rawBody instanceof ReadableStream) bodyBuf = Buffer.from(await new Response(rawBody).arrayBuffer());
      else bodyBuf = Buffer.from(String(rawBody), 'utf8');
    }
    if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.byteLength);
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port ? Number(url.port) : 80;

    return new Promise<Response>((resolve, reject) => {
      const httpReq = httpRequest(
        {
          host,
          port,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent: false,
          signal: init?.signal ?? req?.signal,
          createConnection: () => netConnect({ host, port }),
        },
        res => {
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (v !== undefined) {
              respHeaders.set(k, v);
            }
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on('data', chunk => controller.enqueue(new Uint8Array(chunk)));
              res.on('end', () => controller.close());
              res.on('error', err => controller.error(err));
            },
            cancel() {
              res.destroy();
            },
          });
          resolve(new Response(stream, { status: res.statusCode ?? 200, statusText: res.statusMessage, headers: respHeaders }));
        },
      );
      httpReq.on('error', reject);
      if (bodyBuf) httpReq.write(bodyBuf);
      httpReq.end();
    });
  }) as typeof fetch;
}

const LOOPBACK_FETCH = createLoopbackNoProxyFetch();

export function normalizeOllamaBaseURL(raw?: string): string {
  const base = (raw && raw.trim() !== '' ? raw.trim() : 'http://127.0.0.1:11434').replace(/\/+$/, '');
  return base.endsWith('/api') ? base.slice(0, -4) : base;
}

/** Ollama forwards `-cloud` / `:cloud` tagged models to Ollama cloud servers. */
export function isOllamaCloudModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.endsWith('-cloud') || lower.endsWith(':cloud') || lower.includes('-cloud:');
}
const CLOUD_CAPS = { tools: true, caching: true, thinking: true, vision: true, webSearch: false, contextTokens: 200_000 };
const LOCAL_CAPS = { tools: true, caching: false, thinking: false, vision: false, webSearch: false, contextTokens: 32_768 };

export const VENDOR_CATALOG: readonly VendorDefinition[] = [
  {
    prefix: 'openai',
    name: 'OpenAI',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'OpenAI', termsUrl: 'https://openai.com/policies/api-data-usage-policies' },
    keyEnv: 'OPENAI_API_KEY',
    curatedModels: [
      { id: 'gpt-5', label: 'GPT-5', contextTokens: 400_000 },
      { id: 'gpt-5-mini', label: 'GPT-5 mini', contextTokens: 400_000 },
      { id: 'o3', label: 'o3', contextTokens: 200_000 },
    ],
    capabilities: { ...CLOUD_CAPS, webSearch: true, contextTokens: 400_000 },
    make: ({ model, apiKey, baseURL, env, isolated }) =>
      createOpenAI({
        apiKey,
        baseURL: baseURL ?? (isolated ? 'https://api.openai.com/v1' : env?.['OPENAI_BASE_URL']?.trim() || undefined),
      })(model),
  },
  {
    prefix: 'anthropic',
    name: 'Anthropic',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'Anthropic', termsUrl: 'https://www.anthropic.com/legal/commercial-terms' },
    keyEnv: 'ANTHROPIC_API_KEY',
    curatedModels: [
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', contextTokens: 200_000 },
      { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', contextTokens: 200_000 },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextTokens: 200_000 },
    ],
    capabilities: { ...CLOUD_CAPS, webSearch: true },
    make: ({ model, apiKey, baseURL, env, isolated }) =>
      createAnthropic({
        apiKey,
        baseURL:
          baseURL ?? (isolated ? 'https://api.anthropic.com/v1' : env?.['ANTHROPIC_BASE_URL']?.trim() || undefined),
      })(model),
  },
  {
    prefix: 'google',
    name: 'Google Gemini',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'Google', termsUrl: 'https://ai.google.dev/gemini-api/terms' },
    keyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY',
    curatedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextTokens: 1_000_000 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextTokens: 1_000_000 },
    ],
    capabilities: { ...CLOUD_CAPS, webSearch: true, contextTokens: 1_000_000 },
    make: ({ model, apiKey, baseURL }) => createGoogleGenerativeAI({ apiKey, baseURL })(model),
  },
  {
    prefix: 'openrouter',
    name: 'OpenRouter',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'OpenRouter', termsUrl: 'https://openrouter.ai/terms' },
    keyEnv: 'OPENROUTER_API_KEY',
    curatedModels: [
      { id: 'openai/gpt-5', label: 'OpenAI GPT-5' },
      { id: 'anthropic/claude-sonnet-4.5', label: 'Anthropic Claude Sonnet 4.5' },
      { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro' },
    ],
    capabilities: CLOUD_CAPS,
    make: ({ model, apiKey, baseURL }) =>
      // Not strict: strict mode rejects a schema that has an optional property (see `withNonStrictSchema`).
      createOpenRouter({ apiKey, ...(baseURL ? { baseURL } : {}) })(model, {
        structuredOutputs: { strict: false },
      }) as unknown as LanguageModel,
  },
  {
    prefix: 'mistral',
    name: 'Mistral',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'Mistral AI', termsUrl: 'https://mistral.ai/terms/' },
    keyEnv: 'MISTRAL_API_KEY',
    curatedModels: [
      { id: 'mistral-large-latest', label: 'Mistral Large', contextTokens: 128_000 },
      { id: 'mistral-small-latest', label: 'Mistral Small', contextTokens: 128_000 },
    ],
    capabilities: { ...CLOUD_CAPS, caching: false, contextTokens: 128_000 },
    make: ({ model, apiKey, baseURL }) => createMistral({ apiKey, baseURL })(model),
  },
  {
    prefix: 'groq',
    name: 'Groq',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'Groq', termsUrl: 'https://groq.com/terms-of-use/' },
    keyEnv: 'GROQ_API_KEY',
    curatedModels: [{ id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', contextTokens: 128_000 }],
    capabilities: { ...CLOUD_CAPS, caching: false, vision: false, contextTokens: 128_000 },
    make: ({ model, apiKey, baseURL }) => createGroq({ apiKey, baseURL })(model),
  },
  {
    prefix: 'xai',
    name: 'xAI',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'xAI', termsUrl: 'https://x.ai/legal/terms-of-service' },
    keyEnv: 'XAI_API_KEY',
    curatedModels: [{ id: 'grok-4', label: 'Grok 4', contextTokens: 256_000 }],
    capabilities: { ...CLOUD_CAPS, contextTokens: 256_000 },
    make: ({ model, apiKey, baseURL }) => createXai({ apiKey, baseURL })(model),
  },
  {
    prefix: 'deepseek',
    name: 'DeepSeek',
    group: 'hosted',
    auth: 'apikey',
    locality: 'cloud',
    handles: { company: 'DeepSeek', termsUrl: 'https://www.deepseek.com/terms' },
    keyEnv: 'DEEPSEEK_API_KEY',
    curatedModels: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', contextTokens: 128_000 },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', contextTokens: 128_000 },
    ],
    capabilities: { ...CLOUD_CAPS, vision: false, contextTokens: 128_000 },
    make: ({ model, apiKey, baseURL }) => createDeepSeek({ apiKey, baseURL })(model),
  },
  {
    prefix: 'ollama',
    name: 'Ollama (Local)',
    group: 'local',
    auth: 'local',
    locality: 'local',
    handles: null,
    defaultBaseURL: 'http://127.0.0.1:11434',
    curatedModels: [
      { id: 'qwen3:14b', label: 'Qwen 3 14B' },
      { id: 'llama3.3:70b', label: 'Llama 3.3 70B' },
      { id: 'gemma3:12b', label: 'Gemma 3 12B' },
    ],
    capabilities: LOCAL_CAPS,
    make: ({ model, baseURL }) => {
      const normalized = normalizeOllamaBaseURL(baseURL);
      return createOllama({
        baseURL: normalized,
        ...(isLoopbackURL(normalized) ? { fetch: LOOPBACK_FETCH } : {}),
      })(model) as unknown as LanguageModel;
    },
  },
  {
    prefix: 'lmstudio',
    name: 'LM Studio (Local)',
    group: 'local',
    auth: 'local',
    locality: 'local',
    handles: null,
    defaultBaseURL: 'http://127.0.0.1:1234/v1',
    curatedModels: [],
    capabilities: LOCAL_CAPS,
    make: ({ model, baseURL }) => {
      const effective = baseURL ?? 'http://127.0.0.1:1234/v1';
      return createOpenAICompatible({
        name: 'lmstudio',
        baseURL: effective,
        ...(isLoopbackURL(effective) ? { fetch: LOOPBACK_FETCH } : {}),
      })(model);
    },
  },
  {
    prefix: 'openai-compatible',
    name: 'OpenAI-Compatible Server',
    group: 'hosted',
    auth: 'apikey',
    locality: 'by-baseURL',
    handles: null,
    curatedModels: [],
    capabilities: { ...CLOUD_CAPS, caching: false },
    make: ({ model, apiKey, baseURL }) => {
      if (!baseURL) throw new Error('openai-compatible requires a baseURL');
      return createOpenAICompatible({
        name: 'openai-compatible',
        baseURL,
        apiKey,
        ...(isLoopbackURL(baseURL) ? { fetch: LOOPBACK_FETCH } : {}),
      })(model);
    },
  },
  {
    prefix: 'azure',
    name: 'Azure OpenAI',
    group: 'enterprise',
    auth: 'azure',
    locality: 'cloud',
    handles: { company: 'Microsoft Azure', termsUrl: 'https://azure.microsoft.com/en-us/support/legal/' },
    keyEnv: 'AZURE_OPENAI_API_KEY',
    curatedModels: [{ id: 'gpt-5', label: 'Azure GPT-5 deployment' }],
    capabilities: CLOUD_CAPS,
    make: ({ model, apiKey, baseURL, extra, secrets }) =>
      createAzure({
        resourceName: extra?.['resourceName'],
        ...(baseURL ? { baseURL } : {}),
        apiVersion: extra?.['apiVersion'],
        apiKey: secrets?.['apiKey'] ?? apiKey,
      })(model),
  },
  {
    prefix: 'bedrock',
    name: 'Amazon Bedrock',
    group: 'enterprise',
    auth: 'sigv4',
    locality: 'cloud',
    handles: { company: 'Amazon Web Services', termsUrl: 'https://aws.amazon.com/service-terms/' },
    curatedModels: [
      { id: 'us.anthropic.claude-sonnet-4-5-v1:0', label: 'Claude Sonnet 4.5 (Bedrock)' },
      { id: 'us.amazon.nova-pro-v1:0', label: 'Amazon Nova Pro' },
    ],
    capabilities: CLOUD_CAPS,
    make: ({ model, apiKey, extra, secrets, env, isolated }) => {
      const e = env ?? process.env;
      const region =
        extra?.['region']?.trim() ||
        (!isolated ? e['AWS_REGION']?.trim() || e['AWS_DEFAULT_REGION']?.trim() : undefined);
      const vaultAccessKeyId = secrets?.['accessKeyId']?.trim() || undefined;
      const vaultSecretAccessKey = secrets?.['secretAccessKey']?.trim() || undefined;
      const vaultSessionToken = secrets?.['sessionToken']?.trim() || undefined;
      const hasVaultSigV4 = Boolean(vaultAccessKeyId && vaultSecretAccessKey);
      const vaultBearer = secrets?.['apiKey']?.trim() || apiKey?.trim() || undefined;

      // Always pass an explicit string for `apiKey` (`''` disables the SDK's raw
      // `process.env.AWS_BEARER_TOKEN_BEDROCK` fallback so SigV4 uses vault keys).
      if (hasVaultSigV4) {
        return createAmazonBedrock({
          region,
          apiKey: '',
          accessKeyId: vaultAccessKeyId,
          secretAccessKey: vaultSecretAccessKey,
          ...(vaultSessionToken ? { sessionToken: vaultSessionToken } : {}),
        })(model);
      }
      if (vaultBearer) {
        return createAmazonBedrock({
          region,
          apiKey: vaultBearer,
        })(model);
      }
      if (isolated) {
        throw new Error(
          'Amazon Bedrock in an isolated vault requires vault-scoped AWS credentials (accessKeyId + secretAccessKey or Bedrock API key).',
        );
      }
      const envBearer = e['AWS_BEARER_TOKEN_BEDROCK']?.trim() || '';
      const envAccessKeyId = e['AWS_ACCESS_KEY_ID']?.trim() || undefined;
      const envSecretAccessKey = e['AWS_SECRET_ACCESS_KEY']?.trim() || undefined;
      const envSessionToken = e['AWS_SESSION_TOKEN']?.trim() || undefined;
      return createAmazonBedrock({
        region,
        apiKey: envBearer,
        ...(envAccessKeyId && envSecretAccessKey
          ? {
              accessKeyId: envAccessKeyId,
              secretAccessKey: envSecretAccessKey,
              ...(envSessionToken ? { sessionToken: envSessionToken } : {}),
            }
          : {}),
      })(model);
    },
  },
  {
    prefix: 'vertex',
    name: 'Google Vertex AI',
    group: 'enterprise',
    auth: 'gcp',
    locality: 'cloud',
    handles: { company: 'Google Cloud', termsUrl: 'https://cloud.google.com/terms' },
    curatedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Vertex)', contextTokens: 1_000_000 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Vertex)', contextTokens: 1_000_000 },
    ],
    capabilities: { ...CLOUD_CAPS, contextTokens: 1_000_000 },
    make: ({ model, apiKey, baseURL, extra, secrets, env, isolated }) => {
      const e = env ?? process.env;
      const rawCredsJson = secrets?.['credentialsJson']?.trim() || secrets?.['credentials']?.trim() || undefined;
      const vaultCredentials = rawCredsJson ? parseVertexCredentialsJson(rawCredsJson) : undefined;
      const vaultApiKey = secrets?.['apiKey']?.trim() || apiKey?.trim() || undefined;
      const credsProject =
        typeof vaultCredentials?.['project_id'] === 'string' && vaultCredentials['project_id'].trim()
          ? vaultCredentials['project_id'].trim()
          : undefined;
      const project =
        extra?.['project']?.trim() ||
        credsProject ||
        (!isolated
          ? e['GOOGLE_VERTEX_PROJECT']?.trim() ||
            e['GOOGLE_CLOUD_PROJECT']?.trim() ||
            e['GCLOUD_PROJECT']?.trim() ||
            e['CLOUDSDK_CORE_PROJECT']?.trim()
          : undefined);
      const location =
        extra?.['location']?.trim() || (!isolated ? e['GOOGLE_VERTEX_LOCATION']?.trim() : undefined) || 'us-central1';

      // Delegate google-auth-library HTTP token exchange through globalThis.fetch so
      // runtime proxies and test fetch stubs consistently intercept auth requests too.
      const gaxiosFetch: typeof fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        globalThis.fetch(input, init)) as typeof fetch;

      if (vaultCredentials) {
        return createVertex({
          apiKey: '',
          project,
          location,
          ...(baseURL ? { baseURL } : {}),
          googleAuthOptions: {
            ...(project ? { projectId: project } : {}),
            credentials: vaultCredentials,
            clientOptions: {
              transporterOptions: {
                fetchImplementation: gaxiosFetch,
              },
            },
          },
        })(model);
      }
      if (vaultApiKey) {
        return createVertex({
          apiKey: vaultApiKey,
          ...(project ? { project } : {}),
          location,
          ...(baseURL ? { baseURL } : {}),
        })(model);
      }
      if (isolated) {
        throw new Error(
          'Google Vertex AI in an isolated vault requires vault-scoped credentials (secrets.credentialsJson service account JSON or a vault-scoped Vertex API key). Ambient GOOGLE_VERTEX_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and gcloud ADC are disabled.',
        );
      }
      const envApiKey = e['GOOGLE_VERTEX_API_KEY']?.trim() || '';
      const envKeyFilename = e['GOOGLE_APPLICATION_CREDENTIALS']?.trim() || undefined;
      return createVertex({
        apiKey: envApiKey,
        project,
        location,
        ...(baseURL ? { baseURL } : {}),
        googleAuthOptions: {
          ...(project ? { projectId: project } : {}),
          ...(envKeyFilename ? { keyFilename: envKeyFilename } : {}),
          clientOptions: {
            transporterOptions: {
              fetchImplementation: gaxiosFetch,
            },
          },
        },
      })(model);
    },
  },
];

export function findVendor(prefix: string): VendorDefinition | undefined {
  return VENDOR_CATALOG.find(v => v.prefix === prefix);
}

/**
 * Effective locality: returns `'local'` ONLY when the vendor is local/by-baseURL,
 * the resolved baseURL is strictly loopback, AND (for Ollama) the model is not
 * a cloud-forwarded `-cloud` / `:cloud` tag.
 */
export function resolveLocality(vendor: VendorDefinition, baseURL?: string, model?: string): Locality {
  if (vendor.locality === 'cloud') return 'cloud';
  const effectiveUrl = baseURL || vendor.defaultBaseURL;
  if (!isLoopbackURL(effectiveUrl)) return 'cloud';
  if (vendor.prefix === 'ollama' && model && isOllamaCloudModel(model)) return 'cloud';
  return 'local';
}

export function validateProviderBaseURL(baseURL: string | undefined): void {
  if (baseURL !== undefined && baseURL !== '' && !isAllowedBaseURL(baseURL)) {
    throw new Error(`Invalid baseURL "${baseURL}": must be https:// or http:// loopback`);
  }
}

export function parseProviderId(id: string): { prefix: string; model: string } {
  const prefix = prefixOf(id);
  const model = id.slice(prefix.length + 1);
  if (!prefix || !model) throw new Error(`Invalid provider id "${id}" (expected "<vendor>/<model>")`);
  return { prefix, model };
}
