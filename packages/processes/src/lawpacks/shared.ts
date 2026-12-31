import { basename } from 'node:path';
import type { Fact, Norm } from '@counsel-os/kernel';

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const WORD_DAY_MAP: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  five: 5,
  seven: 7,
  ten: 10,
  fourteen: 14,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  'forty-five': 45,
  'forty five': 45,
  fortyfive: 45,
  sixty: 60,
  seventy: 70,
  'seventy-five': 75,
  'seventy five': 75,
  ninety: 90,
  'one hundred': 100,
  'one hundred twenty': 120,
  'one hundred and twenty': 120,
  'one hundred fifty': 150,
  'one hundred and fifty': 150,
  'one hundred eighty': 180,
  'one hundred and eighty': 180,
};

/**
 * Regex fragment (non-capturing) matching common legal date expressions:
 * - ISO: `2027-03-01`
 * - Month Day, Year: `March 1, 2027`, `Mar. 1st, 2027`, `Sept 15 2027`
 * - Day Month Year: `1 March 2027`, `15th of March, 2027`
 * - US Slash: `03/01/2027`, `3/1/2027`
 */
export const COMMON_DATE_FRAGMENT =
  '(?:\\d{4}-\\d{2}-\\d{2}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?,?\\s+\\d{4}|\\d{1,2}\\/\\d{1,2}\\/\\d{4})';

function formatValidUtcDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.toISOString().slice(0, 10);
}

/**
 * Parses an ISO (`YYYY-MM-DD`), US slash (`MM/DD/YYYY`), or English month date
 * (`March 1, 2027`, `Mar. 1st, 2027`, `1 March 2027`) into a canonical `YYYY-MM-DD` string.
 */
export function parseDateToIso(raw: string): string | null {
  const s = raw.trim().replace(/\s+/g, ' ');
  if (!s) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    return formatValidUtcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const mdy =
    /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s);
  if (mdy) {
    const month = MONTH_MAP[mdy[1]!.toLowerCase()];
    if (!month) return null;
    return formatValidUtcDate(Number(mdy[3]), month, Number(mdy[2]));
  }

  const dmy =
    /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(s);
  if (dmy) {
    const month = MONTH_MAP[dmy[2]!.toLowerCase()];
    if (!month) return null;
    return formatValidUtcDate(Number(dmy[3]), month, Number(dmy[1]));
  }

  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (slash) {
    return formatValidUtcDate(Number(slash[3]), Number(slash[1]), Number(slash[2]));
  }

  return null;
}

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

/** Splits text into trimmed lines / sentences for clause-level analysis. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    for (const part of trimmedLine.split(/(?<=[.!?])\s+(?=[A-Z0-9(\["'])/)) {
      const s = part.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

/** Extracts all `YYYY-MM-DD` (or common-format) dates matching a labeled regex pattern whose group 1 captures the date. */
export function extractLabeledIsoDates(text: string, labelPattern: RegExp): string[] {
  const flags = labelPattern.flags.includes('g') ? labelPattern.flags : `${labelPattern.flags}g`;
  const re = new RegExp(labelPattern.source, flags);
  const dates = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const candidate = m[1]?.trim();
    const parsed = candidate ? parseDateToIso(candidate) : null;
    if (parsed) {
      dates.add(parsed);
    }
  }
  return [...dates].sort();
}

/**
 * Extracts common-format dates (`YYYY-MM-DD`, `March 1, 2027`, `1 March 2027`, `03/01/2027`)
 * preceded by `labelPrefixSource` (e.g. `(?:expiration\\s*date|automatically\\s+renews?\\s+on)`).
 */
export function extractLabeledDates(text: string, labelPrefixSource: string): string[] {
  const re = new RegExp(
    `(?:${labelPrefixSource})[ \\t]*(?:[:\\-][ \\t]*|[ \\t]+(?:is|of|on)[ \\t]+|[ \\t]+)(${COMMON_DATE_FRAGMENT})`,
    'gi',
  );
  return extractLabeledIsoDates(text, re);
}

const WORD_NUM_FRAGMENT =
  '(?:one\\s+hundred\\s+(?:and\\s+)?(?:twenty|fifty|eighty)|one\\s+hundred|seventy[\\s-]five|forty[\\s-]five|ninety|seventy|sixty|thirty|twenty|fifteen|fourteen|ten|seven|five|three|two|one)';

const DAY_EXPR_FRAGMENT = `(?:(${WORD_NUM_FRAGMENT})\\s*(?:\\(\\s*(\\d{1,3})\\s*\\)\\s*)?|(\\d{1,3})\\s*(?:\\(\\s*(?:\\d{1,3}|${WORD_NUM_FRAGMENT})\\s*\\)\\s*)?)(?:calendar\\s+|business\\s+|working\\s+)?days?`;

function parseDayExprMatch(wordPart?: string, parenNumPart?: string, numPart?: string): number | null {
  let n: number | null = null;
  if (parenNumPart) {
    n = Number(parenNumPart);
  } else if (numPart) {
    n = Number(numPart);
  } else if (wordPart) {
    const key = wordPart.toLowerCase().replace(/\s+/g, ' ').trim();
    n = WORD_DAY_MAP[key] ?? null;
  }
  return n !== null && Number.isInteger(n) && n >= 1 && n <= 365 ? n : null;
}

const RENEWAL_SENTENCE_RE =
  /\b(?:auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically|non-?renewal|opt-?out|not\s+to\s+renew|renewal\s+(?:date|notice|window|period|term)|expiration\s+date|lease\s+(?:end|expiration)\s+date|expires?\s+on|initial\s+term\s+ends?|before\s+(?:the\s+)?(?:expiration|expiry|renewal|lease\s+end|term\s+end)|prior\s+to\s+(?:the\s+)?(?:expiration|expiry|renewal|end\s+of\s+(?:the\s+)?(?:initial\s+|then-current\s+)?term))\b/i;

export interface NoticeWindowExtraction {
  days: number;
  matched: boolean;
  conflict: boolean;
  candidates: number[];
  needsReview: boolean;
  reason?: string;
}

/**
 * Extracts renewal / non-renewal / expiration advance notice window days, strictly bound
 * to renewal/non-renewal/expiration sentences so unrelated entry/cure/payment notice clauses
 * cannot produce a late opt-out Clock.
 *
 * Supports numeric (`60 days`), parenthesized word+number (`ninety (90) days`, `sixty (60) days`),
 * and spelled-out (`thirty days`) forms.
 *
 * If conflicting renewal windows are detected, selects the LARGEST day count (earliest opt-out
 * deadline) and flags `needsReview: true`. If no renewal notice window is found, falls back to
 * `defaultDays` and flags `needsReview: true`.
 */
export function extractNoticeWindow(text: string, defaultDays: number): NoticeWindowExtraction {
  const sentences = splitSentences(text);
  const candidates = new Set<number>();

  const forwardRe = new RegExp(
    `\\b${DAY_EXPR_FRAGMENT}(?:'|\\s)?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?(?:notice|opt-?out|non-?renewal|before\\s+(?:the\\s+)?(?:expiration|expiry|renewal|lease\\s+end|term\\s+end)|prior\\s+to\\s+(?:the\\s+)?(?:expiration|expiry|renewal|end))`,
    'gi',
  );
  const reverseRe = new RegExp(
    `(?:non-?renewal\\s+notice|opt-?out\\s+notice|notice\\s+of\\s+non-?renewal|notice\\s+(?:window|period|deadline)|at\\s+least|no\\s+less\\s+than|not\\s+less\\s+than)\\s*(?:of\\s+|at\\s+least\\s+|[:\\-]\\s*)?${DAY_EXPR_FRAGMENT}`,
    'gi',
  );

  for (const sentence of sentences) {
    if (!RENEWAL_SENTENCE_RE.test(sentence)) continue;

    forwardRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = forwardRe.exec(sentence)) !== null) {
      const n = parseDayExprMatch(m[1], m[2], m[3]);
      if (n !== null) candidates.add(n);
    }

    reverseRe.lastIndex = 0;
    while ((m = reverseRe.exec(sentence)) !== null) {
      const n = parseDayExprMatch(m[1], m[2], m[3]);
      if (n !== null) candidates.add(n);
    }
  }

  const sorted = [...candidates].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return {
      days: sorted[0]!,
      matched: true,
      conflict: false,
      candidates: sorted,
      needsReview: false,
    };
  }
  if (sorted.length > 1) {
    // Largest notice window = earliest opt-out deadline (safest default on conflict)
    const safest = sorted[sorted.length - 1]!;
    return {
      days: safest,
      matched: true,
      conflict: true,
      candidates: sorted,
      needsReview: true,
      reason: `Conflicting renewal notice windows (${sorted.join(' vs ')} days); using ${safest} days (earliest deadline) — manual review required.`,
    };
  }

  return {
    days: defaultDays,
    matched: false,
    conflict: false,
    candidates: [],
    needsReview: true,
    reason: `No explicit renewal/non-renewal notice window found; using ${defaultDays}-day default — verify contract notice clause manually.`,
  };
}

/** Convenience wrapper returning the extracted renewal notice window in days. */
export function extractNoticeWindowDays(text: string, defaultDays: number): number {
  return extractNoticeWindow(text, defaultDays).days;
}

export type EvidenceState = 'affirmed' | 'mentioned_unconfirmed' | 'negated' | 'absent';

export const DEFAULT_RECORD_NEGATION_RE =
  /\b(?:not\s+(?:located|found|adopted|executed|signed|filed|entered|in\s+place|available|completed|on\s+file|maintained|reconciled|implemented|established|provided|confirmed|yet\s+(?:executed|signed|adopted|filed|completed))|have\s+no\b|has\s+no\b|had\s+no\b|never\s+(?:adopted|executed|signed|filed|entered|created|completed)|none\s+(?:exist|located|found|on\s+file|executed|signed)|do(?:es)?\s+not\s+(?:exist|have)|nobody\s+(?:has\s+)?(?:executed|signed)|neither\s+party\s+has\s+(?:executed|signed)|have\s+not\s+entered|has\s+not\s+entered|haven't\s+entered|hasn't\s+entered|missing|unsigned|unexecuted|draft\s+only|blank\s+form|template\s+(?:only|piia|ciiaa|dpa|agreement|form)|unexecuted\s+form|to\s+be\s+(?:executed|signed|adopted|drafted)|pending\s+(?:execution|signature|adoption)|without\s+(?:a\s+|an\s+|any\s+)?(?:signed|executed|adopted))\b/i;

/**
 * Evaluates sentence-level documentary evidence for a topic across a corpus:
 * - `'affirmed'`: at least one non-negated sentence matches `topicRe` AND `affirmativeRe` (and no explicit negation overrides it when `negationOverrides` is true).
 * - `'negated'`: a matching sentence explicitly negates existence or execution (e.g., "not located", "No bylaws were ever adopted", "Nobody has executed").
 * - `'mentioned_unconfirmed'`: the topic is mentioned without negation, but without affirmative execution/record evidence.
 * - `'absent'`: topic is not mentioned at all.
 */
export function assessDocumentEvidence(
  corpus: string,
  topicRe: RegExp,
  affirmativeRe: RegExp,
  opts?: {
    extraNegationRe?: RegExp;
    /** Sentence-level pattern like "No <topic> exist" or "<topic>: none". */
    topicNegationRe?: RegExp;
  },
): EvidenceState {
  const sentences = splitSentences(corpus);
  let sawAffirmed = false;
  let sawMentioned = false;
  let sawNegated = false;

  for (const sentence of sentences) {
    if (!topicRe.test(sentence)) continue;

    const isNegated =
      DEFAULT_RECORD_NEGATION_RE.test(sentence) ||
      Boolean(opts?.extraNegationRe?.test(sentence)) ||
      Boolean(opts?.topicNegationRe?.test(sentence)) ||
      /\bno\s+(?:signed\s+|executed\s+|adopted\s+|current\s+|written\s+)?\w+(?:\s+\w+){0,3}\s+(?:exist|exists|were|was|are|is|on\s+file|located|found|adopted|executed|signed)\b/i.test(
        sentence,
      ) ||
      /[:\-]\s*(?:none|n\/a|missing|not\s+located|not\s+found|unexecuted|unsigned|blank|pending)\b/i.test(
        sentence,
      );

    if (isNegated) {
      sawNegated = true;
      continue;
    }

    if (affirmativeRe.test(sentence)) {
      sawAffirmed = true;
    } else {
      sawMentioned = true;
    }
  }

  if (sawAffirmed && !sawNegated) return 'affirmed';
  if (sawNegated && !sawAffirmed) return 'negated';
  if (sawAffirmed && sawNegated) return 'mentioned_unconfirmed';
  if (sawMentioned) return 'mentioned_unconfirmed';
  return 'absent';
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
