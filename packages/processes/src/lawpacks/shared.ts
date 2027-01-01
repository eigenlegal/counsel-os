import { basename } from 'node:path';
import type { Clock, Fact, Norm } from '@counsel-os/kernel';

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

const WORD_NUM_MAP: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fourteen: 14,
  fifteen: 15,
  eighteen: 18,
  twenty: 20,
  'twenty-one': 21,
  'twenty one': 21,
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

/** Subtracts `businessDays` weekdays (Mon–Fri, excluding Sat/Sun; public holidays not subtracted) from a `YYYY-MM-DD` ISO date string. */
export function subtractBusinessDaysIso(isoDate: string, businessDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m || !Number.isInteger(businessDays) || businessDays < 0) return null;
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
  let remaining = businessDays;
  while (remaining > 0) {
    dt.setUTCDate(dt.getUTCDate() - 1);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
  }
  return dt.toISOString().slice(0, 10);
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

/** Computes whole UTC calendar days from `startIso` to `endIso` (`endIso - startIso`). */
export function daysBetweenIso(startIso: string, endIso: string): number | null {
  const parseUtcMs = (iso: string): number | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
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
    return dt.getTime();
  };
  const a = parseUtcMs(startIso);
  const b = parseUtcMs(endIso);
  if (a === null || b === null) return null;
  return Math.round((b - a) / 86_400_000);
}

/** Adds `deltaMonths` UTC calendar months to a `YYYY-MM-DD` ISO date string, clamping end-of-month dates cleanly. */
export function addMonthsIso(isoDate: string, deltaMonths: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!formatValidUtcDate(year, month, day)) return null;
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return formatValidUtcDate(targetYear, targetMonth, Math.min(day, lastDay));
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
  '(?:one\\s+hundred\\s+(?:and\\s+)?(?:twenty|fifty|eighty)|one\\s+hundred|seventy[\\s-]five|forty[\\s-]five|twenty[\\s-]one|eighteen|fourteen|fifteen|ninety|seventy|twelve|eleven|thirty|twenty|sixty|seven|eight|three|nine|five|four|six|two|ten|one)';

const PERIOD_EXPR_FRAGMENT = `(?:(${WORD_NUM_FRAGMENT})(?:\\s*\\(\\s*(\\d{1,3})\\s*\\))?|(\\d{1,3})(?:\\s*\\(\\s*(?:\\d{1,3}|${WORD_NUM_FRAGMENT})\\s*\\))?)[\\s-]+(?:(calendar|business|working)[\\s-]+)?(days?|weeks?|months?)`;

export interface NoticeWindowSpec {
  unit: 'days' | 'weeks' | 'months';
  value: number;
  /** True when the clause specifies "business days" or "working days" (weekdays only; holidays unknown -> always needsReview). */
  isBusinessDays?: boolean;
  /** Conservative calendar-day equivalent used for ordering candidates (months use 31d/mo; business days use ceil(7/5)). */
  approxDays: number;
}

function parsePeriodExprMatch(
  wordPart?: string,
  parenNumPart?: string,
  numPart?: string,
  dayTypePart?: string,
  unitPart?: string,
): NoticeWindowSpec | null {
  let value: number | null = null;
  if (parenNumPart) {
    value = Number(parenNumPart);
  } else if (numPart) {
    value = Number(numPart);
  } else if (wordPart) {
    const key = wordPart.toLowerCase().replace(/\s+/g, ' ').trim();
    value = WORD_NUM_MAP[key] ?? null;
  }
  if (value === null || !Number.isInteger(value) || value < 1) return null;

  const u = (unitPart ?? 'days').toLowerCase();
  const dayType = (dayTypePart ?? '').toLowerCase();
  const isBusinessDays = dayType === 'business' || dayType === 'working';

  if (u.startsWith('month')) {
    if (value > 12) return null;
    return { unit: 'months', value, approxDays: Math.min(365, value * 31) };
  }
  if (u.startsWith('week')) {
    if (value > 52) return null;
    return { unit: 'weeks', value, approxDays: Math.min(365, value * 7) };
  }
  if (value > 365) return null;
  if (isBusinessDays) {
    return {
      unit: 'days',
      value,
      isBusinessDays: true,
      approxDays: Math.min(365, Math.ceil((value * 7) / 5)),
    };
  }
  return { unit: 'days', value, approxDays: value };
}

function specKey(spec: NoticeWindowSpec): string {
  return `${spec.unit}:${spec.value}:${spec.isBusinessDays ? 'bd' : 'cal'}`;
}

function subtractSpecFromIso(anchorIso: string, spec: NoticeWindowSpec): string | null {
  if (spec.unit === 'months') return addMonthsIso(anchorIso, -spec.value);
  if (spec.unit === 'weeks') return addDaysIso(anchorIso, -spec.value * 7);
  if (spec.isBusinessDays) return subtractBusinessDaysIso(anchorIso, spec.value);
  return addDaysIso(anchorIso, -spec.value);
}

/**
 * Matches ONLY sentences genuinely about renewal, non-renewal, expiry/expiration, end of term,
 * automatic continuation for another term, or (for leases) vacating/surrendering premises.
 * General termination-for-breach / termination-for-convenience sentences do NOT match.
 */
const RENEWAL_OR_EXPIRY_SENTENCE_RE =
  /\b(?:non-?renewal|opt-?out|not\s+to\s+renew|elect(?:s|ing)?\s+not\s+to\s+renew|prevent\s+(?:auto(?:matic)?[\s-]*)?renewal|avoid\s+(?:auto(?:matic)?[\s-]*)?renewal|decline\s+renewal|auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically|continues?\s+(?:in\s+effect\s+)?for\s+(?:another|successive|additional|an?\s+additional|one|a\s+further)\s+(?:year|term|period|month)|(?:before|prior\s+to|in\s+advance\s+of)\s+(?:the\s+)?(?:expiration|expiry|renewal|lease\s+end|term\s+end|end\s+of\s+(?:the\s+)?(?:initial\s+|current\s+|then-current\s+|applicable\s+)?(?:term|lease|period)|(?:initial\s+|current\s+|then-current\s+|applicable\s+)?(?:term|lease|agreement|period)\s+expires?)|(?:expiration|expiry|renewal|lease\s+(?:end|expiration))\s+date\b[^.!?\n]{0,140}\b(?:notice|notifies?|notify|advance|prior|before)|intent\s+to\s+vacate|notice\s+to\s+vacate|vacate\s+the\s+premises|move\s+out|surrender\s+the\s+premises)\b/i;

/**
 * Identifies renewal/expiry sentences that also express a notice/opt-out condition — if zero
 * periods can be parsed from such a sentence, `needsReview` MUST be set to `true`.
 */
const RENEWAL_NOTICE_CONDITION_RE =
  /\b(?:unless|notice|notifies?|notify|opt-?out|non-?renewal|vacate|cancel(?:s|ed|led|ing|ling|lation)?|prior\s+to|in\s+advance|before\s+(?:the\s+)?(?:expiration|expiry|renewal|end|(?:initial\s+|current\s+|then-current\s+|applicable\s+)?(?:term|lease|agreement|period)\s+expires?))\b/i;

/**
 * Non-opt-out notice topics (breach/cause/convenience termination, showing/entering premises,
 * fee/price/rent changes, breach cure, invoice payment, policy/tier modifications) that must
 * NEVER be accepted as the renewal opt-out window (routed to `other` candidates instead).
 */
const NON_OPT_OUT_NOTICE_TOPIC_RE =
  /\b(?:for\s+(?:material\s+|uncured\s+|any\s+)?breach|for\s+cause|for\s+default|for\s+insolvency|for\s+convenience|show\s+the\s+premises|enter\s+the\s+premises|entry\s+into\s+the\s+premises|access\s+the\s+premises|inspect\s+the\s+premises|change\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|increase\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|adjust\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|(?:fee|price|rate|rent)\s+(?:change|increase|adjustment)|cure\s+(?:a\s+|any\s+|such\s+)?(?:breach|default|material\s+breach)|pay\s+(?:all\s+|undisputed\s+)?invoices?|modify\s+(?:these\s+)?(?:terms|service\s+tiers?)|update\s+(?:its\s+)?sub-?processor)\b/i;

const END_OF_TERM_FRAGMENT =
  '(?:expiration(?:\\s+date)?|expiry(?:\\s+date)?|renewal(?:\\s+date)?|lease\\s+end(?:\\s+date)?|term\\s+end(?:\\s+date)?|end\\s+of\\s+(?:the\\s+)?(?:initial\\s+|current\\s+|then-current\\s+|applicable\\s+)?(?:term|lease|period)|(?:initial\\s+|current\\s+|then-current\\s+|applicable\\s+)?(?:term|lease|agreement|period)\\s+expires?|end)';

export interface NoticeWindowExtraction {
  days: number;
  unit?: 'days' | 'weeks' | 'months';
  value?: number;
  isBusinessDays?: boolean;
  matched: boolean;
  conflict: boolean;
  candidates: number[];
  candidateSpecs: NoticeWindowSpec[];
  needsReview: boolean;
  reason?: string;
}

/**
 * Computes the exact earliest opt-out deadline ISO date from `anchorIso` using a
 * `NoticeWindowExtraction` (supporting exact calendar months, weeks, business weekdays, and days).
 */
export function computeNoticeDeadlineIso(
  anchorIso: string,
  notice: NoticeWindowExtraction,
): { deadline: string; effectiveDays: number } | null {
  const specs: NoticeWindowSpec[] =
    notice.candidateSpecs.length > 0
      ? notice.candidateSpecs
      : [
          {
            unit: notice.unit ?? 'days',
            value: notice.value ?? notice.days,
            ...(notice.isBusinessDays ? { isBusinessDays: true } : {}),
            approxDays: notice.days,
          },
        ];

  let earliest: string | null = null;
  for (const spec of specs) {
    const candidate = subtractSpecFromIso(anchorIso, spec);
    if (!candidate) continue;
    if (earliest === null || candidate < earliest) {
      earliest = candidate;
    }
  }
  if (!earliest) return null;
  const effectiveDays = daysBetweenIso(earliest, anchorIso) ?? notice.days;
  return { deadline: earliest, effectiveDays };
}

/**
 * Extracts renewal / non-renewal / expiry / end-of-term (and lease vacate) advance notice windows.
 *
 * Rules:
 * 1. `matched = true` ONLY for a period parsed from a sentence about renewal, non-renewal,
 *    expiry, end of term, or (for leases) vacating. General termination or breach notices
 *    (e.g. "terminate for material breach on 30 days written notice") go to `other` candidates.
 * 2. Supports days, business/working days, weeks, months, hyphenated `N-day`/`N-week`/`N-month`,
 *    `word (N) unit`, and `in advance of` / `before` / `prior to` phrasing.
 * 3. Business/working day notice periods count back weekdays only and ALWAYS set `needsReview = true`
 *    because applicable public holidays are not known without human confirmation.
 * 4. If a renewal/opt-out sentence exists and NO period was parsed from it, ALWAYS sets
 *    `needsReview = true`.
 * 5. Conservative safety net: if any other notice clause in the document has a larger window
 *    than the matched opt-out window (or default), selects the largest window (earliest deadline)
 *    and sets `needsReview = true`.
 */
export function extractNoticeWindow(text: string, defaultDays: number): NoticeWindowExtraction {
  const sentences = splitSentences(text);
  const optOutSpecs = new Map<string, NoticeWindowSpec>();
  const otherSpecs = new Map<string, NoticeWindowSpec>();
  let unparsedRenewalClause = false;

  const forwardRe = new RegExp(
    `\\b${PERIOD_EXPR_FRAGMENT}(?:'|’)?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?(?:notice|opt-?out|non-?renewal|in\\s+advance(?:\\s+of\\s+(?:the\\s+)?${END_OF_TERM_FRAGMENT})?|before\\s+(?:the\\s+)?${END_OF_TERM_FRAGMENT}|prior\\s+to\\s+(?:the\\s+)?${END_OF_TERM_FRAGMENT})`,
    'gi',
  );
  const reverseRe = new RegExp(
    `(?:non-?renewal\\s+notice|opt-?out\\s+notice|notice\\s+of\\s+(?:non-?renewal|termination|cancellation|intent\\s+to\\s+vacate)|notifies?\\s+(?:the\\s+other(?:\\s+party)?\\s+)?(?:in\\s+writing\\s+)?|notice\\s+(?:window|period|deadline))\\s*(?:of\\s+(?:at\\s+least\\s+|no\\s+less\\s+than\\s+|not\\s+less\\s+than\\s+)?|at\\s+least\\s+|no\\s+less\\s+than\\s+|not\\s+less\\s+than\\s+|no\\s+later\\s+than\\s+|not\\s+later\\s+than\\s+|[:\\-]\\s*)?${PERIOD_EXPR_FRAGMENT}(?!\\s*(?:renewal\\s+|additional\\s+|successive\\s+)?(?:terms?|periods?|extensions?))`,
    'gi',
  );
  const anyNoticeForwardRe = new RegExp(
    `\\b${PERIOD_EXPR_FRAGMENT}(?:'|’)?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?(?:notice|in\\s+advance)\\b`,
    'gi',
  );
  const anyNoticeReverseRe = new RegExp(
    `\\bnotice\\b[^.!?\\n]{0,40}?\\b${PERIOD_EXPR_FRAGMENT}(?!\\s*(?:renewal\\s+|additional\\s+|successive\\s+)?(?:terms?|periods?|extensions?))`,
    'gi',
  );

  for (const sentence of sentences) {
    const isExcludedTopic = NON_OPT_OUT_NOTICE_TOPIC_RE.test(sentence);
    const isRenewalOrExpiry = RENEWAL_OR_EXPIRY_SENTENCE_RE.test(sentence);
    const isOptOutClause = isRenewalOrExpiry && !isExcludedTopic;

    if (isOptOutClause) {
      let parsedInSentence = 0;

      forwardRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = forwardRe.exec(sentence)) !== null) {
        const spec = parsePeriodExprMatch(m[1], m[2], m[3], m[4], m[5]);
        if (spec) {
          optOutSpecs.set(specKey(spec), spec);
          parsedInSentence += 1;
        }
      }

      reverseRe.lastIndex = 0;
      while ((m = reverseRe.exec(sentence)) !== null) {
        const spec = parsePeriodExprMatch(m[1], m[2], m[3], m[4], m[5]);
        if (spec) {
          optOutSpecs.set(specKey(spec), spec);
          parsedInSentence += 1;
        }
      }

      if (parsedInSentence === 0 && RENEWAL_NOTICE_CONDITION_RE.test(sentence)) {
        unparsedRenewalClause = true;
      }
    } else {
      anyNoticeForwardRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = anyNoticeForwardRe.exec(sentence)) !== null) {
        const spec = parsePeriodExprMatch(m[1], m[2], m[3], m[4], m[5]);
        if (spec) otherSpecs.set(specKey(spec), spec);
      }

      anyNoticeReverseRe.lastIndex = 0;
      while ((m = anyNoticeReverseRe.exec(sentence)) !== null) {
        const spec = parsePeriodExprMatch(m[1], m[2], m[3], m[4], m[5]);
        if (spec) otherSpecs.set(specKey(spec), spec);
      }
    }
  }

  const sortedOptOut = [...optOutSpecs.values()].sort((a, b) => a.approxDays - b.approxDays);
  const sortedOther = [...otherSpecs.values()].sort((a, b) => a.approxDays - b.approxDays);
  const maxOtherSpec = sortedOther.length > 0 ? sortedOther[sortedOther.length - 1]! : null;
  const maxOtherDays = maxOtherSpec?.approxDays ?? 0;

  if (sortedOptOut.length === 1) {
    const matchedSpec = sortedOptOut[0]!;
    if (maxOtherSpec && maxOtherDays > matchedSpec.approxDays) {
      const combinedSpecs = [matchedSpec, maxOtherSpec];
      const combinedDays = [...new Set(combinedSpecs.map(s => s.approxDays))].sort((a, b) => a - b);
      const anyBiz = combinedSpecs.some(s => s.isBusinessDays === true);
      return {
        days: maxOtherSpec.approxDays,
        unit: maxOtherSpec.unit,
        value: maxOtherSpec.value,
        ...(anyBiz ? { isBusinessDays: true } : {}),
        matched: true,
        conflict: true,
        candidates: combinedDays,
        candidateSpecs: combinedSpecs,
        needsReview: true,
        reason: `Document contains a larger notice window (${maxOtherSpec.value} ${maxOtherSpec.isBusinessDays ? 'business ' : ''}${maxOtherSpec.unit}) alongside the matched opt-out window (${matchedSpec.value} ${matchedSpec.isBusinessDays ? 'business ' : ''}${matchedSpec.unit}); using earliest deadline — confirm this date manually.`,
      };
    }
    if (unparsedRenewalClause) {
      return {
        days: matchedSpec.approxDays,
        unit: matchedSpec.unit,
        value: matchedSpec.value,
        ...(matchedSpec.isBusinessDays ? { isBusinessDays: true } : {}),
        matched: true,
        conflict: false,
        candidates: [matchedSpec.approxDays],
        candidateSpecs: [matchedSpec],
        needsReview: true,
        reason: `A renewal/opt-out sentence contained no parseable notice period alongside a matched ${matchedSpec.value} ${matchedSpec.isBusinessDays ? 'business ' : ''}${matchedSpec.unit} window — confirm this date manually.`,
      };
    }
    if (matchedSpec.isBusinessDays) {
      return {
        days: matchedSpec.approxDays,
        unit: matchedSpec.unit,
        value: matchedSpec.value,
        isBusinessDays: true,
        matched: true,
        conflict: false,
        candidates: [matchedSpec.approxDays],
        candidateSpecs: [matchedSpec],
        needsReview: true,
        reason: `Notice window uses ${matchedSpec.value} business/working days (counted back weekdays only; public holidays not subtracted) — confirm this date manually.`,
      };
    }
    return {
      days: matchedSpec.approxDays,
      unit: matchedSpec.unit,
      value: matchedSpec.value,
      matched: true,
      conflict: false,
      candidates: [matchedSpec.approxDays],
      candidateSpecs: [matchedSpec],
      needsReview: false,
    };
  }

  if (sortedOptOut.length > 1) {
    const combinedSpecs = [
      ...sortedOptOut,
      ...(maxOtherSpec && maxOtherDays > sortedOptOut[sortedOptOut.length - 1]!.approxDays ? [maxOtherSpec] : []),
    ];
    const combinedDays = [...new Set(combinedSpecs.map(s => s.approxDays))].sort((a, b) => a - b);
    const safest = combinedSpecs[combinedSpecs.length - 1]!;
    const anyBiz = combinedSpecs.some(s => s.isBusinessDays === true);
    return {
      days: safest.approxDays,
      unit: safest.unit,
      value: safest.value,
      ...(anyBiz ? { isBusinessDays: true } : {}),
      matched: true,
      conflict: true,
      candidates: combinedDays,
      candidateSpecs: combinedSpecs,
      needsReview: true,
      reason: `Conflicting renewal notice windows (${combinedDays.join(' vs ')} days${anyBiz ? ', including business-day calculation' : ''}); using earliest deadline — confirm this date manually.`,
    };
  }

  if (maxOtherSpec && maxOtherDays > defaultDays) {
    return {
      days: maxOtherSpec.approxDays,
      unit: maxOtherSpec.unit,
      value: maxOtherSpec.value,
      ...(maxOtherSpec.isBusinessDays ? { isBusinessDays: true } : {}),
      matched: false,
      conflict: false,
      candidates: [maxOtherSpec.approxDays],
      candidateSpecs: [maxOtherSpec],
      needsReview: true,
      reason: `No explicit non-renewal notice window parsed from renewal clause, but document contains a ${maxOtherSpec.value}-${maxOtherSpec.isBusinessDays ? 'business-' : ''}${maxOtherSpec.unit} notice clause; using earliest deadline — confirm this date manually.`,
    };
  }

  return {
    days: defaultDays,
    unit: 'days',
    value: defaultDays,
    matched: false,
    conflict: false,
    candidates: [],
    candidateSpecs: [{ unit: 'days', value: defaultDays, approxDays: defaultDays }],
    needsReview: true,
    reason: unparsedRenewalClause
      ? `Renewal/non-renewal sentence found without a parseable notice period; using ${defaultDays}-day default — confirm this date manually.`
      : `No explicit renewal/non-renewal notice window found; using ${defaultDays}-day default — confirm this date manually.`,
  };
}

/** Convenience wrapper returning the extracted renewal notice window in days. */
export function extractNoticeWindowDays(text: string, defaultDays: number): number {
  return extractNoticeWindow(text, defaultDays).days;
}

export type EvidenceState = 'affirmed' | 'mentioned_unconfirmed' | 'negated' | 'absent';

export const DEFAULT_RECORD_NEGATION_RE =
  /\b(?:not\s+(?:located|found|adopted|executed|signed|filed|entered|in\s+place|available|completed|on\s+file|maintained|reconciled|implemented|established|provided|confirmed|yet\s+(?:executed|signed|adopted|filed|completed))|cannot\s+(?:locate|find|verify|confirm|produce)|can't\s+(?:locate|find|verify|confirm|produce)|could\s+not\s+(?:locate|find|verify|confirm|produce)|couldn't\s+(?:locate|find|verify|confirm|produce)|unable\s+to\s+(?:locate|find|verify|confirm|produce)|unlocated|lost\s+(?:the\s+)?(?:signed|executed|original)?\s*(?:copy|record|document|agreement|bylaws|charter|consent|piia|dpa)|(?:signed|executed|original)?\s*copy\s+(?:is\s+)?(?:missing|lost|unavailable|not\s+located|not\s+found)|have\s+no\b|has\s+no\b|had\s+no\b|never\s+(?:adopted|executed|signed|filed|entered|created|completed)|none\s+(?:exist|located|found|on\s+file|executed|signed)|do(?:es)?\s+not\s+(?:exist|have)|nobody\s+(?:has\s+)?(?:executed|signed)|no\s+one\s+(?:has\s+)?(?:executed|signed)|neither\s+party\s+has\s+(?:executed|signed)|have\s+not\s+entered|has\s+not\s+entered|haven't\s+entered|hasn't\s+entered|missing|unsigned|unexecuted|draft\s+only|blank\s+form|template\s+(?:only|piia|ciiaa|dpa|agreement|form)|unexecuted\s+form|to\s+be\s+(?:executed|signed|adopted|drafted)|pending\s+(?:execution|signature|adoption)|without\s+(?:a\s+|an\s+|any\s+)?(?:signed|executed|adopted))\b/i;

/**
 * Matches prescriptive, modal, future, or conditional phrasing that expresses a policy,
 * requirement, or future intention rather than an already-executed historical record.
 */
export const DEFAULT_MODAL_OR_PRESCRIPTIVE_RE =
  /\b(?:must\s+(?:be|sign|execute|adopt|file|enter|include|provide|report|maintain|reconcile|obtain|complete)|shall\s+(?:be|sign|execute|adopt|file|enter|include|provide|report|maintain|reconcile|obtain|complete)|should\s+(?:be|sign|execute|adopt|file|enter|include|provide|report|maintain|reconcile|obtain|complete)|ought\s+to\b|needs?\s+to\s+(?:be|sign|execute|adopt|file|enter|include|provide|obtain|complete)|(?:has|have)\s+to\s+(?:be|sign|execute|adopt|file|enter|include|provide|obtain|complete)|required\s+to\s+(?:be|sign|execute|adopt|file|enter|include|provide|obtain|complete)|will\s+(?:be|sign|execute|adopt|file|enter|include|provide|obtain|complete)|would\s+(?:be|sign|execute|adopt|file|enter|include)|may\s+be\s+(?:signed|executed|adopted|filed|entered|included)|can\s+be\s+(?:signed|executed|adopted|filed|entered)|plan(?:s|ning)?\s+to\s+(?:sign|execute|adopt|file|enter|complete)|intend(?:s|ing)?\s+to\s+(?:sign|execute|adopt|file|enter|complete)|before\s+(?:the\s+)?(?:start\s+date|launch|closing|onboarding|hiring|processing)|prior\s+to\s+(?:the\s+)?(?:start\s+date|launch|closing|onboarding|hiring|processing))\b/i;

/**
 * Detects partial execution / incomplete coverage in a sentence (e.g., "Only 3 of 7 engineers
 * have signed the PIIA", "4/6 contractors signed", "60% signed", "not all employees signed").
 * Returns a concise reason string when partial coverage is detected, or `null` otherwise.
 */
export function detectPartialCoverage(sentence: string): string | null {
  // Ratio patterns: "3 of 7", "3 out of 7", "3/7" (avoiding MM/DD/YYYY dates)
  const ofRe = /\b(\d{1,4})\s+(?:of|out\s+of)\s+(\d{1,4})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = ofRe.exec(sentence)) !== null) {
    const num = Number(m[1]);
    const denom = Number(m[2]);
    if (Number.isInteger(num) && Number.isInteger(denom) && denom > 1 && num < denom) {
      return `partial coverage (${num} of ${denom})`;
    }
  }

  const slashRe =
    /(?<!\d\/)\b(\d{1,3})\s*\/\s*(\d{1,3})\b(?!\s*\/\s*\d{2,4})\s+(?:founders?|employees?|engineers?|contractors?|staff|team\s+members?|vendors?|directors?|stockholders?|signatories?|signed|executed|completed)/gi;
  while ((m = slashRe.exec(sentence)) !== null) {
    const num = Number(m[1]);
    const denom = Number(m[2]);
    if (Number.isInteger(num) && Number.isInteger(denom) && denom > 1 && num < denom) {
      return `partial coverage (${num}/${denom})`;
    }
  }

  const pctRe = /\b(\d{1,2})\s*%\s*(?:of\s+)?(?:founders?|employees?|engineers?|contractors?|vendors?|have\s+signed|signed|executed|completed|covered)/gi;
  while ((m = pctRe.exec(sentence)) !== null) {
    const pct = Number(m[1]);
    if (Number.isInteger(pct) && pct >= 0 && pct < 100) {
      return `partial coverage (${pct}%)`;
    }
  }

  const qualRe =
    /\b(?:only\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:founders?|employees?|engineers?|contractors?|vendors?|directors?|have\s+signed|signed|executed)|(?:one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:of\s+(?:the\s+)?|out\s+of\s+(?:the\s+)?)(?:\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:founders?|employees?|engineers?|contractors?|vendors?|directors?)|half\s+of\s+(?:the\s+)?(?:founders?|employees?|engineers?|contractors?|vendors?|team)|not\s+all\s+(?:founders?|employees?|engineers?|contractors?|vendors?|directors?)|partial(?:ly)?\s+(?:signed|executed|completed|covered)|(?:some|several|most|few)\s+(?:of\s+the\s+)?(?:founders?|employees?|engineers?|contractors?|vendors?)\s+(?:have\s+)?(?:signed|executed)|remaining\s+(?:\d+\s+)?(?:founders?|employees?|engineers?|contractors?|vendors?)\s+(?:have\s+not|haven't|still\s+need|are\s+unsigned|unsigned|pending))\b/i;
  const qm = qualRe.exec(sentence);
  if (qm) {
    return `partial coverage ("${qm[0]}")`;
  }

  return null;
}

/**
 * Evaluates sentence-level documentary evidence for a topic across a corpus:
 * - `'affirmed'`: at least one non-negated, non-modal, non-partial sentence matches `topicRe` AND `affirmativeRe` (and no explicit negation overrides it).
 * - `'negated'`: a matching sentence explicitly negates existence, execution, locatability, or reports partial coverage.
 * - `'mentioned_unconfirmed'`: the topic is mentioned without negation (including modal/prescriptive requirements like "must be signed" or "should include"), without affirmative execution evidence.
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
      detectPartialCoverage(sentence) !== null ||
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

    if (DEFAULT_MODAL_OR_PRESCRIPTIVE_RE.test(sentence)) {
      sawMentioned = true;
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

/**
 * Standard metadata attached to every Clock whose date or notice period was parsed from
 * document text, flagging "confirm this date" until a person explicitly accepts it.
 */
export function textDerivedClockMeta(extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(extra ?? {}),
    dateSource: 'document_text',
    dateConfirmed: false,
    requiresDateConfirmation: true,
    confirmationPrompt: 'Confirm this date',
  };
}

export interface UnconfirmedClockNotice {
  unconfirmedClocks: Array<{
    id: string;
    deadline: string;
    triggerEvent: string;
    severity: string;
    confirmationPrompt: string;
  }>;
  summarySuffix: string;
}

/**
 * Formats a human-visible "confirm this date" notice for Proof & Gap Matrix findings
 * covering any Clock whose date or notice period came from unconfirmed document text.
 */
export function formatUnconfirmedClockNotice(clocks: readonly Clock[]): UnconfirmedClockNotice {
  const unconfirmed = clocks
    .filter(
      c =>
        (c.metadata?.['dateSource'] === 'document_text' ||
          c.metadata?.['requiresDateConfirmation'] === true) &&
        c.metadata?.['dateConfirmed'] !== true,
    )
    .map(c => ({
      id: c.id,
      deadline: c.computedDeadline,
      triggerEvent: c.triggerEvent,
      severity: c.consequenceSeverity,
      confirmationPrompt: 'Confirm this date',
    }));

  if (unconfirmed.length === 0) {
    return { unconfirmedClocks: [], summarySuffix: '' };
  }

  const datesList = unconfirmed.map(c => c.deadline).join(', ');
  const summarySuffix =
    unconfirmed.length === 1
      ? `Clock date ${datesList} was parsed from document text — confirm this date before relying on it.`
      : `Clock dates (${datesList}) were parsed from document text — confirm this date for each clock before relying on it.`;

  return { unconfirmedClocks: unconfirmed, summarySuffix };
}
