import { basename } from 'node:path';
import { CITATION_CONTEXT_CHARS } from '@counsel-os/contracts/process-coverage';
import type { Fact } from '@counsel-os/kernel';
import type { ProofGapCitation } from './proof-gap-matrix';
import {
  findBoundedOccurrences,
  verifyCitationGrounding,
  type SemanticCitation,
  type SemanticDocumentInput,
} from './semantic-extractor';

const MAX_CITATIONS_PER_FINDING = 40;

function isCitation(value: object): value is SemanticCitation {
  const v = value as Partial<SemanticCitation>;
  return typeof v.factId === 'string' && typeof v.sourceUri === 'string' && typeof v.quote === 'string';
}

/** Collects each citation in `value`, with the path of the claim that it supports. */
function walkCitations(
  value: unknown,
  path: readonly string[],
  out: Array<{ claim: string; citation: SemanticCitation }>,
): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkCitations(item, path, out);
    return;
  }
  if (isCitation(value)) {
    const claim = path.filter(p => p !== 'citation' && p !== 'citations').join('.');
    out.push({ claim, citation: value });
    return;
  }
  for (const [key, child] of Object.entries(value)) walkCitations(child, [...path, key], out);
}

/** Finds `quote` in `content`. White space can differ, because the grounding check permits it. */
function locateQuote(content: string, quote: string): { start: number; end: number } | null {
  const exact = findBoundedOccurrences(content, quote)[0];
  if (exact !== undefined) return { start: exact, end: exact + quote.length };
  const pattern = quote
    .split(/\s+/)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  const match = new RegExp(pattern).exec(content);
  return match ? { start: match.index, end: match.index + match[0].length } : null;
}

/**
 * Collects the verbatim quotes in a verifier's semantic data and verifies each one again against the
 * stored Facts. A quote that is not in its source never reaches a finding: it is only counted.
 */
export function collectFindingCitations(
  evidence: unknown,
  factsById: ReadonlyMap<string, Fact>,
): { citations: ProofGapCitation[]; rejected: number } {
  const found: Array<{ claim: string; citation: SemanticCitation }> = [];
  walkCitations(evidence, [], found);
  if (found.length === 0) return { citations: [], rejected: 0 };

  const documents: SemanticDocumentInput[] = [...factsById.values()]
    .filter(f => !f.id.startsWith('fact:semantic:'))
    .map(f => ({
      factId: f.id,
      sourceUri: f.sourceRef.uri,
      label: f.sourceRef.label ?? basename(f.sourceRef.uri),
      content: f.content,
    }));

  const citations: ProofGapCitation[] = [];
  const seen = new Set<string>();
  let rejected = 0;
  for (const { claim, citation } of found) {
    const check = verifyCitationGrounding(citation, documents);
    const source = check.grounded && check.matchedFactId ? factsById.get(check.matchedFactId) : undefined;
    const at = source && locateQuote(source.content, citation.quote.trim());
    if (!source || !at) {
      rejected += 1;
      continue;
    }
    const key = `${source.id}:${at.start}:${at.end}`;
    if (seen.has(key) || citations.length >= MAX_CITATIONS_PER_FINDING) continue;
    seen.add(key);
    citations.push({
      factId: source.id,
      sourceUri: source.sourceRef.uri,
      label: basename(source.sourceRef.uri) || source.id,
      quote: source.content.slice(at.start, at.end),
      before: source.content.slice(Math.max(0, at.start - CITATION_CONTEXT_CHARS), at.start),
      after: source.content.slice(at.end, at.end + CITATION_CONTEXT_CHARS),
      ...(citation.location ? { location: citation.location } : {}),
      ...(claim ? { claim } : {}),
    });
  }
  return { citations, rejected };
}
