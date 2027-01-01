export interface InvisibleCharSanitization {
  cleanText: string;
  removedCount: number;
  /** Count of suspicious invisible characters that require an L2 issue (bidi overrides/isolates, Unicode Tags, and zero-width/BOM chars inside a word). */
  suspiciousCount: number;
  inWordZeroWidthCount: number;
  bidiOrTagCount: number;
  softHyphenCount: number;
}

const UNICODE_WORD_CP_RE = /[\p{L}\p{N}]/u;

function isWordCodePoint(cp: number): boolean {
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
    return true;
  }
  if (cp < 0x80) return false;
  return UNICODE_WORD_CP_RE.test(String.fromCodePoint(cp));
}

function classifyInvisibleAt(s: string, idx: number): { kind: 'none' | 'zw' | 'shy' | 'bidi_tag'; step: number } {
  const ch = s.charCodeAt(idx);
  if (ch === 0x00ad) return { kind: 'shy', step: 1 };
  if ((ch >= 0x200b && ch <= 0x200d) || ch === 0x2060 || ch === 0xfeff) {
    return { kind: 'zw', step: 1 };
  }
  if ((ch >= 0x202a && ch <= 0x202e) || (ch >= 0x2066 && ch <= 0x2069)) {
    return { kind: 'bidi_tag', step: 1 };
  }
  if (ch === 0xdb40 && idx + 1 < s.length) {
    const lo = s.charCodeAt(idx + 1);
    if (lo >= 0xdc00 && lo <= 0xdc7f) return { kind: 'bidi_tag', step: 2 };
  }
  return { kind: 'none', step: 0 };
}

/**
 * Strictly O(N) linear-time invisible character normalizer applied to verification text of EVERY format
 * (`.md`, `.txt`, `.docx`, `.pdf`, `.json`, `.yaml`, `.yml`, `.csv`):
 * - Always strips `U+00AD` (soft hyphen), `U+200B..U+200D` (ZWSP/ZWNJ/ZWJ), `U+2060` (word joiner),
 *   `U+FEFF` (BOM/ZWNBSP), bidi override/isolate controls (`U+202A..U+202E`, `U+2066..U+2069`),
 *   and Unicode Tag characters (`U+E0000..U+E007F`).
 * - Counts suspicious invisible characters (`suspiciousCount`) for L2 issue reporting ONLY for
 *   bidi/tag characters (anywhere) and zero-width/BOM characters embedded inside a word (between
 *   two Unicode letters/digits), so leading UTF-8 BOMs and normal soft hyphens do not false-positive.
 */
export function stripInvisibleFormatCharsForVerification(raw: string): InvisibleCharSanitization {
  const len = raw.length;
  let removedCount = 0;
  let inWordZeroWidthCount = 0;
  let bidiOrTagCount = 0;
  let softHyphenCount = 0;
  let out: string[] | null = null;
  let segStart = 0;
  let lastVisibleCp = -1;

  let i = 0;
  while (i < len) {
    const first = classifyInvisibleAt(raw, i);
    if (first.kind === 'none') {
      const cp = raw.codePointAt(i)!;
      lastVisibleCp = cp;
      i += cp > 0xffff ? 2 : 1;
      continue;
    }

    if (!out) out = [];
    if (i > segStart) out.push(raw.slice(segStart, i));

    let j = i;
    let runZw = 0;
    let runShy = 0;
    let runBidiTag = 0;
    while (j < len) {
      const cls = classifyInvisibleAt(raw, j);
      if (cls.kind === 'none') break;
      if (cls.kind === 'zw') runZw += 1;
      else if (cls.kind === 'shy') runShy += 1;
      else runBidiTag += 1;
      j += cls.step;
    }

    const nextVisibleCp = j < len ? raw.codePointAt(j)! : -1;
    const insideWord =
      lastVisibleCp !== -1 &&
      nextVisibleCp !== -1 &&
      isWordCodePoint(lastVisibleCp) &&
      isWordCodePoint(nextVisibleCp);

    removedCount += runZw + runShy + runBidiTag;
    softHyphenCount += runShy;
    bidiOrTagCount += runBidiTag;
    if (insideWord) inWordZeroWidthCount += runZw;

    i = j;
    segStart = j;
  }

  if (!out) {
    return {
      cleanText: raw,
      removedCount: 0,
      suspiciousCount: 0,
      inWordZeroWidthCount: 0,
      bidiOrTagCount: 0,
      softHyphenCount: 0,
    };
  }
  if (segStart < len) out.push(raw.slice(segStart));
  return {
    cleanText: out.join(''),
    removedCount,
    suspiciousCount: bidiOrTagCount + inWordZeroWidthCount,
    inWordZeroWidthCount,
    bidiOrTagCount,
    softHyphenCount,
  };
}
