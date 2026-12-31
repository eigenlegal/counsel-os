import { basename } from 'node:path';
import type { Fact, Norm } from '@counsel-os/kernel';

/** Adds `deltaDays` UTC calendar days to a `YYYY-MM-DD` ISO date string. */
export function addDaysIso(isoDate: string, deltaDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

/** Adds `deltaYears` UTC calendar years to a `YYYY-MM-DD` ISO date string. */
export function addYearsIso(isoDate: string, deltaYears: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  dt.setUTCFullYear(dt.getUTCFullYear() + deltaYears);
  return dt.toISOString().slice(0, 10);
}

/** Slugifies a string into a safe kernel entity ID segment. */
export function safeSlug(raw: string, maxLen = 28): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (cleaned || 'item').slice(0, maxLen);
}

/** Extracts all `YYYY-MM-DD` dates matching any labeled regex pattern in `text`. */
export function extractLabeledIsoDates(text: string, labelPattern: RegExp): string[] {
  const flags = labelPattern.flags.includes('g') ? labelPattern.flags : `${labelPattern.flags}g`;
  const re = new RegExp(labelPattern.source, flags);
  const dates = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const candidate = m[1]?.trim();
    if (candidate && addDaysIso(candidate, 0)) {
      dates.add(candidate);
    }
  }
  return [...dates].sort();
}

/** Extracts an advance notice window in days (e.g. `60 days`, `thirty (30) days`) if present. */
export function extractNoticeWindowDays(text: string, defaultDays: number): number {
  const numeric = /\b(\d{1,3})\s*(?:\(\d+\)\s*)?(?:calendar\s+|business\s+)?days?(?:'|\s)?\s+(?:prior\s+|advance\s+)?(?:written\s+)?(?:notice|opt-out|non-renewal)/i.exec(
    text,
  );
  if (numeric) {
    const n = Number(numeric[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 365) return n;
  }
  const reverse = /(?:notice|opt-out|non-renewal)\s+(?:window|period|deadline)?\s*(?:of\s+|at\s+least\s+|[:\-]\s*)(\d{1,3})\s+days?/i.exec(
    text,
  );
  if (reverse) {
    const n = Number(reverse[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 365) return n;
  }
  if (/\bninety\s*(?:\(90\)\s*)?days?/i.test(text)) return 90;
  if (/\bsixty\s*(?:\(60\)\s*)?days?/i.test(text)) return 60;
  if (/\bforty[\s-]five\s*(?:\(45\)\s*)?days?/i.test(text)) return 45;
  if (/\bthirty\s*(?:\(30\)\s*)?days?/i.test(text)) return 30;
  return defaultDays;
}

/** Filters facts whose source URI or content matches `pattern`; falls back to all facts if none matched. */
export function selectRelevantFacts(facts: readonly Fact[], pattern: RegExp): {
  matched: Fact[];
  factIds: string[];
} {
  const matched = facts.filter(
    f => pattern.test(f.sourceRef.uri) || pattern.test(f.sourceRef.label ?? '') || pattern.test(f.content),
  );
  const chosen = matched.length > 0 ? matched : [...facts];
  return {
    matched,
    factIds: chosen.map(f => f.id),
  };
}

/** Returns bound kernel norm IDs matching any of the requested citations. */
export function normIdsByCitation(norms: readonly Norm[], citations: readonly string[]): string[] {
  const wanted = new Set(citations.map(c => c.toUpperCase()));
  return norms.filter(n => wanted.has(n.citation.toUpperCase())).map(n => n.id);
}

/** Returns a readable short filename label for a Fact's source URI. */
export function factFileLabel(fact: Fact): string {
  return basename(fact.sourceRef.uri || fact.id);
}
