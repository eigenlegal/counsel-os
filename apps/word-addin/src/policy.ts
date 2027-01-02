import type { MatterLocality } from '@counsel-os/contracts';

export interface ProviderSummary {
  id: string;
  vendor?: string;
  model?: string;
  locality: 'local' | 'enterprise' | 'cloud';
  enterpriseApproved?: boolean;
  available: boolean;
  reason?: string;
}

export interface PrivacyBadgeInfo {
  locality: MatterLocality;
  label: string;
  shortLabel: string;
  tone: 'local' | 'enterprise' | 'standard';
  description: string;
}

export function privacyBadgeInfo(locality: MatterLocality): PrivacyBadgeInfo {
  switch (locality) {
    case 'local_only':
      return {
        locality,
        label: 'Local Only',
        shortLabel: 'Local Only',
        tone: 'local',
        description: 'Zero cloud egress. Only verified local loopback models (Ollama / LM Studio) and local deterministic QA are permitted.',
      };
    case 'enterprise_only':
      return {
        locality,
        label: 'Enterprise Cloud Only',
        shortLabel: 'Enterprise Only',
        tone: 'enterprise',
        description: 'Restricted to local models and firm-configured enterprise clouds (Azure OpenAI, AWS Bedrock, Vertex AI).',
      };
    case 'standard':
    default:
      return {
        locality: 'standard',
        label: 'Standard',
        shortLabel: 'Standard',
        tone: 'standard',
        description: 'Any configured AI provider is permitted for this matter.',
      };
  }
}

export interface ProviderPolicyCheck {
  allowed: boolean;
  reason?: string;
}

/**
 * Fail-closed client-side mirror of the daemon's provider locality policy check.
 * Daemon enforces the authoritative live check pre-dispatch; this prevents accidental
 * dispatch attempts and clearly explains why a provider is blocked in the task pane.
 */
export function evaluateProviderForLocality(
  locality: MatterLocality,
  provider: ProviderSummary | null | undefined,
): ProviderPolicyCheck {
  if (!provider) {
    return {
      allowed: false,
      reason:
        locality === 'local_only'
          ? 'No verified local AI model is configured. Configure a local Ollama or LM Studio model in Counsel OS to run AI actions on this Local Only matter (Mechanical QA still runs locally).'
          : 'No AI provider is selected or available.',
    };
  }

  if (!provider.available) {
    return {
      allowed: false,
      reason: provider.reason || `Provider "${provider.id}" is currently unavailable.`,
    };
  }

  if (locality === 'local_only' && provider.locality !== 'local') {
    return {
      allowed: false,
      reason: `Blocked by Local Only policy: "${provider.id}" is a ${provider.locality} provider. Select a verified local model (Ollama / LM Studio) or use local Mechanical QA.`,
    };
  }

  if (locality === 'enterprise_only' && provider.locality === 'cloud') {
    return {
      allowed: false,
      reason: `Blocked by Enterprise Cloud Only policy: "${provider.id}" is a standard cloud provider. Select an enterprise cloud or local model.`,
    };
  }

  return { allowed: true };
}
