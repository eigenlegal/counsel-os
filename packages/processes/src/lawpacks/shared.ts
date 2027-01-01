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

/**
 * Matches sentences explicitly governing non-renewal, opt-out, termination/cancellation prior to
 * renewal/end-of-term, intent to vacate, or automatic continuation for another term.
 */
const OPT_OUT_INTENT_RE =
  /\b(?:non-?renewal|opt-?out|not\s+to\s+renew|elect(?:s|ing)?\s+not\s+to\s+renew|prevent\s+(?:auto(?:matic)?[\s-]*)?renewal|avoid\s+(?:auto(?:matic)?[\s-]*)?renewal|decline\s+renewal|auto(?:matically)?[\s-]*renew\w*|renews?\s+automatically|continues?\s+(?:in\s+effect\s+)?for\s+(?:another|successive|additional|an?\s+additional|one|a\s+further)\s+(?:year|term|period|month)|intent\s+to\s+vacate|notice\s+to\s+vacate|vacate\s+the\s+premises|move\s+out|surrender\s+the\s+premises|terminat(?:e|es|ing|ion)\b[^.!?\n]{0,140}\b(?:notice|before\s+(?:the\s+)?(?:expiration|expiry|renewal|end\s+of)|prior\s+to\s+(?:the\s+)?(?:expiration|expiry|renewal|end\s+of)|term|lease)|cancel(?:s|ed|led|ing|ling|lation)?\b[^.!?\n]{0,140}\b(?:notice|before\s+(?:the\s+)?(?:expiration|expiry|renewal|end\s+of)|prior\s+to\s+(?:the\s+)?(?:expiration|expiry|renewal|end\s+of)|term|lease|continues?)|(?:written|advance|prior)\s+notice\s+(?:of\s+(?:non-?renewal|termination|cancellation|intent\s+to\s+(?:vacate|terminate|cancel|not\s+renew))|to\s+(?:terminate|cancel|vacate|opt-?out)))\b/i;

/**
 * Shorthand expiration/lease-end line (e.g. "Lease End Date: 2027-06-30 with 30 days prior written notice")
 * accepted only when the sentence is NOT about an unrelated non-opt-out topic.
 */
const SHORTHAND_EXPIRATION_NOTICE_RE =
  /\b(?:expiration\s+date|lease\s+(?:end|expiration)\s+date)\b[^.!?\n]{0,120}\b(?:prior\s+|advance\s+)?(?:written\s+)?notice\b/i;

/**
 * Non-opt-out notice topics (showing/entering premises, fee/price/rent changes, breach cure,
 * invoice payment, policy/tier modifications) that must NEVER be accepted as the opt-out window.
 */
const NON_OPT_OUT_NOTICE_TOPIC_RE =
  /\b(?:show\s+the\s+premises|enter\s+the\s+premises|entry\s+into\s+the\s+premises|access\s+the\s+premises|inspect\s+the\s+premises|change\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|increase\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|adjust\s+(?:its\s+|the\s+)?(?:fees?|pric\w*|rates?|rent)|(?:fee|price|rate|rent)\s+(?:change|increase|adjustment)|cure\s+(?:a\s+|any\s+|such\s+)?(?:breach|default|material\s+breach)|pay\s+(?:all\s+|undisputed\s+)?invoices?|modify\s+(?:these\s+)?(?:terms|service\s+tiers?)|update\s+(?:its\s+)?sub-?processor)\b/i;

const END_OF_TERM_FRAGMENT =
  '(?:expiration|expiry|renewal|lease\\s+end|term\\s+end|end\\s+of\\s+(?:the\\s+)?(?:initial\\s+|current\\s+|then-current\\s+|applicable\\s+)?(?:term|lease|period)|end)';

export interface NoticeWindowExtraction {
  days: number;
  matched: boolean;
  conflict: boolean;
  candidates: number[];
  needsReview: boolean;
  reason?: string;
}

/**
 * Extracts renewal / non-renewal / termination / vacate advance notice window days, strictly
 * bound to opt-out/non-renewal/termination/cancel/vacate clauses so unrelated notice clauses
 * (e.g. showing premises, fee increases, breach cure) are NEVER adopted as the opt-out window.
 *
 * Conservative safety net: also scans all other `N days ... notice` / `notice ... N days` clauses
 * in the document. If the document contains any larger notice count than the matched opt-out
 * window (or default), selects the LARGEST count (earliest opt-out deadline) and sets
 * `needsReview: true` so counsel reviews before any late clock can occur.
 */
export function extractNoticeWindow(text: string, defaultDays: number): NoticeWindowExtraction {
  const sentences = splitSentences(text);
  const optOutCandidates = new Set<number>();
  const otherNoticeCandidates = new Set<number>();

  const forwardRe = new RegExp(
    `\\b${DAY_EXPR_FRAGMENT}(?:'|’)?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?(?:notice|opt-?out|non-?renewal|before\\s+(?:the\\s+)?${END_OF_TERM_FRAGMENT}|prior\\s+to\\s+(?:the\\s+)?${END_OF_TERM_FRAGMENT})`,
    'gi',
  );
  const reverseRe = new RegExp(
    `(?:non-?renewal\\s+notice|opt-?out\\s+notice|notice\\s+of\\s+(?:non-?renewal|termination|cancellation|intent\\s+to\\s+vacate)|notice\\s+(?:window|period|deadline)|at\\s+least|no\\s+less\\s+than|not\\s+less\\s+than)\\s*(?:of\\s+|at\\s+least\\s+|[:\\-]\\s*)?${DAY_EXPR_FRAGMENT}`,
    'gi',
  );
  const anyNoticeForwardRe = new RegExp(
    `\\b${DAY_EXPR_FRAGMENT}(?:'|’)?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?notice\\b`,
    'gi',
  );
  const anyNoticeReverseRe = new RegExp(
    `\\bnotice\\b[^.!?\\n]{0,40}?\\b${DAY_EXPR_FRAGMENT}`,
    'gi',
  );

  for (const sentence of sentences) {
    const isExcludedTopic = NON_OPT_OUT_NOTICE_TOPIC_RE.test(sentence);
    const hasOptOutIntent =
      OPT_OUT_INTENT_RE.test(sentence) || SHORTHAND_EXPIRATION_NOTICE_RE.test(sentence);
    const isOptOutClause = hasOptOutIntent && !isExcludedTopic;

    if (isOptOutClause) {
      forwardRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = forwardRe.exec(sentence)) !== null) {
        const n = parseDayExprMatch(m[1], m[2], m[3]);
        if (n !== null) optOutCandidates.add(n);
      }

      reverseRe.lastIndex = 0;
      while ((m = reverseRe.exec(sentence)) !== null) {
        const n = parseDayExprMatch(m[1], m[2], m[3]);
        if (n !== null) optOutCandidates.add(n);
      }
    } else {
      anyNoticeForwardRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = anyNoticeForwardRe.exec(sentence)) !== null) {
        const n = parseDayExprMatch(m[1], m[2], m[3]);
        if (n !== null) otherNoticeCandidates.add(n);
      }

      anyNoticeReverseRe.lastIndex = 0;
      while ((m = anyNoticeReverseRe.exec(sentence)) !== null) {
        const n = parseDayExprMatch(m[1], m[2], m[3]);
        if (n !== null) otherNoticeCandidates.add(n);
      }
    }
  }

  const sortedOptOut = [...optOutCandidates].sort((a, b) => a - b);
  const sortedOther = [...otherNoticeCandidates].sort((a, b) => a - b);
  const maxOtherNotice = sortedOther.length > 0 ? sortedOther[sortedOther.length - 1]! : 0;

  if (sortedOptOut.length === 1) {
    const matchedDays = sortedOptOut[0]!;
    if (maxOtherNotice > matchedDays) {
      const combined = [...new Set([...sortedOptOut, maxOtherNotice])].sort((a, b) => a - b);
      return {
        days: maxOtherNotice,
        matched: true,
        conflict: true,
        candidates: combined,
        needsReview: true,
        reason: `Document contains a larger notice window (${maxOtherNotice} days) alongside the matched opt-out window (${matchedDays} days); using ${maxOtherNotice} days (earliest deadline) — manual review required.`,
      };
    }
    return {
      days: matchedDays,
      matched: true,
      conflict: false,
      candidates: sortedOptOut,
      needsReview: false,
    };
  }

  if (sortedOptOut.length > 1) {
    const combined = [...new Set([...sortedOptOut, ...(maxOtherNotice > 0 ? [maxOtherNotice] : [])])].sort(
      (a, b) => a - b,
    );
    const safest = combined[combined.length - 1]!;
    return {
      days: safest,
      matched: true,
      conflict: true,
      candidates: combined,
      needsReview: true,
      reason: `Conflicting renewal notice windows (${combined.join(' vs ')} days); using ${safest} days (earliest deadline) — manual review required.`,
    };
  }

  if (maxOtherNotice > defaultDays) {
    return {
      days: maxOtherNotice,
      matched: false,
      conflict: false,
      candidates: [maxOtherNotice],
      needsReview: true,
      reason: `No explicit non-renewal notice window matched, but document contains a ${maxOtherNotice}-day notice clause; using ${maxOtherNotice} days (earliest deadline) — verify contract notice clause manually.`,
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
