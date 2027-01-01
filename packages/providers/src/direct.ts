import { jsonSchema, Output, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage } from 'ai';
import { isLoopbackURL, type ProviderCapabilities, type RunEvent } from '@counsel-os/contracts';
import { findVendor, parseProviderId, parseVertexCredentialsJson, resolveLocality, validateProviderBaseURL } from './catalog';
import { buildReasoningProviderOptions, type ReasoningProviderOptions } from './reasoning';
import { runToolSafely, type ProviderDriver, type TurnMessage, type TurnRequest } from './types';

function toSdkMessages(messages: TurnMessage[]): ModelMessage[] {
  return messages.map(m => {
    if (m.role === 'assistant') return { role: 'assistant', content: m.content };
    if (!m.images || m.images.length === 0) return { role: 'user', content: m.content };
    return {
      role: 'user',
      content: [
        { type: 'text', text: m.content },
        ...m.images.map(img => ({
          type: 'image' as const,
          image: img.bytes,
          mediaType: img.mediaType,
        })),
      ],
    };
  });
}

/** Provider option keys whose SDK sends `strict: true` with a JSON schema by default. */
const STRICT_BY_DEFAULT: Readonly<Record<string, readonly string[]>> = {
  openai: ['openai'],
  azure: ['openai', 'azure'],
  groq: ['groq'],
};

/**
 * Strict mode rejects a schema that has an optional property (HTTP 400), and the
 * extraction schemas use optional properties for "not stated". The schema still
 * guides the model, and `Output.object` validates the result against it.
 */
function withNonStrictSchema(
  vendor: string,
  options: ReasoningProviderOptions | undefined,
): ReasoningProviderOptions | undefined {
  const keys = STRICT_BY_DEFAULT[vendor];
  if (!keys) return options;
  const merged: ReasoningProviderOptions = { ...options };
  for (const key of keys) merged[key] = { ...merged[key], strictJsonSchema: false };
  return merged;
}

export class DirectDriver implements ProviderDriver {
  readonly id: string;
  readonly vendor: string;
  readonly modelId: string;
  readonly kind = 'direct' as const;
  readonly capabilities: ProviderCapabilities;
  readonly baseURL?: string;
  private readonly model: LanguageModel;

  constructor(opts: {
    id: string;
    vendor: string;
    modelId?: string;
    model: LanguageModel;
    capabilities: ProviderCapabilities;
    baseURL?: string;
  }) {
    this.id = opts.id;
    this.vendor = opts.vendor;
    this.modelId = opts.modelId ?? (opts.id.includes('/') ? opts.id.slice(opts.id.indexOf('/') + 1) : opts.id);
    this.model = opts.model;
    this.capabilities = opts.capabilities;
    this.baseURL = opts.baseURL;
  }

  async *runTurn(req: TurnRequest): AsyncIterable<RunEvent> {
    const sdkTools = Object.fromEntries(
      req.tools.map(t => [
        t.name,
        tool({
          description: t.description,
          inputSchema: t.rawJsonSchema ? jsonSchema(t.rawJsonSchema) : t.inputSchema,
          execute: async (input: unknown) => runToolSafely(req.tools, t.name, input, { signal: req.signal }),
        }),
      ]),
    );

    const reasoningOptions = buildReasoningProviderOptions(this.vendor, this.modelId, req.reasoningEffort);
    const providerOptions = req.outputSchema ? withNonStrictSchema(this.vendor, reasoningOptions) : reasoningOptions;

    const result = streamText({
      model: this.model,
      system: req.system,
      messages: toSdkMessages(req.messages),
      tools: sdkTools,
      stopWhen: stepCountIs(req.maxToolSteps ?? 20),
      abortSignal: req.signal,
      ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
      ...(req.outputSchema ? { output: Output.object({ schema: req.outputSchema }) } : {}),
      ...(providerOptions ? { providerOptions } : {}),
    });

    let raw = '';
    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'text-delta':
          raw += part.text;
          yield { type: 'text', text: part.text };
          break;
        case 'reasoning-delta':
          yield { type: 'thinking', text: part.text };
          break;
        case 'tool-call':
          yield { type: 'tool_call', id: part.toolCallId, name: part.toolName, input: part.input };
          break;
        case 'tool-result': {
          const out = part.output as { output: unknown; isError: boolean };
          yield {
            type: 'tool_result',
            id: part.toolCallId,
            name: part.toolName,
            output: out.output,
            isError: out.isError,
          };
          break;
        }
        case 'tool-error':
          yield {
            type: 'tool_result',
            id: part.toolCallId,
            name: part.toolName,
            output: part.error instanceof Error ? part.error.message : String(part.error),
            isError: true,
          };
          break;
        case 'error':
          yield { type: 'error', message: String(part.error) };
          return;
        case 'finish': {
          const usage = part.totalUsage;
          try {
            const output = req.outputSchema ? await result.output : await result.text;
            yield {
              type: 'done',
              output,
              usage: {
                inputTokens: usage.inputTokens ?? 0,
                outputTokens: usage.outputTokens ?? 0,
              },
            };
          } catch (err) {
            yield {
              type: 'error',
              message: `structured output validation failed: ${err instanceof Error ? err.message : String(err)}`,
              ...(raw ? { rawText: raw } : {}),
            };
            return;
          }
          break;
        }
        default:
          break;
      }
    }
  }
}

export function createDirectDriver(
  id: string,
  opts: {
    apiKey?: string;
    baseURL?: string;
    extra?: Record<string, string>;
    secrets?: Record<string, string>;
    capabilities?: Partial<ProviderCapabilities>;
    env?: NodeJS.ProcessEnv;
    isolated?: boolean;
  } = {},
): DirectDriver {
  const { prefix, model } = parseProviderId(id);
  const vendor = findVendor(prefix);
  if (!vendor) throw new Error(`unknown provider vendor: ${prefix}`);
  const effectiveBaseURL = opts.baseURL || vendor.defaultBaseURL;
  validateProviderBaseURL(effectiveBaseURL);

  const env = opts.env ?? process.env;
  const isolated = Boolean(opts.isolated);
  // Never hand the vendor's env key to a custom/moved baseURL (H4) or an isolated vault.
  const customEndpoint =
    opts.baseURL !== undefined &&
    opts.baseURL.trim() !== '' &&
    opts.baseURL.trim().replace(/\/+$/, '') !== (vendor.defaultBaseURL ?? '').trim().replace(/\/+$/, '');
  const resolvedApiKey =
    opts.apiKey ?? (!isolated && !customEndpoint && vendor.keyEnv ? env[vendor.keyEnv] : undefined);

  // Enforce required credentials up front so configuration never reports false success (H9).
  if (vendor.auth === 'apikey') {
    const isLocalCompat = vendor.prefix === 'openai-compatible' && isLoopbackURL(effectiveBaseURL);
    if (!isLocalCompat && (!resolvedApiKey || !resolvedApiKey.trim())) {
      throw new Error(
        `${vendor.name} requires an API key (provide apiKey or set ${vendor.keyEnv ?? 'an API key'}).`,
      );
    }
  } else if (vendor.auth === 'azure') {
    const azureKey = opts.secrets?.['apiKey'] ?? resolvedApiKey;
    const hasEndpoint = Boolean(opts.extra?.['resourceName']?.trim() || effectiveBaseURL?.trim());
    if (!hasEndpoint) {
      throw new Error('Azure OpenAI requires a resourceName or baseURL.');
    }
    if (!azureKey || !azureKey.trim()) {
      throw new Error('Azure OpenAI requires an API key (AZURE_OPENAI_API_KEY).');
    }
  } else if (vendor.auth === 'sigv4') {
    const hasRegion = Boolean(
      opts.extra?.['region']?.trim() ||
        (!isolated && (env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim())),
    );
    const hasVaultCreds = Boolean(
      (opts.secrets?.['accessKeyId']?.trim() && opts.secrets?.['secretAccessKey']?.trim()) ||
        opts.secrets?.['apiKey']?.trim() ||
        opts.apiKey?.trim(),
    );
    const hasEnvCreds =
      !isolated &&
      Boolean(
        (env['AWS_ACCESS_KEY_ID']?.trim() && env['AWS_SECRET_ACCESS_KEY']?.trim()) ||
          env['AWS_BEARER_TOKEN_BEDROCK']?.trim() ||
          env['AWS_PROFILE']?.trim() ||
          env['AWS_DEFAULT_PROFILE']?.trim(),
      );
    if (!hasRegion) throw new Error('Amazon Bedrock requires an AWS region (e.g. us-east-1).');
    if (!hasVaultCreds && !hasEnvCreds) {
      throw new Error(
        isolated
          ? 'Amazon Bedrock in an isolated vault requires vault-scoped AWS credentials (accessKeyId + secretAccessKey or Bedrock API key).'
          : 'Amazon Bedrock requires AWS credentials (accessKeyId + secretAccessKey, Bedrock API key, or AWS_PROFILE).',
      );
    }
  } else if (vendor.auth === 'gcp') {
    const rawCredsJson = opts.secrets?.['credentialsJson']?.trim() || opts.secrets?.['credentials']?.trim();
    const parsedCreds = rawCredsJson ? parseVertexCredentialsJson(rawCredsJson) : undefined;
    const vaultVertexApiKey = opts.secrets?.['apiKey']?.trim() || opts.apiKey?.trim();
    const envVertexApiKey = !isolated ? env['GOOGLE_VERTEX_API_KEY']?.trim() : undefined;
    const credsProject =
      typeof parsedCreds?.['project_id'] === 'string' && parsedCreds['project_id'].trim()
        ? parsedCreds['project_id'].trim()
        : undefined;
    const hasProject = Boolean(
      opts.extra?.['project']?.trim() ||
        credsProject ||
        (!isolated &&
          (env['GOOGLE_VERTEX_PROJECT']?.trim() ||
            env['GOOGLE_CLOUD_PROJECT']?.trim() ||
            env['GCLOUD_PROJECT']?.trim() ||
            env['CLOUDSDK_CORE_PROJECT']?.trim())),
    );
    if (isolated && !parsedCreds && !vaultVertexApiKey) {
      throw new Error(
        'Google Vertex AI in an isolated vault requires vault-scoped credentials (secrets.credentialsJson service account JSON or a vault-scoped Vertex API key). Ambient GOOGLE_VERTEX_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and gcloud ADC are disabled.',
      );
    }
    if (!hasProject && !vaultVertexApiKey && !envVertexApiKey) {
      throw new Error('Google Vertex AI requires a GCP project ID (extra.project or GOOGLE_CLOUD_PROJECT).');
    }
  }

  const sdkModel = vendor.make({
    model,
    apiKey: resolvedApiKey,
    baseURL: effectiveBaseURL,
    extra: opts.extra,
    secrets: opts.secrets,
    env,
    isolated,
  });
  const locality = resolveLocality(vendor, effectiveBaseURL, model);
  const capabilities: ProviderCapabilities = {
    ...vendor.capabilities,
    auth: vendor.auth,
    ...opts.capabilities,
    locality,
  };
  return new DirectDriver({
    id,
    vendor: prefix,
    modelId: model,
    model: sdkModel,
    capabilities,
    ...(effectiveBaseURL ? { baseURL: effectiveBaseURL } : {}),
  });
}
