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

/** Decodes YAML double-quoted escapes (e.g. `\u006c`) inside a captured key body. */
function decodeDoubleQuotedInner(inner: string): string {
  if (!inner.includes('\\')) return inner;
  try {
    const parsed = Bun.YAML.parse(`"${inner}"`);
    if (typeof parsed === 'string') return parsed;
  } catch {
    /* ignore malformed escape */
  }
  return inner;
}

/** Extracts a policy key from a raw top-level block YAML line without relying on the delimiter scanner. */
function extractRawLinePolicyKey(trimmed: string): PolicyKey | undefined {
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  if (trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t')) return undefined;
  const explicit =
    /^\?[ \t]+(?:(?:&[^\s,[\]{}]+|!(?:<[^>]+>|[^\s,[\]{}]*))[ \t]+)*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*(?:''[^']*)*)'|([A-Za-z][A-Za-z0-9_ \t-]*?))[ \t]*(?:#.*)?$/.exec(
      trimmed,
    );
  if (explicit) {
    const rawKey = (
      explicit[1] !== undefined
        ? decodeDoubleQuotedInner(explicit[1])
        : (explicit[2]?.replace(/''/g, "'") ?? explicit[3] ?? '')
    ).trim();
    return rawKey ? policyKeyOf(rawKey) : undefined;
  }
  const standard =
    /^(?:(?:&[^\s,[\]{}]+|!(?:<[^>]+>|[^\s,[\]{}]*))[ \t]+)*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*(?:''[^']*)*)'|([A-Za-z][A-Za-z0-9_ \t-]*?))[ \t]*:(?:[ \t]|$)/.exec(
      trimmed,
    );
  if (standard) {
    const rawKey = (
      standard[1] !== undefined
        ? decodeDoubleQuotedInner(standard[1])
        : (standard[2]?.replace(/''/g, "'") ?? standard[3] ?? '')
    ).trim();
    return rawKey ? policyKeyOf(rawKey) : undefined;
  }
  return undefined;
}

/** Counts top-level policy-key lines at or below `baseIndent` directly from raw YAML (scanner-independent backstop). */
function countRawBaseIndentPolicyKeys(raw: string): Record<PolicyKey, number> {
  const counts: Record<PolicyKey, number> = { locality: 0, stays_local: 0, interaction_mode: 0 };
  const lines = raw.split('\n');
  const firstMeaningfulIdx = lines.findIndex(line => !/^[ \t]*(?:#.*)?$/.test(line));
  if (firstMeaningfulIdx === -1) return counts;
  const baseIndent = /^ */.exec(lines[firstMeaningfulIdx]!)![0].length;
  for (let i = firstMeaningfulIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const indent = /^ */.exec(line)![0].length;
    if (indent === 0 && /^\.\.\.[ \t]*(?:#.*)?$/.test(line)) break;
    if (indent > baseIndent) continue;
    const key = extractRawLinePolicyKey(line.trim());
    if (key) counts[key]++;
  }
  return counts;
}

/** Detects which policy key families appear anywhere in raw frontmatter (used only when an entry anomaly occurred). */
function findAnyPolicyKeysInRaw(raw: string): Set<PolicyKey> {
  const found = new Set<PolicyKey>();
  const re =
    /(?:^|[{,\n])[ \t]*(?:\?[ \t]+)?(?:(?:&[^\s,[\]{}]+|!(?:<[^>]+>|[^\s,[\]{}]*))[ \t]+)*(?:(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*(?:''[^']*)*)')[ \t]*(?::|(?=[ \t]*(?:#|$|\r|\n)))|([A-Za-z][A-Za-z0-9_ \t-]*?)[ \t]*(?::(?=[ \t\r\n,}\]]|$)|(?=[ \t]*(?:#|$|\r|\n))))/g;
  for (const m of raw.matchAll(re)) {
    const name = (
      m[1] !== undefined ? decodeDoubleQuotedInner(m[1]) : (m[2]?.replace(/''/g, "'") ?? m[3] ?? '')
    ).trim();
    const key = name ? policyKeyOf(name) : undefined;
    if (key) found.add(key);
  }
  return found;
}

/**
 * Reads the privacy policy of a complete Markdown document. A frontmatter block that opens and does
 * not close is not parsed as frontmatter, so a policy key in it also fails closed.
 */
export function parseDocumentPrivacyPolicy(text: string): DocumentPrivacyPolicy {
  const source = text.replace(/^[\uFEFF\s]+/, '');
  const parsed = parseFrontmatter(source);
  if (!parsed.unterminated) {
    const policy = readPrivacyPolicy(parsed.entries);
    const raw = parsed.raw;
    if (raw) {
      // Fail-closed backstop 1: never trust a multi-key chunk or unresolved merge when privacy keys are present.
      if (parsed.entryAnomalies && parsed.entryAnomalies.length > 0) {
        const mentioned = findAnyPolicyKeysInRaw(raw);
        if (mentioned.has('locality') || mentioned.has('stays_local') || policy.locality !== null) {
          policy.locality = 'local_only';
          policy.warnings.push(
            `Frontmatter privacy settings could not be split unambiguously (${parsed.entryAnomalies[0]}). The file is treated as Local Only.`,
          );
        }
        if (mentioned.has('interaction_mode') || policy.interactionMode !== null) {
          policy.interactionMode = 'advisory';
          policy.warnings.push(
            `Frontmatter interaction_mode settings could not be split unambiguously (${parsed.entryAnomalies[0]}). The file is treated as advisory (read-only).`,
          );
        }
      }

      // Fail-closed backstop 2: raw top-level policy-key lines at base indent must not exceed parsed entries.
      const rawCounts = countRawBaseIndentPolicyKeys(raw);
      const parsedCounts: Record<PolicyKey, number> = { locality: 0, stays_local: 0, interaction_mode: 0 };
      for (const [k] of parsed.entries) {
        const pk = policyKeyOf(k);
        if (pk) parsedCounts[pk]++;
      }
      if (rawCounts.locality > parsedCounts.locality) {
        policy.locality = 'local_only';
        policy.warnings.push(
          `Frontmatter has ${rawCounts.locality} top-level locality lines, but only ${parsedCounts.locality} parsed cleanly. The file is treated as Local Only. Remove duplicate privacy keys.`,
        );
      }
      if (rawCounts.stays_local > parsedCounts.stays_local) {
        policy.locality = 'local_only';
        policy.warnings.push(
          `Frontmatter has ${rawCounts.stays_local} top-level stays_local lines, but only ${parsedCounts.stays_local} parsed cleanly. The file is treated as Local Only. Remove duplicate privacy keys.`,
        );
      }
      if (rawCounts.interaction_mode > parsedCounts.interaction_mode) {
        policy.interactionMode = 'advisory';
        policy.warnings.push(
          `Frontmatter has ${rawCounts.interaction_mode} top-level interaction_mode lines, but only ${parsedCounts.interaction_mode} parsed cleanly. The file is treated as advisory (read-only). Remove duplicate privacy keys.`,
        );
      }

      // Fail-closed backstop 2b: when Bun.YAML.parse succeeded, never resolve looser than the
      // whole-block parsed frontmatter object.
      if (!parsed.yamlFallback) {
        const whole = readPrivacyPolicy(parsed.frontmatter);
        let tightened = false;
        if (
          whole.locality !== null &&
          (policy.locality === null || LOCALITY_RANK[whole.locality] > LOCALITY_RANK[policy.locality])
        ) {
          policy.locality = whole.locality;
          tightened = true;
        }
        if (
          whole.interactionMode !== null &&
          (policy.interactionMode === null || MODE_RANK[whole.interactionMode] > MODE_RANK[policy.interactionMode])
        ) {
          policy.interactionMode = whole.interactionMode;
          tightened = true;
        }
        if (tightened) {
          const warningsBefore = policy.warnings.length;
          for (const w of whole.warnings) {
            if (!policy.warnings.includes(w)) policy.warnings.push(w);
          }
          if (policy.warnings.length === warningsBefore) {
            policy.warnings.push(
              'Frontmatter privacy settings differed between entry-level and whole-document YAML parsing; applied the strictest setting.',
            );
          }
        }
      }

      // Fail-closed backstop 3: when Bun.YAML.parse did not return a mapping (e.g. missing space
      // after `:`, malformed YAML, or multi-document `...`), scan every raw line with the
      // permissive key:value fallback so malformed frontmatter is never looser than line scanning.
      if (parsed.yamlFallback) {
        const fallbackEntries: Array<[string, string]> = [];
        for (const line of raw.split('\n')) {
          if (!line.includes(':')) continue;
          const m = /^\s*["']?([A-Za-z0-9_-][A-Za-z0-9_ -]*?)["']?\s*:\s*(.*)$/.exec(line);
          if (m) {
            const k = m[1]!.trim();
            if (k) fallbackEntries.push([k, m[2]!.trim().replace(/^["']|["']$/g, '')]);
          }
        }
        const fallback = readPrivacyPolicy(fallbackEntries);
        let tightened = false;
        if (
          fallback.locality !== null &&
          (policy.locality === null || LOCALITY_RANK[fallback.locality] > LOCALITY_RANK[policy.locality])
        ) {
          policy.locality = fallback.locality;
          tightened = true;
        }
        if (
          fallback.interactionMode !== null &&
          (policy.interactionMode === null || MODE_RANK[fallback.interactionMode] > MODE_RANK[policy.interactionMode])
        ) {
          policy.interactionMode = fallback.interactionMode;
          tightened = true;
        }
        const warningsBefore = policy.warnings.length;
        for (const w of fallback.warnings) {
          if (!policy.warnings.includes(w)) policy.warnings.push(w);
        }
        if (tightened && policy.warnings.length === warningsBefore) {
          policy.warnings.push(
            'Frontmatter YAML could not be parsed cleanly; applied the strictest privacy setting found on raw lines.',
          );
        }
      }
    }
    return policy;
  }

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
