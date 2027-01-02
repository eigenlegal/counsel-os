import {
  verifyCitationGrounding,
  type ExtractedNoticeWindow,
  type SemanticCitation,
  type SemanticDocumentInput,
} from '../semantic-extractor';
import { clipText, MONTH_MAP, parseDateWithAmbiguity } from './shared';

/**
 * Deterministic binding of an extracted VALUE to its own citation quote.
 *
 * `verifyCitationGrounding` proves only that a quote exists in the source. It does not prove that
 * the date or number beside the quote is the one that the quote states. This module closes that
 * gap. It reads numerals and calendar dates only. It never decides what a clause means: the
 * `SemanticExtractor` owns the role of a value, and this module owns its presence in the text.
 */

// ── Dates stated in a quote ─────────────────────────────────────────────────

const MONTH_ALTERNATION = Object.keys(MONTH_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');

const DATE_IN_TEXT_RE = new RegExp(
  [
    String.raw`(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)`,
    String.raw`(?<![\d/])\d{1,2}\/\d{1,2}\/\d{4}(?![\d/])`,
    String.raw`\b(?:${MONTH_ALTERNATION})\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b`,
    String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:day\s+)?(?:of\s+)?(?:${MONTH_ALTERNATION})\.?,?\s+\d{4}\b`,
  ].join('|'),
  'gi',
);

/** Returns every complete calendar date (as ISO) that `text` states, in order, without duplicates. */
export function datesInText(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.replace(/\s+/g, ' ').matchAll(DATE_IN_TEXT_RE)) {
    const parsed = parseDateWithAmbiguity(m[0].replace(/\bday\s+/i, ''));
    if (parsed) {
      for (const iso of parsed.candidates) out.add(iso);
    }
  }
  return [...out];
}

/**
 * True when `quote` states the date in `rawDate`. A complete date matches in any supported format
 * ("March 1, 2027" supports "2027-03-01"). A partial date ("2024") must occur literally.
 */
export function quoteStatesDate(quote: string, rawDate: string): boolean {
  const parsed = parseDateWithAmbiguity(rawDate);
  if (parsed) {
    const quoted = datesInText(quote);
    return parsed.candidates.some(iso => quoted.includes(iso));
  }
  const needle = rawDate.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) return false;
  const hay = quote.replace(/\s+/g, ' ').toLowerCase();
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    const before = hay[i - 1] ?? ' ';
    const after = hay[i + needle.length] ?? ' ';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
  }
  return false;
}

// ── Quantities stated in a quote ────────────────────────────────────────────

export type QuantityUnit =
  | 'days'
  | 'weeks'
  | 'months'
  | 'years'
  | 'hours'
  | 'percent'
  | 'times'
  | 'usd'
  | 'net'
  | 'grouped_number';

export interface StatedQuantity {
  value: number;
  unit: QuantityUnit;
  isBusinessDays: boolean;
  /** True when words and digits disagree, such as "thirty (60) days". */
  conflict: boolean;
}

const SMALL_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const SCALES: Record<string, number> = { thousand: 1_000, million: 1_000_000, billion: 1_000_000_000 };
const CURRENCY_SCALES: Record<string, number> = { ...SCALES, k: 1_000, m: 1_000_000, mm: 1_000_000 };
const UNIT_WORDS: Record<string, QuantityUnit> = {
  day: 'days', days: 'days',
  week: 'weeks', weeks: 'weeks',
  month: 'months', months: 'months',
  year: 'years', years: 'years', yr: 'years', yrs: 'years',
  hour: 'hours', hours: 'hours', hr: 'hours', hrs: 'hours', h: 'hours',
  percent: 'percent', '%': 'percent',
  times: 'times', x: 'times',
  dollars: 'usd', usd: 'usd',
};
const MULTIPLIER_WORDS: Record<string, number> = {
  double: 2, doubled: 2, twice: 2, triple: 3, tripled: 3, treble: 3,
};
/** Words that can stand between a number and its unit without a change to the number. */
const UNIT_QUALIFIERS = new Set(['calendar', 'consecutive', 'full', 'business', 'working']);

interface ParsedNumber {
  value: number;
  next: number;
  grouped: boolean;
}

function parseDigits(tokens: readonly string[], i: number): ParsedNumber | null {
  const t = tokens[i];
  if (!t || !/^\d/.test(t)) return null;
  // A digit beside a slash is part of a fraction or a split limit ("1 1/2", "100/300"), not a value.
  if (tokens[i - 1] === '/' || tokens[i + 1] === '/') return null;
  const scale = SCALES[tokens[i + 1] ?? ''];
  return {
    value: Number(t.replace(/,/g, '')) * (scale ?? 1),
    next: i + (scale ? 2 : 1),
    grouped: t.includes(','),
  };
}

function parseNumberWords(tokens: readonly string[], i: number): ParsedNumber | null {
  let total = 0;
  let current = 0;
  let j = i;
  let consumed = false;
  for (;;) {
    let k = j;
    if (consumed && tokens[k] === '-') k += 1;
    else if (consumed && tokens[k] === 'and' && /^(?:hundred|thousand|million|billion)$/.test(tokens[j - 1] ?? '')) k += 1;
    const t = tokens[k] ?? '';
    if (t in SMALL_NUMBERS) {
      const n = SMALL_NUMBERS[t]!;
      const room = current % 100;
      if (room !== 0 && !(room >= 20 && room % 10 === 0 && n < 10)) break;
      current += n;
    } else if (t in TENS) {
      if (current % 100 !== 0) break;
      current += TENS[t]!;
    } else if (t === 'hundred' && current >= 1 && current <= 9) {
      current *= 100;
    } else if (t in SCALES && current > 0) {
      total += current * SCALES[t]!;
      current = 0;
    } else {
      break;
    }
    j = k + 1;
    consumed = true;
  }
  return consumed ? { value: total + current, next: j, grouped: false } : null;
}

const parseNumber = (tokens: readonly string[], i: number): ParsedNumber | null =>
  parseDigits(tokens, i) ?? parseNumberWords(tokens, i);

/**
 * Returns every quantity with a unit that `text` states: "90 days", "thirty (30) days",
 * "Net 45", "48-hour", "250%", "double", "$1 million". Calendar dates are removed first.
 */
export function quantitiesInText(text: string): StatedQuantity[] {
  const cleaned = text.replace(/\s+/g, ' ').replace(DATE_IN_TEXT_RE, ' ; ').toLowerCase();
  const tokens =
    cleaned.match(/\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|[a-z]+|[$%()\/;:,.\-]/g) ?? [];
  const out: StatedQuantity[] = [];

  let i = 0;
  while (i < tokens.length) {
    const multiplier = MULTIPLIER_WORDS[tokens[i]!];
    if (multiplier) {
      out.push({ value: multiplier, unit: 'times', isBusinessDays: false, conflict: false });
      i += 1;
      continue;
    }
    const first = parseNumber(tokens, i);
    if (!first) {
      i += 1;
      continue;
    }

    const previous = tokens[i - 1] === '-' ? tokens[i - 2] : tokens[i - 1];
    const isCurrency = previous === '$' || previous === 'usd';
    const isNet = previous === 'net';
    let value = first.value;
    let next = first.next;
    // The second form of the number, when it disagrees with the first: "thirty (60) days".
    let other: number | null = null;
    if (isCurrency && tokens[next] && CURRENCY_SCALES[tokens[next]!]) {
      value *= CURRENCY_SCALES[tokens[next]!]!;
      next += 1;
    }

    // "thirty (30) days" and "30 (thirty) days": both forms must agree.
    if (tokens[next] === '(') {
      const start = tokens[next + 1] === '$' ? next + 2 : next + 1;
      const inner = parseNumber(tokens, start);
      const close = inner && tokens[inner.next] === '%' ? inner.next + 1 : inner?.next;
      if (inner && close !== undefined && tokens[close] === ')') {
        if (inner.value !== value) other = inner.value;
        next = close + 1;
      }
    }

    let unitAt = next;
    let isBusinessDays = false;
    while (tokens[unitAt] === '-' || UNIT_QUALIFIERS.has(tokens[unitAt] ?? '')) {
      if (tokens[unitAt] === 'business' || tokens[unitAt] === 'working') isBusinessDays = true;
      unitAt += 1;
    }
    const unit = UNIT_WORDS[tokens[unitAt] ?? ''];

    // Both forms of a disagreement are kept, so a deadline can use the earlier one.
    const push = (u: QuantityUnit) => {
      for (const v of other === null ? [value] : [value, other]) {
        out.push({ value: v, unit: u, isBusinessDays: u === 'days' && isBusinessDays, conflict: other !== null });
      }
    };
    if (isCurrency) push('usd');
    else if (unit) push(unit);
    else if (first.grouped) push('grouped_number');
    if (isNet) push('net');
    i = Math.max(next, i + 1);
  }
  return out;
}

const agreed = (quote: string): StatedQuantity[] => quantitiesInText(quote).filter(q => !q.conflict);
const calendarDays = (q: StatedQuantity): number | null =>
  q.unit === 'days' && !q.isBusinessDays ? q.value : q.unit === 'weeks' ? q.value * 7 : null;

/** Payment terms: "Net 45", "within 45 days", "within two weeks". */
export const quoteStatesNetDays = (quote: string, days: number): boolean =>
  agreed(quote).some(q => (q.unit === 'net' && q.value === days) || calendarDays(q) === days);

/** Survival terms: "three (3) years" or "36 months". */
export const quoteStatesYears = (quote: string, years: number): boolean =>
  agreed(quote).some(
    q => (q.unit === 'years' && q.value === years) || (q.unit === 'months' && q.value === years * 12),
  );

/** Incident windows: "72 hours" or "3 days". Business days do not convert to a fixed hour count. */
export const quoteStatesHours = (quote: string, hours: number): boolean =>
  agreed(quote).some(q => {
    if (q.unit === 'hours') return q.value === hours;
    const days = calendarDays(q);
    return days !== null && days * 24 === hours;
  });

/** Exercise windows: "90 days", or "three (3) months" when the value agrees with the month length. */
export const quoteStatesDayCount = (quote: string, days: number): boolean =>
  agreed(quote).some(q => {
    if (q.unit === 'months') return days >= q.value * 30 && days <= q.value * 31;
    if (q.unit === 'years') return days === q.value * 365 || days === q.value * 366;
    return calendarDays(q) === days;
  });

/** Rent multipliers: "250%", "2.5 times", "double". */
export const quoteStatesPercent = (quote: string, percent: number): boolean =>
  agreed(quote).some(
    q =>
      (q.unit === 'percent' && q.value === percent) ||
      (q.unit === 'times' && Math.abs(q.value * 100 - percent) < 1e-6),
  );

/** Money: "$300,000", "$1 million", "one hundred thousand dollars", or a grouped "300,000". */
export const quoteStatesUsd = (quote: string, usd: number): boolean =>
  agreed(quote).some(q => (q.unit === 'usd' || q.unit === 'grouped_number') && q.value === usd);

// ── Grounding ledger shared by all LawPacks ─────────────────────────────────

const MAX_ISSUE_CHARS = 400;

/**
 * Collects verified citations and the reasons for each rejected claim. Every rejection makes an
 * issue, so a LawPack cannot drop a claim without a visible review item.
 */
export class GroundingLedger {
  readonly issues: string[] = [];

  constructor(private readonly documents: readonly SemanticDocumentInput[]) {}

  reject(label: string, reason: string): void {
    const issue = clipText(`${label}: ${reason}`, MAX_ISSUE_CHARS);
    if (!this.issues.includes(issue)) this.issues.push(issue);
  }

  /** Verifies a citation. With `sourceUri`, the quote must come from that document. */
  cite(
    label: string,
    citation: SemanticCitation | undefined,
    opts: { sourceUri?: string } = {},
  ): SemanticCitation | undefined {
    if (!citation) return undefined;
    const res = verifyCitationGrounding(citation, this.documents);
    if (!res.grounded || !res.matchedFactId || !res.matchedSourceUri) {
      this.reject(label, res.reason ?? 'ungrounded citation');
      return undefined;
    }
    if (opts.sourceUri !== undefined && res.matchedSourceUri !== opts.sourceUri) {
      this.reject(label, `citation is from ${res.matchedSourceUri}, not from ${opts.sourceUri}.`);
      return undefined;
    }
    return { ...citation, factId: res.matchedFactId, sourceUri: res.matchedSourceUri };
  }

  citeAll(
    label: string,
    citations: readonly SemanticCitation[],
    opts: { sourceUri?: string } = {},
  ): SemanticCitation[] {
    return citations
      .map(c => this.cite(label, c, opts))
      .filter((c): c is SemanticCitation => c !== undefined);
  }

  /** Keeps the items that have a grounded citation. */
  citedItems<T extends { citation: SemanticCitation }>(label: string, items: readonly T[]): T[] {
    return items.flatMap(item => {
      const citation = this.cite(label, item.citation);
      return citation ? [{ ...item, citation }] : [];
    });
  }

  /** Keeps the dated items whose own grounded quote states the date. */
  datedItems<T extends { rawDateText: string; citation: SemanticCitation }>(
    label: string,
    items: readonly T[],
    opts: { sourceUri?: string } = {},
  ): T[] {
    return items.flatMap(item => {
      const citation = this.cite(label, item.citation, opts);
      return this.date(label, item.rawDateText, citation) ? [{ ...item, citation: citation! }] : [];
    });
  }

  /** Returns `rawDate` only when its grounded quote states that date. */
  date(
    label: string,
    rawDate: string | undefined,
    citation: SemanticCitation | undefined,
  ): string | undefined {
    if (!rawDate?.trim()) return undefined;
    if (!citation) {
      this.reject(label, `date "${rawDate}" has no grounded citation.`);
      return undefined;
    }
    if (!quoteStatesDate(citation.quote, rawDate)) {
      this.reject(label, `date "${rawDate}" is not in its cited quote "${clipText(citation.quote, 120)}".`);
      return undefined;
    }
    return rawDate;
  }

  /** Returns `value` only when its grounded quote states that number with the applicable unit. */
  number(
    label: string,
    value: number | null | undefined,
    citation: SemanticCitation | undefined,
    quoteStates: (quote: string, value: number) => boolean,
  ): number | null {
    if (value === null || value === undefined) return null;
    if (!citation) {
      this.reject(label, `value ${value} has no grounded citation.`);
      return null;
    }
    if (!quoteStates(citation.quote, value)) {
      this.reject(label, `value ${value} is not in its cited quote "${clipText(citation.quote, 120)}".`);
      return null;
    }
    return value;
  }

  /** Returns true for a grounded risk flag. An ungrounded risk makes a review item. */
  risk(label: string, flagged: boolean, citation: SemanticCitation | undefined): boolean {
    if (flagged && !citation) {
      this.reject(label, 'risk was flagged without a grounded quote; it is not cleared.');
    }
    return flagged && citation !== undefined;
  }

  /**
   * Verifies notice windows. When a quote does not state the extracted period, the periods that the
   * quote does state replace it and are marked ambiguous, so the Kernel uses the earliest deadline
   * and asks for review. `unresolved` is true when a window had to be dropped.
   */
  noticeWindows(
    label: string,
    windows: readonly ExtractedNoticeWindow[],
    opts: { sourceUri?: string } = {},
  ): { windows: ExtractedNoticeWindow[]; unresolved: boolean } {
    const kept: ExtractedNoticeWindow[] = [];
    let unresolved = false;
    for (const w of windows) {
      const citation = this.cite(label, w.citation, opts);
      if (!citation) {
        unresolved = true;
        continue;
      }
      const stated = quantitiesInText(citation.quote).filter(
        (q): q is StatedQuantity & { unit: 'days' | 'weeks' | 'months' } =>
          (q.unit === 'days' || q.unit === 'weeks' || q.unit === 'months') &&
          Number.isInteger(q.value) &&
          q.value >= 1 &&
          q.value <= 365,
      );
      const supported = stated.some(
        q =>
          !q.conflict &&
          q.unit === w.unit &&
          q.value === w.value &&
          q.isBusinessDays === (w.unit === 'days' && w.isBusinessDays),
      );
      if (supported) {
        kept.push({ ...w, citation });
        continue;
      }
      this.reject(
        label,
        `notice period ${w.value} ${w.isBusinessDays ? 'business ' : ''}${w.unit} is not in its cited quote "${clipText(citation.quote, 120)}".`,
      );
      if (stated.length === 0) unresolved = true;
      for (const q of stated) {
        kept.push({
          ...w,
          value: q.value,
          unit: q.unit,
          isBusinessDays: q.isBusinessDays,
          ambiguousOrConflicting: true,
          citation,
        });
      }
    }
    return { windows: kept, unresolved };
  }
}

/** Selects the grounding issues that belong to one verifier's domain. */
export function issuesForDomain(issues: readonly string[], ...prefixes: string[]): string[] {
  return issues.filter(i => prefixes.some(p => i.startsWith(p)));
}

/** One bounded review sentence for a finding. Returns null when there is nothing to review. */
export function groundingReviewNote(issues: readonly string[]): string | null {
  if (issues.length === 0) return null;
  const shown = issues.slice(0, 3).map(i => clipText(i, 220));
  const more = issues.length > shown.length ? ` (+${issues.length - shown.length} more)` : '';
  return `${issues.length} extracted item(s) did not match the cited source text and need review — ${shown.join(' | ')}${more}`;
}
