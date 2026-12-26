import { extractRedlines } from './docx/extract';
import type { DocxPackage } from './docx/package';
import { paragraphViews } from './docx/rounds';

export interface CosmeticEditCandidate {
  paragraphIndex: number | null;
  section: string;
  original: string;
  revised: string;
  reason: string;
}

export interface RestraintReport {
  path: string;
  posture: 'surgical' | 'moderate' | 'heavy' | 'clean';
  totalParagraphs: number;
  touchedParagraphs: number;
  editRatio: number;
  heavyRewrites: number;
  cosmeticCandidates: CosmeticEditCandidate[];
  commentsCount: number;
  summary: string;
}

function normalizeWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9$%]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Evaluates whether a tracked-changes `.docx` redline is surgical and commercial
 * or over-marked with heavy rewrites and formatting-only noise.
 *
 * Strictly flags ONLY punctuation/capitalization/whitespace-only edits as cosmetic —
 * never assumes single-word legal changes (`shall` -> `may`, `and` -> `or`,
 * `sixty` -> `ninety`, `Customer` -> `Supplier`) are cosmetic (H4).
 */
export function analyzeRedlineRestraint(pkg: DocxPackage, path = ''): RestraintReport {
  const views = paragraphViews(pkg);
  const extracted = extractRedlines(pkg, path);
  const totalParagraphs = Math.max(1, views.filter(v => v.original.trim() || v.revised.trim()).length);
  const touchedParagraphs = extracted.changes.length;
  const editRatio = Math.round((touchedParagraphs / totalParagraphs) * 1000) / 1000;

  let heavyRewrites = 0;
  const cosmeticCandidates: CosmeticEditCandidate[] = [];

  for (const ch of extracted.changes) {
    const orig = ch.original.trim();
    const rev = ch.revised.trim();
    const wordsOrig = normalizeWords(orig);
    const wordsRev = normalizeWords(rev);

    if (orig && rev) {
      // ONLY pure punctuation, capitalization, or whitespace changes are safely cosmetic (H4)
      if (wordsOrig.join(' ') === wordsRev.join(' ')) {
        cosmeticCandidates.push({
          paragraphIndex: ch.paragraph_index,
          section: ch.section_context,
          original: orig.slice(0, 180),
          revised: rev.slice(0, 180),
          reason: 'Punctuation, capitalization, or spacing only',
        });
        continue;
      }

      const origSet = new Set(wordsOrig);
      const revSet = new Set(wordsRev);
      let shared = 0;
      for (const w of origSet) if (revSet.has(w)) shared += 1;
      const maxLen = Math.max(origSet.size, revSet.size, 1);
      const overlap = shared / maxLen;

      if (overlap < 0.35 && Math.max(wordsOrig.length, wordsRev.length) >= 12) {
        heavyRewrites += 1;
      }
    }
  }

  let posture: RestraintReport['posture'];
  if (touchedParagraphs === 0) {
    posture = 'clean';
  } else if (editRatio > 0.35 || heavyRewrites >= 4) {
    posture = 'heavy';
  } else if (editRatio > 0.18 || heavyRewrites >= 2 || cosmeticCandidates.length >= 3) {
    posture = 'moderate';
  } else {
    posture = 'surgical';
  }

  const summary =
    touchedParagraphs === 0
      ? 'No tracked edits found in this document.'
      : `${touchedParagraphs} of ${totalParagraphs} paragraphs edited (${Math.round(editRatio * 100)}%) — ${posture} markup` +
        (heavyRewrites > 0 ? `, ${heavyRewrites} heavy rewrite${heavyRewrites === 1 ? '' : 's'}` : '') +
        (cosmeticCandidates.length > 0
          ? `, ${cosmeticCandidates.length} punctuation/casing-only edit${cosmeticCandidates.length === 1 ? '' : 's'}`
          : '') +
        '.';

  return {
    path,
    posture,
    totalParagraphs,
    touchedParagraphs,
    editRatio,
    heavyRewrites,
    cosmeticCandidates: cosmeticCandidates.slice(0, 12),
    commentsCount: extracted.comments.length,
    summary,
  };
}
