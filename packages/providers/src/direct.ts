import { jsonSchema, Output, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage } from 'ai';
import {
  isLoopbackURL,
  PrivacyViolationError,
  type MatterLocality,
  type ProviderCapabilities,
  type RunEvent,
} from '@counsel-os/contracts';
import {
  findVendor,
  inspectOllamaModelLocality,
  isCustomLoopbackGateway,
  LOCAL_LOOPBACK_ATTESTATION_KEY,
  parseProviderId,
  parseVertexCredentialsJson,
  resolveLocality,
  validateProviderBaseURL,
  type OllamaModelDescriptor,
} from './catalog';
import { buildReasoningProviderOptions, type ReasoningProviderOptions } from './reasoning';
import { isProviderAllowedByLocality, type ProviderRouter } from './router';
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
  readonly extra?: Record<string, string>;
  readonly attestLocalOnly?: boolean;
  readonly checkLoopbackAttestation?: (baseURL: string) => boolean;
  readonly inspectionFetch?: typeof fetch;
  private readonly model: LanguageModel;

  constructor(opts: {
    id: string;
    vendor: string;
    modelId?: string;
    model: LanguageModel;
    capabilities: ProviderCapabilities;
    baseURL?: string;
    extra?: Record<string, string>;
    attestLocalOnly?: boolean;
    checkLoopbackAttestation?: (baseURL: string) => boolean;
    inspectionFetch?: typeof fetch;
  }) {
    this.id = opts.id;
    this.vendor = opts.vendor;
    this.modelId = opts.modelId ?? (opts.id.includes('/') ? opts.id.slice(opts.id.indexOf('/') + 1) : opts.id);
    this.model = opts.model;
    this.capabilities = opts.capabilities;
    this.baseURL = opts.baseURL;
    this.extra = opts.extra ? { ...opts.extra } : undefined;
    this.attestLocalOnly = opts.attestLocalOnly;
    this.checkLoopbackAttestation = opts.checkLoopbackAttestation;
    this.inspectionFetch = opts.inspectionFetch;
  }

  /** Live check of whether this driver's loopback baseURL is attested on this machine. */
  isLoopbackAttestedLive(): boolean {
    if (!this.baseURL) return false;
    if (this.checkLoopbackAttestation) {
      return this.checkLoopbackAttestation(this.baseURL);
    }
    return this.attestLocalOnly === true;
  }

  /** Returns a shallow clone with updated locality after live metadata verification. */
  withVerifiedLocality(locality: ProviderCapabilities['locality']): DirectDriver {
    if (this.capabilities.locality === locality) return this;
    return new DirectDriver({
      id: this.id,
      vendor: this.vendor,
      modelId: this.modelId,
      model: this.model,
      capabilities: { ...this.capabilities, locality },
      ...(this.baseURL ? { baseURL: this.baseURL } : {}),
      ...(this.extra ? { extra: this.extra } : {}),
      ...(this.attestLocalOnly !== undefined ? { attestLocalOnly: this.attestLocalOnly } : {}),
      ...(this.checkLoopbackAttestation ? { checkLoopbackAttestation: this.checkLoopbackAttestation } : {}),
      ...(this.inspectionFetch ? { inspectionFetch: this.inspectionFetch } : {}),
    });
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
    attestLocalOnly?: boolean;
    checkLoopbackAttestation?: (baseURL: string) => boolean;
    ollamaDescriptor?: OllamaModelDescriptor | null;
    ollamaVerifiedLocal?: boolean;
    inspectionFetch?: typeof fetch;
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

  // Strip any legacy vault-portable attestation key so vault.json can never forge local locality (M2).
  let sanitizedExtra: Record<string, string> | undefined;
  if (opts.extra) {
    const rest = { ...opts.extra };
    delete rest[LOCAL_LOOPBACK_ATTESTATION_KEY];
    if (Object.keys(rest).length > 0) sanitizedExtra = rest;
  }

  const effectiveAttested =
    opts.attestLocalOnly !== undefined
      ? opts.attestLocalOnly
      : Boolean(effectiveBaseURL && opts.checkLoopbackAttestation?.(effectiveBaseURL));

  const sdkModel = vendor.make({
    model,
    apiKey: resolvedApiKey,
    baseURL: effectiveBaseURL,
    extra: sanitizedExtra,
    secrets: opts.secrets,
    env,
    isolated,
  });
  const locality = resolveLocality(vendor, effectiveBaseURL, model, {
    extra: sanitizedExtra,
    attestLocalOnly: effectiveAttested,
    ollamaDescriptor: opts.ollamaDescriptor,
    ollamaVerifiedLocal: opts.ollamaVerifiedLocal,
  });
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
    ...(sanitizedExtra ? { extra: sanitizedExtra } : {}),
    ...(effectiveAttested ? { attestLocalOnly: true } : {}),
    ...(opts.checkLoopbackAttestation ? { checkLoopbackAttestation: opts.checkLoopbackAttestation } : {}),
    ...(opts.inspectionFetch ? { inspectionFetch: opts.inspectionFetch } : {}),
  });
}

/**
 * Live pre-dispatch locality verification for `local_only` and `enterprise_only` matters (M2).
 * Re-checks per-machine loopback gateway attestation and re-queries Ollama `/api/show`
 * right before sending document text whenever a driver is authorized by `'local'` locality,
 * so even a locally re-aliased cloud model (e.g. `ollama cp deepseek-r1:cloud my-alias`)
 * or revoked loopback attestation fails closed with `PrivacyViolationError`.
 */
export async function verifyDriverLocality(
  driver: ProviderDriver,
  locality: MatterLocality,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<void> {
  if (locality === 'standard') return;
  if (!isProviderAllowedByLocality(driver, locality)) {
    throw new PrivacyViolationError(
      `Matter locality is "${locality}", so "${driver.id}" (${driver.capabilities.locality}) cannot be used.`,
    );
  }
  if (locality === 'enterprise_only' && driver.capabilities.locality !== 'local') return;
  if (!(driver instanceof DirectDriver)) return;

  const vendor = findVendor(driver.vendor);
  if (vendor && isCustomLoopbackGateway(vendor, driver.baseURL) && !driver.isLoopbackAttestedLive()) {
    throw new PrivacyViolationError(
      `Refusing to send ${locality} data to custom loopback gateway "${driver.baseURL}" without explicit per-machine local-only attestation.`,
    );
  }
  if (driver.vendor !== 'ollama') return;

  const inspection = await inspectOllamaModelLocality({
    model: driver.modelId,
    baseURL: driver.baseURL,
    fetch: opts.fetch ?? driver.inspectionFetch,
    timeoutMs: opts.timeoutMs,
  });
  if (!inspection.verifiedLocal) {
    throw new PrivacyViolationError(
      `Refusing to send ${locality} data to Ollama model "${driver.modelId}": ${inspection.reason}`,
    );
  }
}

/**
 * Shared verified dispatch entry point: enforces live locality verification (M2)
 * right before invoking `driver.runTurn(req)` so no dispatch path can send `local_only`
 * or `enterprise_only` content to a re-aliased cloud model or unattested custom loopback gateway.
 */
export async function* runVerifiedDriverTurn(
  driver: ProviderDriver,
  locality: MatterLocality,
  req: TurnRequest,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): AsyncIterable<RunEvent> {
  await verifyDriverLocality(driver, locality, opts);
  yield* driver.runTurn(req);
}

/**
 * Inspects a single `DirectDriver` via live per-machine attestation and (for Ollama)
 * `/api/show` metadata, returning an updated `DirectDriver` with verified `'local'` or
 * fail-closed `'cloud'` locality.
 */
export async function refreshOllamaDriverLocality(
  driver: DirectDriver,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<DirectDriver> {
  const vendor = findVendor(driver.vendor);
  if (!vendor) return driver;
  if (vendor.locality === 'cloud' || !isLoopbackURL(driver.baseURL)) {
    return driver.withVerifiedLocality('cloud');
  }
  if (isCustomLoopbackGateway(vendor, driver.baseURL) && !driver.isLoopbackAttestedLive()) {
    return driver.withVerifiedLocality('cloud');
  }
  if (driver.vendor !== 'ollama') {
    return driver.withVerifiedLocality('local');
  }
  const inspection = await inspectOllamaModelLocality({
    model: driver.modelId,
    baseURL: driver.baseURL,
    fetch: opts.fetch ?? driver.inspectionFetch,
    timeoutMs: opts.timeoutMs ?? 1200,
  });
  return driver.withVerifiedLocality(inspection.verifiedLocal ? 'local' : 'cloud');
}

/**
 * Inspects persisted Ollama (and dynamically-attested custom loopback) `DirectDriver`
 * instances in a `ProviderRouter` via `/api/show` and per-machine attestation, promoting
 * verified local models to `locality: 'local'` and keeping cloud/unverified/unattested
 * models fail-closed at `'cloud'`. Returns `true` when any driver's locality changed.
 */
export async function refreshOllamaDriversLocality(
  router: ProviderRouter,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<boolean> {
  const targets = router
    .list()
    .filter(
      (d): d is DirectDriver =>
        d instanceof DirectDriver &&
        (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
    );
  if (targets.length === 0) return false;

  let changed = false;
  await Promise.all(
    targets.map(async driver => {
      const updated = await refreshOllamaDriverLocality(driver, opts);
      if (updated !== driver) {
        changed = true;
        router.register(updated);
      }
    }),
  );
  return changed;
}
