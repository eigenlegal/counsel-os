import { InteractionMode, MatterLocality } from '@counsel-os/contracts';
import { parseFrontmatter } from './workspace';

const LOCALITY_RANK: Readonly<Record<MatterLocality, number>> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};
const MODE_RANK: Readonly<Record<InteractionMode, number>> = {
  working: 0,
  supervised: 1,
  advisory: 2,
};

const TRUE_WORDS = new Set(['true', 'yes', 'on', 'y', '1']);
const FALSE_WORDS = new Set(['false', 'no', 'off', 'n', '0']);

type PolicyKey = 'stays_local' | 'locality' | 'interaction_mode';

/** Policy keys by folded name, so `stays-local`, `staysLocal`, and `Stays_Local` are the same key. */
const POLICY_KEYS: Readonly<Record<string, PolicyKey>> = {
  stayslocal: 'stays_local',
  locality: 'locality',
  interactionmode: 'interaction_mode',
};

const LOCALITY_WORDS = new Map<string, MatterLocality>(
  MatterLocality.options.map(v => [foldWord(v), v]),
);

/** Folds case, spaces, hyphens, and underscores: `Local-Only` and `local_only` are the same word. */
function foldWord(raw: string): string {
  return raw.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
}

function policyKeyOf(key: string): PolicyKey | undefined {
  const folded = foldWord(key);
  return Object.hasOwn(POLICY_KEYS, folded) ? POLICY_KEYS[folded] : undefined;
}

function showValue(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function localityDisplay(locality: MatterLocality): string {
  return locality === 'local_only'
    ? 'Local Only'
    : locality === 'enterprise_only'
      ? 'Enterprise Cloud Only'
      : 'Standard';
}

function formatEntries(entries: ReadonlyArray<{ rawKey: string; value: unknown }>): string {
  return entries.map(e => `"${e.rawKey}: ${showValue(e.value)}"`).join(', ');
}

/** Parses a boolean flag. Returns `null` when the value is not a recognized boolean. */
export function parsePolicyBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const word = String(value).trim().toLowerCase();
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return null;
}

/** Parses a locality. Returns `null` when the value is not a recognized locality. */
export function parsePolicyLocality(value: unknown): MatterLocality | null {
  return typeof value === 'string' ? (LOCALITY_WORDS.get(foldWord(value)) ?? null) : null;
}

export interface DocumentPrivacyPolicy {
  /** Strictest declared locality, or `null` when the document declares none. */
  locality: MatterLocality | null;
  /** Strictest declared interaction mode, or `null` when the document declares none. */
  interactionMode: InteractionMode | null;
  /** Warnings for invalid, duplicate, or conflicting policy settings that failed closed or used the strictest value. */
  warnings: string[];
}

/**
 * Reads the privacy policy keys of parsed frontmatter (either a plain object or ordered `[key, value]`
 * entries preserving exact duplicate keys).
 *
 * This is the only reader of `stays_local`, `locality`, and `interaction_mode`. A key that is present
 * with a value that is not recognized fails CLOSED (`local_only` / `advisory`) and adds a warning.
 * Duplicate privacy keys or conflicting `locality` / `stays_local` settings always take the strictest
 * value and add a warning. An absent key adds no policy.
 */
export function readPrivacyPolicy(
  frontmatter: Readonly<Record<string, unknown>> | ReadonlyArray<readonly [string, unknown]>,
): DocumentPrivacyPolicy {
  const policy: DocumentPrivacyPolicy = { locality: null, interactionMode: null, warnings: [] };
  const tightenLocality = (next: MatterLocality) => {
    if (policy.locality === null || LOCALITY_RANK[next] > LOCALITY_RANK[policy.locality]) policy.locality = next;
  };
  const tightenMode = (next: InteractionMode) => {
    if (policy.interactionMode === null || MODE_RANK[next] > MODE_RANK[policy.interactionMode]) {
      policy.interactionMode = next;
    }
  };

  const entries: ReadonlyArray<readonly [string, unknown]> = Array.isArray(frontmatter)
    ? frontmatter
    : Object.entries(frontmatter);

  const localityEntries: Array<{ rawKey: string; value: unknown; parsed: MatterLocality | null }> = [];
  const staysLocalEntries: Array<{ rawKey: string; value: unknown; parsed: boolean | null }> = [];
  const modeEntries: Array<{ rawKey: string; value: unknown; parsed: InteractionMode | null }> = [];

  for (const [rawKey, value] of entries) {
    const key = policyKeyOf(rawKey);
    if (key === 'stays_local') {
      const flag = parsePolicyBoolean(value);
      staysLocalEntries.push({ rawKey, value, parsed: flag });
      if (flag === true) tightenLocality('local_only');
      if (flag === null) {
        tightenLocality('local_only');
        policy.warnings.push(
          `Privacy setting "${rawKey}: ${showValue(value)}" is not valid. The file is treated as Local Only. Use true or false.`,
        );
      }
    } else if (key === 'locality') {
      const locality = parsePolicyLocality(value);
      localityEntries.push({ rawKey, value, parsed: locality });
      tightenLocality(locality ?? 'local_only');
      if (locality === null) {
        policy.warnings.push(
          `Privacy setting "${rawKey}: ${showValue(value)}" is not valid. The file is treated as Local Only. Use standard, enterprise_only, or local_only.`,
        );
      }
    } else if (key === 'interaction_mode') {
      const mode = InteractionMode.safeParse(typeof value === 'string' ? value.trim().toLowerCase() : value);
      modeEntries.push({ rawKey, value, parsed: mode.success ? mode.data : null });
      tightenMode(mode.success ? mode.data : 'advisory');
      if (!mode.success) {
        policy.warnings.push(
          `Setting "${rawKey}: ${showValue(value)}" is not valid. The file is treated as advisory (read-only). Use working, supervised, or advisory.`,
        );
      }
    }
  }

  if (localityEntries.length > 1) {
    policy.warnings.push(
      `Duplicate locality settings in frontmatter (${formatEntries(localityEntries)}). Using the strictest setting (${localityDisplay(policy.locality!)}). Remove duplicate privacy keys.`,
    );
  }
  if (staysLocalEntries.length > 1) {
    const effectiveLabel = policy.locality ? localityDisplay(policy.locality) : 'default';
    policy.warnings.push(
      `Duplicate stays_local settings in frontmatter (${formatEntries(staysLocalEntries)}). Using the strictest setting (${effectiveLabel}). Remove duplicate privacy keys.`,
    );
  }
  if (localityEntries.length > 0 && staysLocalEntries.length > 0) {
    const hasNonLocalLocality = localityEntries.some(e => e.parsed !== null && e.parsed !== 'local_only');
    const hasLocalLocality = localityEntries.some(e => e.parsed === 'local_only');
    const hasStaysLocalTrue = staysLocalEntries.some(e => e.parsed === true);
    const hasStaysLocalFalse = staysLocalEntries.some(e => e.parsed === false);
    if ((hasNonLocalLocality && hasStaysLocalTrue) || (hasLocalLocality && hasStaysLocalFalse)) {
      policy.warnings.push(
        `Conflicting privacy settings in frontmatter (${formatEntries([...localityEntries, ...staysLocalEntries])}). Using the strictest setting (${localityDisplay(policy.locality!)}).`,
      );
    }
  }
  if (modeEntries.length > 1) {
    policy.warnings.push(
      `Duplicate interaction_mode settings in frontmatter (${formatEntries(modeEntries)}). Using the strictest setting (${policy.interactionMode!}). Remove duplicate privacy keys.`,
    );
  }

  return policy;
}

/**
 * Reads the privacy policy of a complete Markdown document. A frontmatter block that opens and does
 * not close is not parsed as frontmatter, so a policy key in it also fails closed.
 */
export function parseDocumentPrivacyPolicy(text: string): DocumentPrivacyPolicy {
  const source = text.replace(/^[\uFEFF\s]+/, '');
  const parsed = parseFrontmatter(source);
  if (!parsed.unterminated) return readPrivacyPolicy(parsed.entries);

  const key = source
    .split(/\r\n?|\n/)
    .map(line => /^\s*["']?([A-Za-z][A-Za-z0-9_\s-]*)["']?\s*:/.exec(line)?.[1]?.trim())
    .find(name => name !== undefined && policyKeyOf(name) !== undefined);
  if (!key) return { locality: null, interactionMode: null, warnings: [] };
  return {
    locality: 'local_only',
    interactionMode: null,
    warnings: [
      `The frontmatter block has no closing "---" line, so "${key}" cannot be read. The file is treated as Local Only.`,
    ],
  };
}

/** Removes every spelling of the policy keys, so a rewrite cannot leave a conflicting duplicate. */
export function withoutPolicyKeys(
  frontmatter: Readonly<Record<string, unknown>>,
  ...keys: PolicyKey[]
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(frontmatter).filter(([name]) => {
      const key = policyKeyOf(name);
      return key === undefined || !keys.includes(key);
    }),
  );
}
