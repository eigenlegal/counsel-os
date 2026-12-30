import type { ReasoningEffort } from '@counsel-os/contracts';

type JsonValue = null | string | number | boolean | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue | undefined };
export type ReasoningProviderOptions = Record<string, JsonObject>;

type ActiveEffort = Exclude<ReasoningEffort, 'default'>;

const ANTHROPIC_BUDGET_TOKENS: Readonly<Record<ActiveEffort, number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
};

const GEMINI_25_BUDGET_TOKENS: Readonly<Record<ActiveEffort, number>> = {
  low: 1_024,
  medium: 8_192,
  high: 24_576,
};

const DEEPSEEK_EFFORT_MAP: Readonly<Record<ActiveEffort, 'low' | 'high' | 'max'>> = {
  low: 'low',
  medium: 'high',
  high: 'max',
};

function isOpenAiReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (lower.includes('-chat')) return false;
  return /^(?:o[134](?:$|[-.])|gpt-5(?:$|[-.])|codex-)/.test(lower);
}

function isAnthropicAdaptiveModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  // Claude 4.6+, 4.7+, and 5.x support adaptive thinking + effort
  return /claude-(?:opus|sonnet|haiku)-(?:4-[6-9]|4\.[6-9]|[5-9])/.test(lower) ||
    /claude-(?:4-[6-9]|4\.[6-9]|[5-9])-(?:opus|sonnet|haiku)/.test(lower);
}

function isAnthropicThinkingModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (isAnthropicAdaptiveModel(lower)) return true;
  // Claude 3.7 and Claude 4.0–4.5 support budget-based extended thinking
  return (
    /claude-3[-.]7/.test(lower) ||
    /claude-(?:opus|sonnet|haiku)-4(?:$|[-.])/.test(lower) ||
    /claude-4(?:[-.]|$)/.test(lower)
  );
}

function isGemini3OrNewer(model: string): boolean {
  const lower = model.trim().toLowerCase().replace(/^models\//, '');
  if (/(?:^|[-_.])(tts|image|audio|embed|embedding)(?:$|[-_.])/.test(lower)) return false;
  return (
    /^gemini-[3-9](?:$|[-.])/.test(lower) ||
    lower === 'gemini-pro-latest' ||
    lower === 'gemini-flash-latest'
  );
}

function isGemini25ThinkingModel(model: string): boolean {
  const lower = model.trim().toLowerCase().replace(/^models\//, '');
  if (/(?:^|[-_.])(tts|image|audio|embed|embedding)(?:$|[-_.])/.test(lower)) return false;
  return /^gemini-2\.5-(?:pro|flash)/.test(lower);
}

function isXaiReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (lower.includes('non-reasoning')) return false;
  return /^grok-(?:3-mini|4(?:$|[-.]))/.test(lower);
}

function isDeepSeekReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.includes('reasoner') || /(?:^|[-_/])r1(?:$|[-_.])/.test(lower);
}

function isGroqReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return (
    lower.includes('qwen3') ||
    lower.includes('qwq') ||
    lower.includes('deepseek-r1') ||
    lower.includes('gpt-oss')
  );
}

function isOpenRouterReasoningModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  const slash = lower.indexOf('/');
  const upstreamVendor = slash > 0 ? lower.slice(0, slash) : '';
  const innerModel = slash > 0 ? lower.slice(slash + 1) : lower;
  if (upstreamVendor === 'openai') return isOpenAiReasoningModel(innerModel);
  if (upstreamVendor === 'anthropic') return isAnthropicThinkingModel(innerModel);
  if (upstreamVendor === 'google') return isGemini3OrNewer(innerModel) || isGemini25ThinkingModel(innerModel);
  if (upstreamVendor === 'x-ai' || upstreamVendor === 'xai') return isXaiReasoningModel(innerModel);
  if (upstreamVendor === 'deepseek') return isDeepSeekReasoningModel(innerModel);
  return (
    isOpenAiReasoningModel(innerModel) ||
    isAnthropicThinkingModel(innerModel) ||
    isGemini3OrNewer(innerModel) ||
    isGemini25ThinkingModel(innerModel) ||
    isDeepSeekReasoningModel(innerModel)
  );
}

/**
 * Returns true when the given vendor + model supports reasoning/thinking effort
 * controls without causing an API validation error.
 */
export function supportsReasoningEffort(vendor: string, model: string): boolean {
  switch (vendor) {
    case 'openai':
    case 'azure':
      return isOpenAiReasoningModel(model);
    case 'anthropic':
      return isAnthropicThinkingModel(model);
    case 'google':
    case 'vertex':
      return isGemini3OrNewer(model) || isGemini25ThinkingModel(model);
    case 'bedrock':
      return isAnthropicThinkingModel(model);
    case 'xai':
      return isXaiReasoningModel(model);
    case 'deepseek':
      return isDeepSeekReasoningModel(model);
    case 'groq':
      return isGroqReasoningModel(model);
    case 'openrouter':
      return isOpenRouterReasoningModel(model);
    default:
      return false;
  }
}

/**
 * Maps Counsel OS's neutral `ReasoningEffort` (`default` | `low` | `medium` | `high`)
 * to each provider's native Vercel AI SDK `providerOptions`, safely returning
 * `undefined` for `default` or for models that do not support reasoning controls.
 */
export function buildReasoningProviderOptions(
  vendor: string,
  model: string,
  effort: ReasoningEffort | undefined,
): ReasoningProviderOptions | undefined {
  if (!effort || effort === 'default') return undefined;
  if (!supportsReasoningEffort(vendor, model)) return undefined;

  switch (vendor) {
    case 'openai':
      return { openai: { reasoningEffort: effort } };
    case 'azure':
      return {
        openai: { reasoningEffort: effort },
        azure: { reasoningEffort: effort },
      };
    case 'anthropic':
      if (isAnthropicAdaptiveModel(model)) {
        return {
          anthropic: {
            thinking: { type: 'adaptive' },
            effort,
          },
        };
      }
      return {
        anthropic: {
          thinking: {
            type: 'enabled',
            budgetTokens: ANTHROPIC_BUDGET_TOKENS[effort],
          },
        },
      };
    case 'google':
    case 'vertex': {
      const thinkingConfig: JsonObject = isGemini3OrNewer(model)
        ? { thinkingLevel: effort }
        : { thinkingBudget: GEMINI_25_BUDGET_TOKENS[effort] };
      return vendor === 'vertex'
        ? { vertex: { thinkingConfig }, google: { thinkingConfig } }
        : { google: { thinkingConfig } };
    }
    case 'bedrock':
      if (isAnthropicAdaptiveModel(model)) {
        return {
          bedrock: {
            reasoningConfig: {
              type: 'adaptive',
              maxReasoningEffort: effort,
            },
          },
        };
      }
      return {
        bedrock: {
          reasoningConfig: {
            type: 'enabled',
            budgetTokens: ANTHROPIC_BUDGET_TOKENS[effort],
          },
        },
      };
    case 'xai':
      return { xai: { reasoningEffort: effort } };
    case 'deepseek':
      return {
        deepseek: {
          thinking: { type: 'enabled' },
          reasoningEffort: DEEPSEEK_EFFORT_MAP[effort],
        },
      };
    case 'groq':
      return { groq: { reasoningEffort: effort } };
    case 'openrouter':
      return { openrouter: { reasoning: { effort } } };
    default:
      return undefined;
  }
}
