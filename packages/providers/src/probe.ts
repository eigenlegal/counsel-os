import { isLoopbackURL, type ProviderCapabilityReport, type VendorModel } from '@counsel-os/contracts';
import { keyStateFor, type SecretStore } from '@counsel-os/platform';
import {
  createLoopbackNoProxyFetch,
  findVendor,
  inspectOllamaModelDescriptor,
  inspectOllamaModelLocality,
  isCustomLoopbackGateway,
  isOllamaCloudModel,
  normalizeOllamaBaseURL,
  VENDOR_CATALOG,
  type OllamaModelDescriptor,
} from './catalog';
import type { ProviderDriver } from './types';

export interface ProbeOptions {
  secrets?: SecretStore;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Explicit attestation when `OLLAMA_HOST` points to a custom loopback port/path. */
  attestLocalOnly?: boolean;
}

const EMBEDDING_MODEL_RE = /(?:^|[-_/:])(embed|embedding|minilm|bge|e5|rerank|nomic-embed|mxbai-embed)(?:$|[-_/:.])/i;

function isLocalChatCandidate(descriptor: OllamaModelDescriptor): boolean {
  const id = (descriptor.name ?? descriptor.model ?? '').trim();
  if (!id || isOllamaCloudModel(id) || EMBEDDING_MODEL_RE.test(id)) return false;
  if (typeof descriptor.remote_model === 'string' && descriptor.remote_model.trim().length > 0) return false;
  if (typeof descriptor.remote_host === 'string' && descriptor.remote_host.trim().length > 0) return false;
  if (descriptor.details?.parent_model && isOllamaCloudModel(descriptor.details.parent_model)) return false;
  return true;
}

/**
 * Provider-neutral capability probe. Discovers local servers (Ollama, LM Studio),
 * Keychain/env API keys across all hosted vendors, and enterprise cloud configs
 * without assuming Claude or any single vendor.
 *
 * Strictly inspects Ollama model metadata (`/api/tags` + `/api/show`) and filters
 * out cloud-forwarded aliases, unverified models, and embedding models so the app
 * NEVER labels a cloud or unverified model as running locally on this computer (C2, M2).
 */
export async function probeProviders(opts: ProbeOptions = {}): Promise<ProviderCapabilityReport[]> {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? createLoopbackNoProxyFetch();
  const timeoutMs = opts.timeoutMs ?? 1200;

  const ollamaVendor = findVendor('ollama')!;
  const ollamaHostRaw = env['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';
  const ollamaHostUrl = normalizeOllamaBaseURL(ollamaHostRaw.startsWith('http') ? ollamaHostRaw : `http://${ollamaHostRaw}`);
  const ollamaLoopback = isLoopbackURL(ollamaHostUrl);
  const ollamaCustomGateway = ollamaLoopback && isCustomLoopbackGateway(ollamaVendor, ollamaHostUrl);
  const ollamaIsLocal = ollamaLoopback && (!ollamaCustomGateway || opts.attestLocalOnly === true);

  const [ollamaRawModels, lmStudioRawModels] = await Promise.all([
    probeOllama(ollamaHostUrl, doFetch, timeoutMs, ollamaLoopback),
    probeOpenAiModels('http://127.0.0.1:1234/v1', doFetch, timeoutMs),
  ]);

  const ollamaChatModels = ollamaRawModels;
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
        name: ollamaIsLocal
          ? vendor.name
          : ollamaCustomGateway
            ? 'Ollama (Custom Loopback Gateway — Unattested)'
            : 'Ollama (Remote)',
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
              ? 'Running (no verified local chat models installed)'
              : ollamaCustomGateway && !opts.attestLocalOnly
                ? `Custom loopback gateway (${ollamaChatModels.length} model${ollamaChatModels.length === 1 ? '' : 's'}) · attest local-only to enable for Local Only matters`
                : `${ollamaIsLocal ? 'Running' : 'Remote server'} · ${ollamaChatModels.length} ${ollamaIsLocal ? 'verified local ' : ''}chat model${ollamaChatModels.length === 1 ? '' : 's'}`,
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

async function probeOllama(
  base: string,
  doFetch: typeof fetch,
  timeoutMs: number,
  verifyLocalViaShow: boolean,
): Promise<VendorModel[] | null> {
  try {
    const clean = base.replace(/\/$/, '');
    const url = clean.startsWith('http') ? clean : `http://${clean}`;
    const res = await doFetch(`${url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { models?: OllamaModelDescriptor[] };
    const candidates = (body.models ?? []).filter(isLocalChatCandidate);
    if (!verifyLocalViaShow) {
      return candidates
        .map(m => (m.name ?? m.model ?? '').trim())
        .filter(Boolean)
        .map(id => ({ id, label: id }));
    }
    const verified = await Promise.all(
      candidates.map(async entry => {
        const id = (entry.name ?? entry.model ?? '').trim();
        if (!id) return null;
        // First inspect `/api/show` to catch Modelfile aliases (`FROM ...:cloud`) and remote descriptors.
        const showCheck = await inspectOllamaModelLocality({
          model: id,
          baseURL: url,
          fetch: doFetch,
          timeoutMs,
        });
        if (!showCheck.verifiedLocal) return null;
        // Also ensure `/api/tags` itself didn't contradict local weights (e.g. remote fields).
        if (
          entry.remote_model ||
          entry.remote_host ||
          (entry.details?.parent_model && !inspectOllamaModelDescriptor(id, entry).verifiedLocal)
        ) {
          return null;
        }
        return { id, label: id } as VendorModel;
      }),
    );
    return verified.filter((m): m is VendorModel => m !== null);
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
