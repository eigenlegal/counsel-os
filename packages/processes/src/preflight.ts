import type { MatterLocality } from '@counsel-os/contracts';
import {
  isProviderAllowedByLocality,
  type ProviderDriver,
  type ProviderRouter,
} from '@counsel-os/providers';
import type { SemanticExtractor } from './semantic-extractor';

/**
 * - `ready`: a permitted model will read the documents.
 * - `no_provider`: no model is configured.
 * - `no_allowed_provider`: models are configured, but the privacy policy blocks all of them.
 * - `requested_provider_blocked`: the selected model is blocked by the privacy policy.
 * - `requested_provider_unknown`: the selected model is not configured.
 * - `matter_not_permitted`: a conflict wall or the advisory mode blocks all work on the matter.
 */
export type PreflightCode =
  | 'ready'
  | 'no_provider'
  | 'no_allowed_provider'
  | 'requested_provider_blocked'
  | 'requested_provider_unknown'
  | 'matter_not_permitted';

export interface PreflightProvider {
  id: string;
  vendor: string;
  locality: 'local' | 'cloud';
  allowed: boolean;
  blockedReason?: string;
}

export interface ProcessPreflight {
  matterId: string;
  /** The stricter of the matter policy and the vault policy. */
  effectiveLocality: MatterLocality;
  code: PreflightCode;
  /** The model that `process.run` will use. Absent when no permitted model is available. */
  selected?: { id: string; locality: 'local' | 'cloud' };
  reason?: string;
  providers: PreflightProvider[];
}

export function blockedByLocalityReason(locality: MatterLocality): string {
  return locality === 'local_only'
    ? 'This matter stays on your computer, so cloud models are blocked.'
    : 'This matter permits only local models and enterprise cloud models (Azure OpenAI, Bedrock, Vertex AI).';
}

/** Decides which model a run will use. It reads configuration only and sends nothing to a model. */
export function computeProcessPreflight(opts: {
  matterId: string;
  effectiveLocality: MatterLocality;
  requestedProviderId?: string;
  router?: ProviderRouter;
  provider?: ProviderDriver;
  explicitExtractor?: SemanticExtractor;
}): ProcessPreflight {
  const { matterId, effectiveLocality, requestedProviderId } = opts;
  const base = { matterId, effectiveLocality };

  if (opts.explicitExtractor) {
    const avail = opts.explicitExtractor.canRunForLocality(effectiveLocality);
    const id = avail.providerId ?? opts.explicitExtractor.id;
    const locality = avail.modelLocality ?? 'cloud';
    const reason = avail.reason ?? blockedByLocalityReason(effectiveLocality);
    return {
      ...base,
      code: avail.allowed ? 'ready' : 'no_allowed_provider',
      ...(avail.allowed ? { selected: { id, locality } } : { reason }),
      providers: [
        {
          id,
          vendor: opts.explicitExtractor.kind,
          locality,
          allowed: avail.allowed,
          ...(avail.allowed ? {} : { blockedReason: reason }),
        },
      ],
    };
  }

  const drivers = opts.router?.list() ?? (opts.provider ? [opts.provider] : []);
  const providers = drivers.map((d): PreflightProvider => {
    const allowed = isProviderAllowedByLocality(d, effectiveLocality);
    return {
      id: d.id,
      vendor: d.vendor,
      locality: d.capabilities.locality,
      allowed,
      ...(allowed ? {} : { blockedReason: blockedByLocalityReason(effectiveLocality) }),
    };
  });

  if (requestedProviderId) {
    const requested = providers.find(p => p.id === requestedProviderId);
    if (!requested) {
      return {
        ...base,
        code: 'requested_provider_unknown',
        reason: `The model "${requestedProviderId}" is not configured in this vault.`,
        providers,
      };
    }
    if (!requested.allowed) {
      return { ...base, code: 'requested_provider_blocked', reason: requested.blockedReason, providers };
    }
    return { ...base, code: 'ready', selected: { id: requested.id, locality: requested.locality }, providers };
  }

  if (providers.length === 0) {
    return { ...base, code: 'no_provider', reason: 'No AI model is configured in this vault.', providers };
  }
  const allowed = providers.filter(p => p.allowed);
  if (allowed.length === 0) {
    return {
      ...base,
      code: 'no_allowed_provider',
      reason: blockedByLocalityReason(effectiveLocality),
      providers,
    };
  }
  // The router selects the model, so the UI always shows the model that the run uses.
  const driver = opts.router?.route({ locality: effectiveLocality }).driver ?? opts.provider!;
  return {
    ...base,
    code: 'ready',
    selected: { id: driver.id, locality: driver.capabilities.locality },
    providers,
  };
}
