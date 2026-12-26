import { isLoopbackURL, type ProviderCapabilityReport, type VendorModel } from '@counsel-os/contracts';
import { keyStateFor, type SecretStore } from '@counsel-os/platform';
import { createLoopbackNoProxyFetch, normalizeOllamaBaseURL, VENDOR_CATALOG } from './catalog';

export interface ProbeOptions {
  secrets?: SecretStore;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Provider-neutral capability probe. Discovers local servers (Ollama, LM Studio),
 * Keychain/env API keys across all hosted vendors, and enterprise cloud configs
 * without assuming Claude or any single vendor.
 */
export async function probeProviders(opts: ProbeOptions = {}): Promise<ProviderCapabilityReport[]> {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? createLoopbackNoProxyFetch();
  const timeoutMs = opts.timeoutMs ?? 1200;

  const ollamaHostRaw = env['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';
  const ollamaHostUrl = normalizeOllamaBaseURL(ollamaHostRaw.startsWith('http') ? ollamaHostRaw : `http://${ollamaHostRaw}`);
  const ollamaIsLocal = isLoopbackURL(ollamaHostUrl);

  const [ollamaModels, lmStudioModels] = await Promise.all([
    probeOllama(ollamaHostUrl, doFetch, timeoutMs),
    probeOpenAiModels('http://127.0.0.1:1234/v1', doFetch, timeoutMs),
  ]);

  const reports: ProviderCapabilityReport[] = [];
  for (const vendor of VENDOR_CATALOG) {
    if (vendor.prefix === 'ollama') {
      reports.push({
        vendor: vendor.prefix,
        name: ollamaIsLocal ? vendor.name : 'Ollama (Remote)',
        group: ollamaIsLocal ? vendor.group : 'hosted',
        available: ollamaModels !== null,
        configured: ollamaModels !== null && ollamaModels.length > 0,
        locality: ollamaIsLocal ? 'local' : 'cloud',
        models: ollamaModels ?? vendor.curatedModels,
        statusMessage:
          ollamaModels === null
            ? 'Not running'
            : ollamaModels.length === 0
              ? 'Running (no models pulled)'
              : `${ollamaIsLocal ? 'Running' : 'Remote server'} · ${ollamaModels.length} model${ollamaModels.length === 1 ? '' : 's'}`,
      });
      continue;
    }
    if (vendor.prefix === 'lmstudio') {
      reports.push({
        vendor: vendor.prefix,
        name: vendor.name,
        group: vendor.group,
        available: lmStudioModels !== null,
        configured: lmStudioModels !== null && lmStudioModels.length > 0,
        locality: 'local',
        models: lmStudioModels ?? [],
        statusMessage:
          lmStudioModels === null
            ? 'Not running'
            : `Running · ${lmStudioModels.length} local model${lmStudioModels.length === 1 ? '' : 's'}`,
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
          ? 'API key saved in Keychain'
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
