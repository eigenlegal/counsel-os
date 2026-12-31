import type { ReasoningEffort } from '@counsel-os/contracts';
import { anthropicModelCapabilities } from '@ai-sdk/anthropic';
import { openaiModelCapabilities } from '@ai-sdk/openai';

type JsonValue = null | string | number | boolean | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue | undefined };
export type ReasoningProviderOptions = Record<string, JsonObject>;

export type ActiveReasoningEffort = Exclude<ReasoningEffort, 'default'>;

const ALL_EFFORTS: readonly ActiveReasoningEffort[] = ['low', 'medium', 'high'];
const LOW_MEDIUM_EFFORTS: readonly ActiveReasoningEffort[] = ['low', 'medium'];
const MEDIUM_HIGH_EFFORTS: readonly ActiveReasoningEffort[] = ['medium', 'high'];
const LOW_HIGH_EFFORTS: readonly ActiveReasoningEffort[] = ['low', 'high'];
const HIGH_ONLY_EFFORTS: readonly ActiveReasoningEffort[] = ['high'];

const ANTHROPIC_BUDGET_TOKENS: Readonly<Record<ActiveReasoningEffort, number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
};

const GEMINI_25_BUDGET_TOKENS: Readonly<Record<ActiveReasoningEffort, number>> = {
  low: 1_024,
  medium: 8_192,
  high: 24_576,
};

const DEEPSEEK_EFFORT_MAP: Readonly<Record<ActiveReasoningEffort, 'low' | 'high' | 'max'>> = {
  low: 'low',
  medium: 'high',
  high: 'max',
};

function filterToActiveEfforts(raw: readonly string[] | undefined): ActiveReasoningEffort[] {
  if (!raw || raw.length === 0) return [];
  const out: ActiveReasoningEffort[] = [];
  for (const level of ALL_EFFORTS) {
    if (raw.includes(level)) out.push(level);
  }
  return out;
}

/**
 * Clamps a requested effort level to the nearest value supported by the model.
 * On an equidistant tie (e.g., `'medium'` against `['low', 'high']`), prefers
 * the higher tier (`'high'`). Returns `undefined` when the model supports none.
 */
function clampEffort(
  effort: ActiveReasoningEffort,
  supported: readonly ActiveReasoningEffort[],
): ActiveReasoningEffort | undefined {
  if (supported.length === 0) return undefined;
  if (supported.includes(effort)) return effort;
  const targetIdx = ALL_EFFORTS.indexOf(effort);
  let best: ActiveReasoningEffort = supported[0]!;
  let bestDist = Infinity;
  for (const candidate of supported) {
    const idx = ALL_EFFORTS.indexOf(candidate);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist || (dist === bestDist && idx > ALL_EFFORTS.indexOf(best))) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

type OpenAiCapabilitiesLookup = (id: string) =>
  | {
      endpoints?: {
        responses?: { capabilities?: { reasoning?: { support?: boolean; efforts?: readonly string[] } } };
        chat?: { capabilities?: { reasoning?: { support?: boolean; efforts?: readonly string[] } } };
      };
    }
  | undefined;

type AnthropicCapabilitiesLookup = (id: string) =>
  | {
      endpoints?: {
        messages?: {
          capabilities?: {
            reasoning?: {
              support?: boolean;
              adaptive?: boolean;
              budget?: boolean;
              efforts?: readonly string[];
            };
          };
        };
      };
    }
  | undefined;

const lookupOpenAiCapabilities = openaiModelCapabilities as unknown as OpenAiCapabilitiesLookup;
const lookupAnthropicCapabilities = anthropicModelCapabilities as unknown as AnthropicCapabilitiesLookup;

function resolveOpenAiEfforts(model: string): readonly ActiveReasoningEffort[] {
  const lower = model.trim().toLowerCase();
  if (!lower) return [];

  // Prefer the installed @ai-sdk/openai capability table (exact ID or dated snapshot base).
  const strippedDate = lower.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const candidates = strippedDate !== lower ? [lower, strippedDate] : [lower];
  for (const candidate of candidates) {
    const entry = lookupOpenAiCapabilities(candidate);
    const reasoning =
      entry?.endpoints?.responses?.capabilities?.reasoning ?? entry?.endpoints?.chat?.capabilities?.reasoning;
    if (reasoning) {
      if (reasoning.support !== true) return [];
      return filterToActiveEfforts(reasoning.efforts);
    }
  }

  // Version-tolerant fallback for o-series, codex, and future gpt-5+ / gpt-6+ / gpt-7+ snapshots.
  if (lower.includes('-chat')) return [];
  if (/^o1-(?:mini|preview)(?:$|[-.])/.test(lower)) return [];
  if (/^gpt-5-pro(?:$|[-.])/.test(lower)) return HIGH_ONLY_EFFORTS;
  if (/^gpt-5\.[2-9]-pro(?:$|[-.])/.test(lower)) return MEDIUM_HIGH_EFFORTS;
  if (/^(?:o[134](?:$|[-.])|gpt-(?:[5-9]|[1-9]\d)(?:$|[-.])|codex-)/.test(lower)) {
    return ALL_EFFORTS;
  }
  return [];
}

interface AnthropicReasoningResolution {
  mode: 'adaptive' | 'budget';
  efforts: readonly ActiveReasoningEffort[];
}

function normalizeAnthropicModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z0-9-]+\.)*anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '');
}

function resolveAnthropicReasoning(model: string): AnthropicReasoningResolution | null {
  const normalized = normalizeAnthropicModelId(model);
  if (!normalized) return null;

  // Normalize dot-separated minor versions (e.g. OpenRouter `claude-sonnet-4.5` -> `claude-sonnet-4-5`)
  // and dated snapshots (e.g. `claude-opus-4-6-20260201` -> `claude-opus-4-6`) for SDK lookup.
  const dashedVersion = normalized.replace(/(\d)\.(\d)/g, '$1-$2');
  const strippedDate = dashedVersion.replace(/-\d{8}$/, '');
  const candidates = [...new Set([normalized, dashedVersion, strippedDate])];

  for (const candidate of candidates) {
    const entry = lookupAnthropicCapabilities(candidate);
    const reasoning = entry?.endpoints?.messages?.capabilities?.reasoning;
    if (reasoning) {
      if (reasoning.support !== true) return null;
      if (reasoning.adaptive) {
        const efforts = filterToActiveEfforts(reasoning.efforts);
        if (efforts.length > 0) return { mode: 'adaptive', efforts };
      }
      if (reasoning.budget) {
        return { mode: 'budget', efforts: ALL_EFFORTS };
      }
      return null;
    }
  }

  // Version-tolerant fallback for Claude 4.6+ / 5+ / 6+ across all families (opus, sonnet, haiku, fable, etc.)
  if (
    /claude-[a-z]+-(?:4[-.][6-9]|[5-9]|[1-9]\d)(?:$|[-.])/.test(normalized) ||
    /claude-(?:4[-.][6-9]|[5-9]|[1-9]\d)-[a-z]+(?:$|[-.])/.test(normalized)
  ) {
    return { mode: 'adaptive', efforts: ALL_EFFORTS };
  }

  // Claude 3.7 and Claude 4.0–4.5 support budget-based extended thinking.
  if (
    /claude-3[-.]7(?:$|[-.])/.test(normalized) ||
    /claude-[a-z]+-4(?:$|[-.][0-5](?:$|[-.])|-\d{8})/.test(normalized) ||
    /claude-4(?:$|[-.])/.test(normalized)
  ) {
    return { mode: 'budget', efforts: ALL_EFFORTS };
  }

  return null;
}

interface GoogleReasoningResolution {
  mode: 'level' | 'budget';
  efforts: readonly ActiveReasoningEffort[];
}

function resolveGoogleReasoning(model: string): GoogleReasoningResolution | null {
  const lower = model.trim().toLowerCase().replace(/^models\//, '');
  if (!lower) return null;
  if (/(?:^|[-_.])(tts|image|audio|embed|embedding|transcribe|translate)(?:$|[-_.])/.test(lower)) {
    return null;
  }

  // Gemini 3+ uses thinkingLevel. Initial gemini-3-pro(-preview) only accepts low and high;
  // gemini-3.1-pro, gemini-3-flash, and newer Gemini 3+/4+ models accept low, medium, and high.
  if (
    /^gemini-(?:[3-9]|[1-9]\d)(?:$|[-.])/.test(lower) ||
    lower === 'gemini-pro-latest' ||
    lower === 'gemini-flash-latest'
  ) {
    if (/^gemini-3(?:\.0)?-pro(?:$|[-.])/.test(lower)) {
      return { mode: 'level', efforts: LOW_HIGH_EFFORTS };
    }
    return { mode: 'level', efforts: ALL_EFFORTS };
  }

  // Gemini 2.5 Pro / Flash use thinkingBudget.
  if (/^gemini-2\.5-(?:pro|flash)(?:$|[-.])/.test(lower)) {
    return { mode: 'budget', efforts: ALL_EFFORTS };
  }

  return null;
}

function resolveXaiEfforts(model: string): readonly ActiveReasoningEffort[] {
  const lower = model.trim().toLowerCase();
  if (!lower || lower.includes('non-reasoning')) return [];
  // Grok 3 Mini accepts low and high.
  if (/^grok-3-mini(?:$|[-.])/.test(lower)) return LOW_HIGH_EFFORTS;
  // Per xAI reasoning docs summary table, grok-4.3 lists none / low / medium (no high).
  if (/^grok-4\.3(?:$|[-.])/.test(lower)) return LOW_MEDIUM_EFFORTS;
  // grok-4.5, grok-4.6, grok-4.7 (and newer 4.5+ / 5+ reasoning tiers) support low / medium / high.
  // Original grok-4, grok-4-fast-*, and grok-4.20-* do not accept reasoning_effort (HTTP 400).
  if (/^grok-(?:4\.[5-9]|4\.[1-9]\d|(?:[5-9]|[1-9]\d))(?:$|[-.])/.test(lower)) {
    if (/^grok-4\.20(?:$|[-.])/.test(lower)) return [];
    return ALL_EFFORTS;
  }
  return [];
}

function resolveDeepSeekEfforts(model: string): readonly ActiveReasoningEffort[] {
  const lower = model.trim().toLowerCase();
  if (lower.includes('reasoner') || /(?:^|[-_/])r1(?:$|[-_.])/.test(lower)) {
    return ALL_EFFORTS;
  }
  return [];
}

function resolveGroqEfforts(model: string): readonly ActiveReasoningEffort[] {
  const lower = model.trim().toLowerCase();
  // Groq documents low/medium/high reasoning_effort only for GPT-OSS 20B/120B, Qwen 3.8 27B,
  // and Muse Spark Open. Earlier Qwen3 (e.g. qwen/qwen3-32b), QwQ, and DeepSeek R1 distill
  // models on Groq do not accept low/medium/high.
  if (/(?:^|\/)gpt-oss(?:$|[-.])/.test(lower)) return ALL_EFFORTS;
  if (/(?:^|\/)qwen3\.(?:[89]|[1-9]\d)(?:$|[-.])/.test(lower)) return ALL_EFFORTS;
  if (/(?:^|\/)muse-spark-open(?:$|[-.])/.test(lower)) return ALL_EFFORTS;
  return [];
}

function resolveOpenRouterEfforts(model: string): readonly ActiveReasoningEffort[] {
  const lower = model.trim().toLowerCase();
  const slash = lower.indexOf('/');
  const upstreamVendor = slash > 0 ? lower.slice(0, slash) : '';
  const innerModel = slash > 0 ? lower.slice(slash + 1) : lower;

  if (upstreamVendor === 'openai') return resolveOpenAiEfforts(innerModel);
  if (upstreamVendor === 'anthropic') return resolveAnthropicReasoning(innerModel)?.efforts ?? [];
  if (upstreamVendor === 'google') return resolveGoogleReasoning(innerModel)?.efforts ?? [];
  if (upstreamVendor === 'x-ai' || upstreamVendor === 'xai') return resolveXaiEfforts(innerModel);
  if (upstreamVendor === 'deepseek') return resolveDeepSeekEfforts(innerModel);
  if (upstreamVendor === 'groq') return resolveGroqEfforts(innerModel);

  const openAi = resolveOpenAiEfforts(innerModel);
  if (openAi.length > 0) return openAi;
  const anthropic = resolveAnthropicReasoning(innerModel);
  if (anthropic) return anthropic.efforts;
  const google = resolveGoogleReasoning(innerModel);
  if (google) return google.efforts;
  const xai = resolveXaiEfforts(innerModel);
  if (xai.length > 0) return xai;
  return resolveDeepSeekEfforts(innerModel);
}

/**
 * Returns the subset of Counsel OS effort levels (`low`, `medium`, `high`)
 * natively supported by the given vendor + model.
 */
export function supportedReasoningEfforts(vendor: string, model: string): readonly ActiveReasoningEffort[] {
  switch (vendor) {
    case 'openai':
    case 'azure':
      return resolveOpenAiEfforts(model);
    case 'anthropic':
    case 'bedrock':
      return resolveAnthropicReasoning(model)?.efforts ?? [];
    case 'google':
    case 'vertex':
      return resolveGoogleReasoning(model)?.efforts ?? [];
    case 'xai':
      return resolveXaiEfforts(model);
    case 'deepseek':
      return resolveDeepSeekEfforts(model);
    case 'groq':
      return resolveGroqEfforts(model);
    case 'openrouter':
      return resolveOpenRouterEfforts(model);
    default:
      return [];
  }
}

/**
 * Returns true when the given vendor + model supports reasoning/thinking effort
 * controls without causing an API validation error.
 */
export function supportsReasoningEffort(vendor: string, model: string): boolean {
  return supportedReasoningEfforts(vendor, model).length > 0;
}

/**
 * Maps Counsel OS's neutral `ReasoningEffort` (`default` | `low` | `medium` | `high`)
 * to each provider's native Vercel AI SDK `providerOptions`, clamping to the nearest
 * supported value for models with restricted effort sets and safely returning
 * `undefined` for `default` or for models that do not support reasoning controls.
 */
export function buildReasoningProviderOptions(
  vendor: string,
  model: string,
  effort: ReasoningEffort | undefined,
): ReasoningProviderOptions | undefined {
  if (!effort || effort === 'default') return undefined;

  switch (vendor) {
    case 'openai': {
      const clamped = clampEffort(effort, resolveOpenAiEfforts(model));
      if (!clamped) return undefined;
      return { openai: { reasoningEffort: clamped } };
    }
    case 'azure': {
      const clamped = clampEffort(effort, resolveOpenAiEfforts(model));
      if (!clamped) return undefined;
      return {
        openai: { reasoningEffort: clamped },
        azure: { reasoningEffort: clamped },
      };
    }
    case 'anthropic': {
      const resolved = resolveAnthropicReasoning(model);
      if (!resolved) return undefined;
      const clamped = clampEffort(effort, resolved.efforts);
      if (!clamped) return undefined;
      if (resolved.mode === 'adaptive') {
        return {
          anthropic: {
            thinking: { type: 'adaptive' },
            effort: clamped,
          },
        };
      }
      return {
        anthropic: {
          thinking: {
            type: 'enabled',
            budgetTokens: ANTHROPIC_BUDGET_TOKENS[clamped],
          },
        },
      };
    }
    case 'google':
    case 'vertex': {
      const resolved = resolveGoogleReasoning(model);
      if (!resolved) return undefined;
      const clamped = clampEffort(effort, resolved.efforts);
      if (!clamped) return undefined;
      const thinkingConfig: JsonObject =
        resolved.mode === 'level'
          ? { thinkingLevel: clamped }
          : { thinkingBudget: GEMINI_25_BUDGET_TOKENS[clamped] };
      return vendor === 'vertex'
        ? { vertex: { thinkingConfig }, google: { thinkingConfig } }
        : { google: { thinkingConfig } };
    }
    case 'bedrock': {
      const resolved = resolveAnthropicReasoning(model);
      if (!resolved) return undefined;
      const clamped = clampEffort(effort, resolved.efforts);
      if (!clamped) return undefined;
      if (resolved.mode === 'adaptive') {
        return {
          bedrock: {
            reasoningConfig: {
              type: 'adaptive',
              maxReasoningEffort: clamped,
            },
          },
        };
      }
      return {
        bedrock: {
          reasoningConfig: {
            type: 'enabled',
            budgetTokens: ANTHROPIC_BUDGET_TOKENS[clamped],
          },
        },
      };
    }
    case 'xai': {
      const clamped = clampEffort(effort, resolveXaiEfforts(model));
      if (!clamped) return undefined;
      return { xai: { reasoningEffort: clamped } };
    }
    case 'deepseek': {
      const clamped = clampEffort(effort, resolveDeepSeekEfforts(model));
      if (!clamped) return undefined;
      return {
        deepseek: {
          thinking: { type: 'enabled' },
          reasoningEffort: DEEPSEEK_EFFORT_MAP[clamped],
        },
      };
    }
    case 'groq': {
      const clamped = clampEffort(effort, resolveGroqEfforts(model));
      if (!clamped) return undefined;
      return { groq: { reasoningEffort: clamped } };
    }
    case 'openrouter': {
      const clamped = clampEffort(effort, resolveOpenRouterEfforts(model));
      if (!clamped) return undefined;
      return { openrouter: { reasoning: { effort: clamped } } };
    }
    default:
      return undefined;
  }
}
