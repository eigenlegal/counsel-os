import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, RefreshCw, Search } from 'lucide-react';
import type {
  LiveModelsResult,
  MatterLocality,
  ProviderCapabilityReport,
  ReasoningEffort,
  VendorModel,
} from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { Badge, Button, SelectField } from './ui/primitives';

export interface HeaderProviderInfo {
  id: string;
  vendor: string;
  locality: string;
  capabilities?: { auth?: string };
}

interface HeaderModelPickerProps {
  client: CounselClient;
  selectedProvider: string;
  allowedProviders: HeaderProviderInfo[];
  probeReports: ProviderCapabilityReport[];
  effectiveLocality: MatterLocality;
  friendlyLabel: (p: HeaderProviderInfo) => string;
  onSelectProvider: (providerId: string) => void;
  onProviderConfigured: (providerId: string) => Promise<void>;
}

const ENTERPRISE_VENDORS = new Set(['azure', 'bedrock', 'vertex']);
const LOCAL_VENDORS = new Set(['ollama', 'lmstudio']);

function isVendorPermittedForLocality(vendor: string, locality: MatterLocality, report?: ProviderCapabilityReport): boolean {
  if (locality === 'standard') return true;
  if (locality === 'local_only') {
    if (report) return report.locality === 'local';
    return LOCAL_VENDORS.has(vendor);
  }
  // enterprise_only: local or enterprise cloud
  if (report?.locality === 'local') return true;
  return LOCAL_VENDORS.has(vendor) || ENTERPRISE_VENDORS.has(vendor);
}

export function resolveSourceProviderId(
  vendor: string,
  activeEntry: HeaderProviderInfo | null,
  allowedProviders: readonly HeaderProviderInfo[],
): string | undefined {
  if (activeEntry && activeEntry.vendor === vendor) return activeEntry.id;
  return allowedProviders.find(p => p.vendor === vendor)?.id;
}

export function buildHeaderListModelsParams(
  vendor: string,
  sourceProviderId: string | undefined,
  fallbackBaseURL: string | undefined,
): { vendor: string; fromProviderId?: string; baseURL?: string } {
  if (sourceProviderId) {
    return { vendor, fromProviderId: sourceProviderId };
  }
  return {
    vendor,
    ...(fallbackBaseURL ? { baseURL: fallbackBaseURL } : {}),
  };
}

export function buildHeaderConfigureParams(
  vendor: string,
  modelId: string,
  sourceProviderId: string | undefined,
  fallbackBaseURL: string | undefined,
): { id: string; fromProviderId?: string; baseURL?: string; makeDefault: true } {
  const id = `${vendor}/${modelId}`;
  if (sourceProviderId) {
    return { id, fromProviderId: sourceProviderId, makeDefault: true };
  }
  return {
    id,
    ...(fallbackBaseURL ? { baseURL: fallbackBaseURL } : {}),
    makeDefault: true,
  };
}

export function buildHeaderReasoningParams(
  reasoningEffort: ReasoningEffort,
  activeThreadId: string | null,
): { reasoningEffort: ReasoningEffort; threadId?: string; persistVaultDefault: boolean } {
  return {
    reasoningEffort,
    ...(activeThreadId ? { threadId: activeThreadId } : {}),
    persistVaultDefault: !activeThreadId,
  };
}

export function HeaderModelPicker({
  client,
  selectedProvider,
  allowedProviders,
  probeReports,
  effectiveLocality,
  friendlyLabel,
  onSelectProvider,
  onProviderConfigured,
}: HeaderModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [activeVendor, setActiveVendor] = useState<string>('');
  const [liveCache, setLiveCache] = useState<Record<string, LiveModelsResult>>({});
  const [loadingVendor, setLoadingVendor] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [switching, setSwitching] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  const activeEntry = useMemo(
    () => allowedProviders.find(p => p.id === selectedProvider) ?? allowedProviders[0] ?? null,
    [allowedProviders, selectedProvider],
  );

  // Connected vendors that are permitted under the active matter's locality policy
  const connectedVendors = useMemo(() => {
    const map = new Map<string, { vendor: string; label: string; baseURL?: string }>();
    for (const p of allowedProviders) {
      const report = probeReports.find(r => r.vendor === p.vendor);
      // allowedProviders is already filtered for the active matter's locality (including local loopback openai-compatible rows)
      if (!map.has(p.vendor)) {
        map.set(p.vendor, {
          vendor: p.vendor,
          label: report?.name ?? p.vendor,
          baseURL: report?.baseURL,
        });
      }
    }
    for (const r of probeReports) {
      if (!r.configured) continue;
      if (!isVendorPermittedForLocality(r.vendor, effectiveLocality, r)) continue;
      if (!map.has(r.vendor)) {
        map.set(r.vendor, {
          vendor: r.vendor,
          label: r.name,
          baseURL: r.baseURL,
        });
      }
    }
    return [...map.values()];
  }, [allowedProviders, probeReports, effectiveLocality]);

  const activeSourceProviderId = useMemo(
    () => (activeVendor ? resolveSourceProviderId(activeVendor, activeEntry, allowedProviders) : undefined),
    [activeVendor, activeEntry, allowedProviders],
  );

  const activeCacheKey = activeVendor ? `${activeVendor}::${activeSourceProviderId ?? ''}` : '';

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const currentVendor = activeEntry?.vendor;
    if (currentVendor && connectedVendors.some(v => v.vendor === currentVendor)) {
      setActiveVendor(prev => (prev && connectedVendors.some(v => v.vendor === prev) ? prev : currentVendor));
    } else if (connectedVendors[0]) {
      setActiveVendor(prev => (prev && connectedVendors.some(v => v.vendor === prev) ? prev : connectedVendors[0]!.vendor));
    }
  }, [open, activeEntry, connectedVendors]);

  async function fetchLiveModels(vendor: string, sourceProviderId?: string) {
    if (!vendor) return;
    const info = connectedVendors.find(v => v.vendor === vendor);
    const cacheKey = `${vendor}::${sourceProviderId ?? ''}`;
    setLoadingVendor(cacheKey);
    setErrorMsg('');
    try {
      const res = await client.call<LiveModelsResult>(
        'providers.listModels',
        buildHeaderListModelsParams(vendor, sourceProviderId, info?.baseURL),
      );
      setLiveCache(prev => ({ ...prev, [cacheKey]: res }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingVendor(prev => (prev === cacheKey ? null : prev));
    }
  }

  useEffect(() => {
    if (!open || !activeVendor || !activeCacheKey) return;
    if (!liveCache[activeCacheKey] && loadingVendor !== activeCacheKey) {
      void fetchLiveModels(activeVendor, activeSourceProviderId);
    }
  }, [open, activeVendor, activeSourceProviderId, activeCacheKey]);

  async function activateModel(vendor: string, modelId: string) {
    const trimmed = modelId.trim();
    if (!vendor || !trimmed) return;
    const fullId = `${vendor}/${trimmed}`;
    const alreadyConfigured = allowedProviders.find(p => p.id === fullId);
    if (alreadyConfigured) {
      onSelectProvider(fullId);
      setOpen(false);
      return;
    }
    setSwitching(true);
    setErrorMsg('');
    try {
      const info = connectedVendors.find(v => v.vendor === vendor);
      const sourceProviderId = resolveSourceProviderId(vendor, activeEntry, allowedProviders);
      const res = await client.call<{ id: string; locality: string }>(
        'providers.configure',
        buildHeaderConfigureParams(vendor, trimmed, sourceProviderId, info?.baseURL),
      );
      await onProviderConfigured(res.id);
      setCustomModelId('');
      setOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitching(false);
    }
  }

  const activeLive = activeCacheKey ? liveCache[activeCacheKey] : undefined;
  const filteredModels: VendorModel[] = useMemo(() => {
    const base = activeLive?.models ?? probeReports.find(r => r.vendor === activeVendor)?.models ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      m => m.id.toLowerCase().includes(q) || (m.label ?? '').toLowerCase().includes(q),
    );
  }, [activeLive, probeReports, activeVendor, search]);

  return (
    <div className="model-picker-root" ref={rootRef}>
      <button
        type="button"
        className="ui-select-trigger model-picker-trigger"
        aria-label="Active AI model"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setErrorMsg('');
          setOpen(v => !v);
        }}
      >
        <span className="model-picker-trigger-label">
          {activeEntry ? friendlyLabel(activeEntry) : 'Select model…'}
        </span>
        <ChevronDown size={14} className="ui-select-icon" aria-hidden="true" />
      </button>

      {open && (
        <div className="model-picker-popover" role="dialog" aria-label="Choose AI model">
          {allowedProviders.length > 0 && (
            <div className="model-picker-section">
              <div className="model-picker-section-title">Configured Models</div>
              <div className="model-picker-list">
                {allowedProviders.map(p => {
                  const isSelected = activeEntry?.id === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`model-picker-item ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => {
                        onSelectProvider(p.id);
                        setOpen(false);
                      }}
                    >
                      <span className="model-picker-item-text">{friendlyLabel(p)}</span>
                      {isSelected && <Check size={13} />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {connectedVendors.length > 0 && (
            <div className="model-picker-section">
              <div className="model-picker-section-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="model-picker-section-title">Switch Model</span>
                  {activeLive && (
                    <Badge tone={activeLive.source === 'live' ? 'local' : 'neutral'}>
                      {activeLive.source === 'live' ? `Live · ${activeLive.models.length}` : 'Fallback'}
                    </Badge>
                  )}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!activeVendor || loadingVendor === activeCacheKey}
                  onClick={() => void fetchLiveModels(activeVendor, activeSourceProviderId)}
                  title="Refresh live models from provider"
                >
                  <RefreshCw size={12} className={loadingVendor === activeCacheKey ? 'spin' : undefined} />
                  {loadingVendor === activeCacheKey ? 'Refreshing…' : 'Refresh'}
                </Button>
              </div>

              {connectedVendors.length > 1 && (
                <SelectField
                  aria-label="Connected provider"
                  value={activeVendor}
                  onValueChange={v => {
                    setActiveVendor(v);
                    setSearch('');
                    setErrorMsg('');
                  }}
                  options={connectedVendors.map(v => ({ value: v.vendor, label: v.label }))}
                />
              )}

              <div className="model-picker-search-wrap">
                <Search size={13} className="model-picker-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="ui-input model-picker-search"
                  aria-label="Filter models"
                  placeholder="Filter models…"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                />
              </div>

              {activeLive?.warning && (
                <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.4 }}>
                  {activeLive.warning}
                </div>
              )}

              <div className="model-picker-list model-picker-list-scroll">
                {filteredModels.length === 0 ? (
                  <div className="muted" style={{ fontSize: 12, padding: '6px 8px' }}>
                    {loadingVendor === activeCacheKey
                      ? 'Loading models from provider…'
                      : 'No matching models. Enter a custom model ID below.'}
                  </div>
                ) : (
                  filteredModels.map(m => {
                    const fullId = `${activeVendor}/${m.id}`;
                    const isSelected = activeEntry?.id === fullId;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        disabled={switching}
                        className={`model-picker-item ${isSelected ? 'is-selected' : ''}`}
                        onClick={() => void activateModel(activeVendor, m.id)}
                      >
                        <span className="model-picker-item-text" title={m.id}>
                          {m.id}
                        </span>
                        {isSelected && <Check size={13} />}
                      </button>
                    );
                  })
                )}
              </div>

              <form
                className="model-picker-custom-row"
                onSubmit={e => {
                  e.preventDefault();
                  void activateModel(activeVendor, customModelId);
                }}
              >
                <input
                  type="text"
                  className="ui-input"
                  style={{ flex: 1, fontSize: 12, padding: '5px 8px' }}
                  aria-label="Custom model ID"
                  placeholder="Custom model ID…"
                  value={customModelId}
                  onChange={e => setCustomModelId(e.target.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={switching || !activeVendor || !customModelId.trim()}
                >
                  {switching ? '…' : 'Use'}
                </Button>
              </form>
            </div>
          )}

          {errorMsg && (
            <div className="onboard-error" role="alert" style={{ fontSize: 12 }}>
              {errorMsg}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
