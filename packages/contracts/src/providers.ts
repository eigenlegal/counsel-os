import { z } from 'zod';

export const Locality = z.enum(['local', 'cloud']);
export type Locality = z.infer<typeof Locality>;

export const AuthKind = z.enum(['subscription', 'apikey', 'local', 'azure', 'sigv4', 'gcp']);
export type AuthKind = z.infer<typeof AuthKind>;

export const VendorGroup = z.enum(['local', 'hosted', 'enterprise', 'subscription']);
export type VendorGroup = z.infer<typeof VendorGroup>;

export const VendorHandles = z.object({
  company: z.string(),
  termsUrl: z.string(),
});
export type VendorHandles = z.infer<typeof VendorHandles>;

export const VendorField = z.object({
  name: z.string(),
  label: z.string(),
  secret: z.boolean(),
  required: z.boolean(),
  placeholder: z.string().optional(),
  default: z.string().optional(),
  env: z.array(z.string()).optional(),
  help: z.string().optional(),
});
export type VendorField = z.infer<typeof VendorField>;

export const VendorModel = z.object({
  id: z.string(),
  label: z.string().optional(),
  contextTokens: z.number().int().positive().optional(),
});
export type VendorModel = z.infer<typeof VendorModel>;

export const ReasoningEffort = z.enum(['default', 'low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

export const LiveModelsResult = z.object({
  vendor: z.string(),
  models: z.array(VendorModel),
  source: z.enum(['live', 'curated']),
  warning: z.string().optional(),
  authError: z.boolean().optional(),
});
export type LiveModelsResult = z.infer<typeof LiveModelsResult>;

export const ProviderCapabilities = z.object({
  tools: z.boolean(),
  caching: z.boolean(),
  thinking: z.boolean(),
  vision: z.boolean().default(false),
  webSearch: z.boolean().default(false),
  contextTokens: z.number().int().positive(),
  auth: AuthKind,
  locality: Locality,
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

export const ProviderCapabilityReport = z.object({
  vendor: z.string(),
  name: z.string(),
  group: VendorGroup,
  available: z.boolean(),
  configured: z.boolean(),
  locality: Locality,
  baseURL: z.string().optional(),
  models: z.array(VendorModel),
  statusMessage: z.string(),
});
export type ProviderCapabilityReport = z.infer<typeof ProviderCapabilityReport>;

/** Minimal metadata shared by secret storage, UI, and providers. */
export interface VendorSecretShape {
  prefix: string;
  auth: AuthKind;
  locality: Locality | 'by-baseURL';
  defaultBaseURL?: string;
  baseURLFields?: readonly string[];
  fields?: readonly VendorField[];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const BASE_URL_RULE =
  'baseURL must be https://, or http:// to a loopback host (127.0.0.1, localhost, [::1])';

export function isLoopbackURL(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

export function isAllowedBaseURL(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return LOOPBACK_HOSTS.has(url.hostname);
}

/** Provider id prefix before the first `/` (e.g. `openai/gpt-5` -> `openai`). */
export function prefixOf(id: string): string {
  const cut = id.indexOf('/');
  return cut === -1 ? id : id.slice(0, cut);
}

/**
 * Known vendor credential-shaping rules so Keychain / secret storage can decide
 * whether a key is shared across models of one vendor or scoped to a single row.
 */
export const VENDOR_SECRET_SHAPES: Readonly<Record<string, VendorSecretShape>> = {
  openai: { prefix: 'openai', auth: 'apikey', locality: 'cloud' },
  anthropic: { prefix: 'anthropic', auth: 'apikey', locality: 'cloud' },
  google: { prefix: 'google', auth: 'apikey', locality: 'cloud' },
  mistral: { prefix: 'mistral', auth: 'apikey', locality: 'cloud' },
  groq: { prefix: 'groq', auth: 'apikey', locality: 'cloud' },
  xai: { prefix: 'xai', auth: 'apikey', locality: 'cloud' },
  deepseek: { prefix: 'deepseek', auth: 'apikey', locality: 'cloud' },
  cohere: { prefix: 'cohere', auth: 'apikey', locality: 'cloud' },
  perplexity: { prefix: 'perplexity', auth: 'apikey', locality: 'cloud' },
  together: { prefix: 'together', auth: 'apikey', locality: 'cloud' },
  fireworks: { prefix: 'fireworks', auth: 'apikey', locality: 'cloud' },
  cerebras: { prefix: 'cerebras', auth: 'apikey', locality: 'cloud' },
  deepinfra: { prefix: 'deepinfra', auth: 'apikey', locality: 'cloud' },
  openrouter: { prefix: 'openrouter', auth: 'apikey', locality: 'cloud' },
  moonshot: { prefix: 'moonshot', auth: 'apikey', locality: 'cloud', defaultBaseURL: 'https://api.moonshot.ai/v1' },
  dashscope: { prefix: 'dashscope', auth: 'apikey', locality: 'cloud', defaultBaseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
  cloudflare: {
    prefix: 'cloudflare',
    auth: 'apikey',
    locality: 'cloud',
    defaultBaseURL: 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1',
    baseURLFields: ['account_id'],
  },
  ollama: { prefix: 'ollama', auth: 'local', locality: 'local', defaultBaseURL: 'http://127.0.0.1:11434' },
  lmstudio: { prefix: 'lmstudio', auth: 'local', locality: 'local', defaultBaseURL: 'http://127.0.0.1:1234/v1' },
  'openai-compatible': { prefix: 'openai-compatible', auth: 'apikey', locality: 'by-baseURL' },
  azure: { prefix: 'azure', auth: 'azure', locality: 'cloud', fields: [{ name: 'resourceName', label: 'Resource name', secret: false, required: true }] },
  bedrock: { prefix: 'bedrock', auth: 'sigv4', locality: 'cloud', fields: [{ name: 'region', label: 'Region', secret: false, required: true }] },
  vertex: { prefix: 'vertex', auth: 'gcp', locality: 'cloud', fields: [{ name: 'project', label: 'Project', secret: false, required: true }] },
  'claude-sub': { prefix: 'claude-sub', auth: 'subscription', locality: 'cloud' },
  'codex-sub': { prefix: 'codex-sub', auth: 'subscription', locality: 'cloud' },
  'gemini-sub': { prefix: 'gemini-sub', auth: 'subscription', locality: 'cloud' },
};

export function vendorSecretShapeFor(prefix: string): VendorSecretShape | undefined {
  return VENDOR_SECRET_SHAPES[prefix];
}

export function allVendorSecretShapes(): VendorSecretShape[] {
  return Object.values(VENDOR_SECRET_SHAPES);
}
