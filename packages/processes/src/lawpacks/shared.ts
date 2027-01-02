import { basename } from 'node:path';
import { scanTextBrackets } from '@counsel-os/documents';
import type { Clock, Fact, Norm, UpsertFactInput } from '@counsel-os/kernel';
import type { VerifierCheckOutput } from '../lawpack';
import {
  boundReason,
  clipText,
  type ExtractedNoticeWindow,
  type SemanticDocumentInput,
  type SemanticExtractionResult,
} from '../semantic-extractor';

export { clipText };

export const MONTH_MAP: Record<string, number> = {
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

export interface ParsedDateResult {
  /**
   * Canonical `YYYY-MM-DD` ISO date.
   * For ambiguous numeric slash dates (e.g. `03/04/2027` where both MM/DD and DD/MM
   * are valid and differ), this is the EARLIER valid date so computed deadline clocks
   * stay conservative while flagging `ambiguous: true` and `dateConfirmed: false`.
   */
  iso: string;
  ambiguous: boolean;
  /** Distinct valid ISO interpretations, sorted earliest-first. */
  candidates: string[];
  raw: string;
  warning?: string;
}

const SLASH_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const MONTH_ALT = Object.keys(MONTH_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');
const EMBEDDED_DATE_RE = new RegExp(
  [
    String.raw`(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)`,
    String.raw`(?<![\d/])\d{1,2}\/\d{1,2}\/\d{4}(?![\d/])`,
    String.raw`\b(?:${MONTH_ALT})\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b`,
    String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:day\s+)?(?:of\s+)?(?:${MONTH_ALT})\.?,?\s+\d{4}\b`,
  ].join('|'),
  'gi',
);

/**
 * Deterministically parses a single extracted date string (`YYYY-MM-DD`, `March 1, 2027`,
 * `1 March 2027`, `MM/DD/YYYY`, or `DD/MM/YYYY`), detecting ambiguous numeric slash dates
 * (e.g. `03/04/2027` where both month and day are 1–12 and differ) instead of silently
 * assuming US MM/DD order (M8).
 */
export function parseDateWithAmbiguity(raw: string): ParsedDateResult | null {
  const s = raw.trim().replace(/\s+/g, ' ');
  if (!s) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    const valid = formatValidUtcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return valid ? { iso: valid, ambiguous: false, candidates: [valid], raw: s } : null;
  }

  const mdy = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s);
  if (mdy) {
    const month = MONTH_MAP[mdy[1]!.toLowerCase()];
    if (!month) return null;
    const valid = formatValidUtcDate(Number(mdy[3]), month, Number(mdy[2]));
    return valid ? { iso: valid, ambiguous: false, candidates: [valid], raw: s } : null;
  }

  const dmy = /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(s);
  if (dmy) {
    const month = MONTH_MAP[dmy[2]!.toLowerCase()];
    if (!month) return null;
    const valid = formatValidUtcDate(Number(dmy[3]), month, Number(dmy[1]));
    return valid ? { iso: valid, ambiguous: false, candidates: [valid], raw: s } : null;
  }

  const slash = SLASH_DATE_RE.exec(s);
  if (slash) {
    const first = Number(slash[1]);
    const second = Number(slash[2]);
    const year = Number(slash[3]);
    const asMmDd = formatValidUtcDate(year, first, second);
    const asDdMm = formatValidUtcDate(year, second, first);
    if (asMmDd && asDdMm && asMmDd !== asDdMm) {
      const candidates = [asMmDd, asDdMm].sort();
      const earliest = candidates[0]!;
      return {
        iso: earliest,
        ambiguous: true,
        candidates,
        raw: s,
        warning: `Ambiguous numeric slash date "${s}" could be ${asMmDd} (MM/DD/YYYY) or ${asDdMm} (DD/MM/YYYY); using earlier date ${earliest} — confirm this date manually.`,
      };
    }
    const single = asMmDd ?? asDdMm;
    return single ? { iso: single, ambiguous: false, candidates: [single], raw: s } : null;
  }

  return null;
}

/** True when `raw` is a numeric slash date where both MM/DD and DD/MM are distinct valid calendar dates. */
export function isAmbiguousSlashDate(raw: string): boolean {
  return parseDateWithAmbiguity(raw)?.ambiguous === true;
}

/**
 * Resolves an extracted date string together with its verbatim citation quote so ambiguity
 * is detected both when the extractor preserves `"03/04/2027"` AND when it silently normalized
 * `"03/04/2027"` from the source quote into an ISO date like `"2027-03-04"` (M8).
 */
export function resolveGroundedDate(rawDate: string, citationQuote?: string): ParsedDateResult | null {
  const parsed = parseDateWithAmbiguity(rawDate);
  if (!parsed) return null;
  if (parsed.ambiguous || !citationQuote) return parsed;

  let unambiguousMatch = false;
  let ambiguousMatch: ParsedDateResult | null = null;
  for (const m of citationQuote.replace(/\s+/g, ' ').matchAll(EMBEDDED_DATE_RE)) {
    const token = parseDateWithAmbiguity(m[0].replace(/\bday\s+/i, ''));
    if (!token || !token.candidates.includes(parsed.iso)) continue;
    if (!token.ambiguous) {
      unambiguousMatch = true;
      break;
    }
    if (!ambiguousMatch) ambiguousMatch = token;
  }
  if (!unambiguousMatch && ambiguousMatch) {
    return ambiguousMatch;
  }
  return parsed;
}

/** Clock metadata fields emitted whenever a date came from an ambiguous numeric slash date. */
export function dateAmbiguityClockMeta(parsed: ParsedDateResult | null | undefined): Record<string, unknown> {
  if (!parsed?.ambiguous) return {};
  return {
    dateAmbiguous: true,
    ambiguousRawDate: parsed.raw,
    ambiguousDateCandidates: parsed.candidates,
    ...(parsed.warning ? { dateAmbiguityWarning: parsed.warning } : {}),
  };
}

/**
 * Deterministically normalizes a single extracted date string (`YYYY-MM-DD`, `MM/DD/YYYY`,
 * `DD/MM/YYYY`, `March 1, 2027`, `Mar. 1st, 2027`, `1 March 2027`) into a canonical `YYYY-MM-DD`
 * ISO date. Pass `{ rejectAmbiguous: true }` to reject ambiguous numeric slash dates like `03/04/2027`.
 */
export function parseDateToIso(raw: string, opts?: { rejectAmbiguous?: boolean }): string | null {
  const parsed = parseDateWithAmbiguity(raw);
  if (!parsed) return null;
  if (opts?.rejectAmbiguous && parsed.ambiguous) return null;
  return parsed.iso;
}

/** Subtracts `businessDays` weekdays (Mon–Fri; public holidays not subtracted) from a `YYYY-MM-DD` ISO date. */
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

/** Adds `deltaMonths` UTC calendar months to a `YYYY-MM-DD` ISO date string, clamping end-of-month cleanly. */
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

export interface NoticeWindowSpec {
  unit: 'days' | 'weeks' | 'months';
  value: number;
  isBusinessDays?: boolean;
  approxDays: number;
}

export interface NoticeWindowResolution {
  days: number;
  unit: 'days' | 'weeks' | 'months';
  value: number;
  isBusinessDays?: boolean;
  matched: boolean;
  conflict: boolean;
  candidates: number[];
  candidateSpecs: NoticeWindowSpec[];
  needsReview: boolean;
  reason?: string;
}

function toNoticeWindowSpec(w: Pick<ExtractedNoticeWindow, 'unit' | 'value' | 'isBusinessDays'>): NoticeWindowSpec {
  if (w.unit === 'months') {
    return { unit: 'months', value: w.value, approxDays: Math.min(365, w.value * 31) };
  }
  if (w.unit === 'weeks') {
    return { unit: 'weeks', value: w.value, approxDays: Math.min(365, w.value * 7) };
  }
  if (w.isBusinessDays) {
    return {
      unit: 'days',
      value: w.value,
      isBusinessDays: true,
      approxDays: Math.min(365, Math.ceil((w.value * 7) / 5)),
    };
  }
  return { unit: 'days', value: w.value, approxDays: w.value };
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
 * Deterministically resolves grounded LLM-extracted `ExtractedNoticeWindow[]` into a conservative
 * notice window specification (selecting the earliest opt-out deadline and flagging `needsReview`
 * on business days, conflicts, larger non-opt-out notices, unparsed clauses, or default fallbacks).
 */
export function resolveExtractedNoticeWindows(
  windows: readonly ExtractedNoticeWindow[] | undefined,
  defaultDays: number,
  opts?: { unparsedNoticeClause?: boolean },
): NoticeWindowResolution {
  const optOutMap = new Map<string, NoticeWindowSpec>();
  const otherMap = new Map<string, NoticeWindowSpec>();
  let anyFlaggedAmbiguous = false;

  for (const w of windows ?? []) {
    const spec = toNoticeWindowSpec(w);
    if (w.ambiguousOrConflicting) anyFlaggedAmbiguous = true;
    if (w.appliesTo === 'renewal_opt_out' || w.appliesTo === 'lease_non_renewal') {
      optOutMap.set(specKey(spec), spec);
    } else {
      otherMap.set(specKey(spec), spec);
    }
  }

  const sortedOptOut = [...optOutMap.values()].sort((a, b) => a.approxDays - b.approxDays);
  const sortedOther = [...otherMap.values()].sort((a, b) => a.approxDays - b.approxDays);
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
    if (opts?.unparsedNoticeClause || anyFlaggedAmbiguous) {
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
        reason: `Renewal notice clause was flagged ambiguous or partially unspecified alongside ${matchedSpec.value} ${matchedSpec.isBusinessDays ? 'business ' : ''}${matchedSpec.unit} — confirm this date manually.`,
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
      reason: `No explicit non-renewal notice window extracted from renewal clause, but document contains a ${maxOtherSpec.value}-${maxOtherSpec.isBusinessDays ? 'business-' : ''}${maxOtherSpec.unit} notice clause; using earliest deadline — confirm this date manually.`,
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
    reason: opts?.unparsedNoticeClause
      ? `Renewal/non-renewal clause had no explicit notice period; using ${defaultDays}-day default — confirm this date manually.`
      : `No explicit renewal/non-renewal notice window extracted; using ${defaultDays}-day default — confirm this date manually.`,
  };
}

/**
 * Deterministically computes the earliest opt-out deadline ISO date from `anchorIso`
 * using exact calendar months, weeks, business weekdays, or days.
 */
export function computeNoticeDeadlineIso(
  anchorIso: string,
  notice: NoticeWindowResolution,
): { deadline: string; effectiveDays: number } | null {
  const specs: NoticeWindowSpec[] =
    notice.candidateSpecs.length > 0
      ? notice.candidateSpecs
      : [
          {
            unit: notice.unit,
            value: notice.value,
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

/** Returns bound kernel norm IDs matching any of the requested citations. */
export function normIdsByCitation(norms: readonly Norm[], citations: readonly string[]): string[] {
  const wanted = new Set(citations.map(c => c.toUpperCase()));
  return norms.filter(n => wanted.has(n.citation.toUpperCase())).map(n => n.id);
}

/** Returns a readable short filename label for a Fact's source URI. */
export function factFileLabel(fact: Pick<Fact, 'id' | 'sourceRef'>): string {
  return basename(fact.sourceRef.uri || fact.id);
}

export interface FileBrackets {
  sourceUri: string;
  file: string;
  count: number;
  /** The document chunks that contain a bracket. */
  factIds: string[];
}

/**
 * Scans every chunk of every source file for unresolved drafting brackets and groups the result by
 * file. Ingestion divides a long file into many Facts, so a scan of one Fact is not a file scan.
 */
export function scanBracketsByFile(docFacts: readonly Fact[]): FileBrackets[] {
  const byUri = new Map<string, FileBrackets>();
  for (const f of docFacts) {
    const { count } = scanTextBrackets(f.content, f.sourceRef.uri);
    if (count === 0) continue;
    const entry = byUri.get(f.sourceRef.uri) ?? {
      sourceUri: f.sourceRef.uri,
      file: factFileLabel(f),
      count: 0,
      factIds: [],
    };
    entry.count += count;
    entry.factIds.push(f.id);
    byUri.set(f.sourceRef.uri, entry);
  }
  return [...byUri.values()];
}

/** Returns `ids` with each of `first` at the start. Ids that are not in `ids` are ignored. */
export function orderFactIds(ids: readonly string[], first: ReadonlyArray<string | undefined>): string[] {
  const known = new Set(ids);
  return [...new Set([...first.filter((id): id is string => id !== undefined && known.has(id)), ...ids])];
}

/**
 * Standard metadata attached to every Clock whose date or notice period was derived from
 * document text, flagging "confirm this date" (`dateConfirmed: false`) until human-verified.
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
    ambiguous?: boolean;
    ambiguousRawDate?: string;
    ambiguousDateCandidates?: string[];
    ambiguityWarning?: string;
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
        c.metadata?.['dateConfirmed'] !== true &&
        (c.metadata?.['dateConfirmed'] === false ||
          c.metadata?.['dateSource'] === 'document_text' ||
          c.metadata?.['requiresDateConfirmation'] === true ||
          c.metadata?.['dateAmbiguous'] === true),
    )
    .map(c => {
      const ambiguous = c.metadata?.['dateAmbiguous'] === true;
      const ambiguousRawDate =
        typeof c.metadata?.['ambiguousRawDate'] === 'string' ? c.metadata['ambiguousRawDate'] : undefined;
      const ambiguousDateCandidates = Array.isArray(c.metadata?.['ambiguousDateCandidates'])
        ? c.metadata['ambiguousDateCandidates'].filter((v): v is string => typeof v === 'string')
        : undefined;
      const ambiguityWarning =
        typeof c.metadata?.['dateAmbiguityWarning'] === 'string' ? c.metadata['dateAmbiguityWarning'] : undefined;
      return {
        id: c.id,
        deadline: c.computedDeadline,
        triggerEvent: c.triggerEvent,
        severity: c.consequenceSeverity,
        confirmationPrompt: 'Confirm this date',
        ...(ambiguous ? { ambiguous: true } : {}),
        ...(ambiguousRawDate ? { ambiguousRawDate } : {}),
        ...(ambiguousDateCandidates?.length ? { ambiguousDateCandidates } : {}),
        ...(ambiguityWarning ? { ambiguityWarning } : {}),
      };
    });

  if (unconfirmed.length === 0) {
    return { unconfirmedClocks: [], summarySuffix: '' };
  }

  const datesList = unconfirmed.map(c => c.deadline).join(', ');
  const ambiguityNotes = unconfirmed
    .map(c => c.ambiguityWarning)
    .filter((w): w is string => Boolean(w));
  const baseSuffix =
    unconfirmed.length === 1
      ? `Clock date ${datesList} was derived from document text — confirm this date before relying on it.`
      : `Clock dates (${datesList}) were derived from document text — confirm this date for each clock before relying on it.`;
  const summarySuffix = ambiguityNotes.length > 0 ? `${baseSuffix} ${ambiguityNotes.join(' ')}` : baseSuffix;

  return { unconfirmedClocks: unconfirmed, summarySuffix };
}

/**
 * Collects source document chunks (`SemanticDocumentInput[]`) from freshly discovered
 * workspace facts + active pre-seeded non-semantic facts.
 */
export function collectSemanticDocuments(
  discoveredFacts: readonly UpsertFactInput[],
  existingFacts: readonly Fact[],
): SemanticDocumentInput[] {
  const byId = new Map<string, SemanticDocumentInput>();
  for (const f of existingFacts) {
    if (f.id.startsWith('fact:semantic:') || f.id.startsWith('fact:deal:')) continue;
    byId.set(f.id, {
      factId: f.id,
      sourceUri: f.sourceRef.uri,
      label: f.sourceRef.label ?? basename(f.sourceRef.uri || f.id),
      content: f.content,
      ...(typeof f.data?.['extension'] === 'string' ? { extension: f.data['extension'] } : {}),
    });
  }
  for (const f of discoveredFacts) {
    const id = f.id;
    if (!id || id.startsWith('fact:semantic:') || id.startsWith('fact:deal:')) continue;
    byId.set(id, {
      factId: id,
      sourceUri: f.sourceRef.uri,
      label: f.sourceRef.label ?? basename(f.sourceRef.uri || id),
      content: f.content,
      ...(typeof f.data?.['extension'] === 'string' ? { extension: f.data['extension'] } : {}),
    });
  }
  return [...byId.values()].sort((a, b) => {
    const aMeta = a.sourceUri.toLowerCase().endsWith('/matter.md') ? 1 : 0;
    const bMeta = b.sourceUri.toLowerCase().endsWith('/matter.md') ? 1 : 0;
    if (aMeta !== bMeta) return aMeta - bMeta;
    return a.sourceUri.localeCompare(b.sourceUri) || a.factId.localeCompare(b.factId);
  });
}

export interface StoredSemanticEnvelope<T> {
  status: 'ok' | 'not_run' | 'error';
  reason?: string;
  providerId?: string;
  modelLocality?: 'local' | 'cloud';
  data?: T;
  groundingIssues: string[];
}

/** Converts an extractor result into the stored envelope. Grounds the data and bounds the reason. */
export function toSemanticEnvelope<TRaw, TGrounded>(
  res: SemanticExtractionResult<TRaw>,
  ground: (data: TRaw) => { grounded: TGrounded; issues: string[] },
): StoredSemanticEnvelope<TGrounded> {
  const base = { providerId: res.providerId, modelLocality: res.modelLocality };
  if (res.status === 'ok' && res.data) {
    const { grounded, issues } = ground(res.data);
    return { status: 'ok', ...base, data: grounded, groundingIssues: issues };
  }
  return {
    status: res.status === 'not_run' ? 'not_run' : 'error',
    ...(res.reason ? { reason: boundReason(res.reason) } : {}),
    ...base,
    groundingIssues: [],
  };
}

/**
 * True when semantic analysis gave no result for a finding: no provider ran, or the provider
 * failed. Generators must not draft legal remediation from such a finding.
 */
export function semanticAnalysisMissing(output: Pick<VerifierCheckOutput, 'evidence'>): boolean {
  const status = output.evidence?.['semanticAnalysisStatus'];
  return status === 'semantic_analysis_not_run' || status === 'semantic_analysis_error';
}

/**
 * Builds an honest `warn` verifier output when `SemanticExtractor` did not run (e.g. headless
 * offline with no configured LLM or cloud model blocked by `local_only` policy) or failed —
 * ensuring LawPacks NEVER fall back to brittle regex PASS verdicts.
 */
export function semanticAnalysisNotRunOutput(opts: {
  title: string;
  normCitation: string;
  status: 'not_run' | 'error';
  reason?: string;
  factIds: string[];
  normIds: string[];
  clockIds?: string[];
  extraEvidence?: Record<string, unknown>;
}): VerifierCheckOutput {
  const detail =
    boundReason(opts.reason ?? '') ||
    'No allowed LLM provider was available to run semantic legal extraction for this vault.';
  return {
    passed: false,
    status: 'warn',
    severity: 'medium',
    title: opts.title,
    summary: `Semantic legal analysis did not run under ${opts.normCitation} (${detail}). Configure an allowed LLM provider (or local Ollama/LM Studio for local_only vaults) or review source documents manually.`,
    factIds: opts.factIds,
    normIds: opts.normIds,
    ...(opts.clockIds ? { clockIds: opts.clockIds } : {}),
    evidence: {
      semanticAnalysisStatus: opts.status === 'error' ? 'semantic_analysis_error' : 'semantic_analysis_not_run',
      semanticNotRunReason: detail,
      ...(opts.extraEvidence ?? {}),
    },
  };
}
