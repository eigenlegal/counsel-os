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

function hasSubstantiveNumberOrTermChange(a: string, b: string): boolean {
  const numsA = (a.match(/\$?\d[\d,.]*%?/g) ?? []).join('|');
  const numsB = (b.match(/\$?\d[\d,.]*%?/g) ?? []).join('|');
  if (numsA !== numsB) return true;
  const negA = (a.match(/\b(not|no|never|without|except|solely|only|unlimited|uncapped|mutual|reasonable)\b/gi) ?? [])
    .map(x => x.toLowerCase())
    .sort()
    .join('|');
  const negB = (b.match(/\b(not|no|never|without|except|solely|only|unlimited|uncapped|mutual|reasonable)\b/gi) ?? [])
    .map(x => x.toLowerCase())
    .sort()
    .join('|');
  return negA !== negB;
}

/**
 * Evaluates whether a tracked-changes `.docx` redline is surgical and commercial
 * or over-marked with heavy rewrites and cosmetic tweaks.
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
      // Pure punctuation / capitalization / spacing tweak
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

      // Compute word overlap to detect heavy paragraph rewrites vs tiny stylistic tweaks
      const origSet = new Set(wordsOrig);
      const revSet = new Set(wordsRev);
      let shared = 0;
      for (const w of origSet) if (revSet.has(w)) shared += 1;
      const maxLen = Math.max(origSet.size, revSet.size, 1);
      const overlap = shared / maxLen;

      if (overlap < 0.35 && Math.max(wordsOrig.length, wordsRev.length) >= 12) {
        heavyRewrites += 1;
      } else if (
        Math.abs(wordsOrig.length - wordsRev.length) <= 2 &&
        overlap >= 0.85 &&
        !hasSubstantiveNumberOrTermChange(orig, rev)
      ) {
        cosmeticCandidates.push({
          paragraphIndex: ch.paragraph_index,
          section: ch.section_context,
          original: orig.slice(0, 180),
          revised: rev.slice(0, 180),
          reason: 'Minor wording tweak with no change to numbers, negations, or scope',
        });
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
          ? `, ${cosmeticCandidates.length} potentially cosmetic edit${cosmeticCandidates.length === 1 ? '' : 's'}`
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
