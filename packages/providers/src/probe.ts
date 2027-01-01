import { isLoopbackURL, type ProviderCapabilityReport, type VendorModel } from '@counsel-os/contracts';
import { keyStateFor, type SecretStore } from '@counsel-os/platform';
import {
  createLoopbackNoProxyFetch,
  isOllamaCloudModel,
  normalizeOllamaBaseURL,
  VENDOR_CATALOG,
} from './catalog';
import type { ProviderDriver } from './types';

export interface ProbeOptions {
  secrets?: SecretStore;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const EMBEDDING_MODEL_RE = /(?:^|[-_/:])(embed|embedding|minilm|bge|e5|rerank|nomic-embed|mxbai-embed)(?:$|[-_/:.])/i;

function isLocalChatModel(id: string): boolean {
  return !isOllamaCloudModel(id) && !EMBEDDING_MODEL_RE.test(id);
}

/**
 * Provider-neutral capability probe. Discovers local servers (Ollama, LM Studio),
 * Keychain/env API keys across all hosted vendors, and enterprise cloud configs
 * without assuming Claude or any single vendor.
 *
 * Strictly filters out Ollama `-cloud` / `:cloud` forwarded models and embedding
 * models from local chat candidates so the app NEVER labels a cloud model as
 * running locally on this computer (C2).
 */
export async function probeProviders(opts: ProbeOptions = {}): Promise<ProviderCapabilityReport[]> {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? createLoopbackNoProxyFetch();
  const timeoutMs = opts.timeoutMs ?? 1200;

  const ollamaHostRaw = env['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';
  const ollamaHostUrl = normalizeOllamaBaseURL(ollamaHostRaw.startsWith('http') ? ollamaHostRaw : `http://${ollamaHostRaw}`);
  const ollamaIsLocal = isLoopbackURL(ollamaHostUrl);

  const [ollamaRawModels, lmStudioRawModels] = await Promise.all([
    probeOllama(ollamaHostUrl, doFetch, timeoutMs),
    probeOpenAiModels('http://127.0.0.1:1234/v1', doFetch, timeoutMs),
  ]);

  const ollamaChatModels = ollamaRawModels === null ? null : ollamaRawModels.filter(m => isLocalChatModel(m.id));
  const lmStudioChatModels = lmStudioRawModels === null ? null : lmStudioRawModels.filter(m => !EMBEDDING_MODEL_RE.test(m.id));

  const storageLabel =
    opts.secrets?.where() === 'keychain'
      ? 'OS Keychain'
      : opts.secrets?.where() === 'libsecret'
        ? 'system keyring'
        : 'local secret store';

  const reports: ProviderCapabilityReport[] = [];
  for (const vendor of VENDOR_CATALOG) {
    if (vendor.prefix === 'ollama') {
      reports.push({
        vendor: vendor.prefix,
        name: ollamaIsLocal ? vendor.name : 'Ollama (Remote)',
        group: ollamaIsLocal ? vendor.group : 'hosted',
        available: ollamaChatModels !== null,
        configured: ollamaChatModels !== null && ollamaChatModels.length > 0,
        locality: ollamaIsLocal ? 'local' : 'cloud',
        baseURL: ollamaHostUrl,
        models: ollamaChatModels ?? vendor.curatedModels,
        statusMessage:
          ollamaChatModels === null
            ? 'Not running'
            : ollamaChatModels.length === 0
              ? 'Running (no local chat models installed)'
              : `${ollamaIsLocal ? 'Running' : 'Remote server'} · ${ollamaChatModels.length} local chat model${ollamaChatModels.length === 1 ? '' : 's'}`,
      });
      continue;
    }
    if (vendor.prefix === 'lmstudio') {
      reports.push({
        vendor: vendor.prefix,
        name: vendor.name,
        group: vendor.group,
        available: lmStudioChatModels !== null,
        configured: lmStudioChatModels !== null && lmStudioChatModels.length > 0,
        locality: 'local',
        baseURL: 'http://127.0.0.1:1234/v1',
        models: lmStudioChatModels ?? [],
        statusMessage:
          lmStudioChatModels === null
            ? 'Not running'
            : lmStudioChatModels.length === 0
              ? 'Running (no chat models loaded)'
              : `Running · ${lmStudioChatModels.length} local model${lmStudioChatModels.length === 1 ? '' : 's'}`,
      });
      continue;
    }

    const keyState = keyStateFor(vendor.prefix, vendor.keyEnv, opts.secrets, env);
    const configured = keyState !== false;
    reports.push({
      vendor: vendor.prefix,
      name: vendor.name,
      group: vendor.group,
      available: true,
      configured,
      locality: vendor.locality === 'by-baseURL' ? 'cloud' : vendor.locality,
      models: vendor.curatedModels,
      statusMessage:
        keyState === true
          ? `API key saved in ${storageLabel}`
          : keyState === 'env'
            ? `Configured via ${vendor.keyEnv}`
            : 'Add API key to connect',
    });
  }

  return reports;
}

async function probeOllama(base: string, doFetch: typeof fetch, timeoutMs: number): Promise<VendorModel[] | null> {
  try {
    const clean = base.replace(/\/$/, '');
    const url = clean.startsWith('http') ? clean : `http://${clean}`;
    const res = await doFetch(`${url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    return (body.models ?? [])
      .map(m => m.name ?? '')
      .filter(Boolean)
      .map(id => ({ id, label: id }));
  } catch {
    return null;
  }
}

/**
 * Checks that the local server of a driver answers. It sends no document text.
 * Returns null when the check does not apply: a cloud model, or a driver without a loopback address.
 */
export async function isLocalServerReachable(
  driver: Pick<ProviderDriver, 'vendor' | 'baseURL' | 'capabilities'>,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<boolean | null> {
  if (driver.capabilities.locality !== 'local') return null;
  const url = driver.baseURL ?? VENDOR_CATALOG.find(v => v.prefix === driver.vendor)?.defaultBaseURL;
  if (!url || !isLoopbackURL(url)) return null;
  const doFetch = opts.fetch ?? createLoopbackNoProxyFetch();
  try {
    // Any HTTP answer shows that the server runs. The status does not matter here.
    await doFetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 1200) });
    return true;
  } catch {
    return false;
  }
}

async function probeOpenAiModels(base: string, doFetch: typeof fetch, timeoutMs: number): Promise<VendorModel[] | null> {
  try {
    const res = await doFetch(`${base.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return (body.data ?? [])
      .map(m => m.id ?? '')
      .filter(Boolean)
      .map(id => ({ id, label: id }));
  } catch {
    return null;
  }
}
