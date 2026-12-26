import { basename } from 'node:path';
import { scanDocxBrackets, scanTextBrackets } from './brackets';
import { docxToMarkdown } from './docx/markdown';
import { openDocx } from './docx/package';
import { extractDocument } from './extract';

export interface DealSetDocumentInput {
  path: string;
  bytes: Uint8Array;
}

export interface DealSetDocProfile {
  path: string;
  name: string;
  roleGuess: 'MSA' | 'SOW' | 'Order Form' | 'DPA' | 'NDA' | 'Amendment' | 'Agreement';
  entities: string[];
  governingLaws: string[];
  paymentTerms: string[];
  liabilityCaps: string[];
  confidentialityTerms: string[];
  referencedExhibits: string[];
  definedExhibits: string[];
  openBracketsCount: number;
  extractionStatus: 'ready' | 'partial' | 'unavailable';
}

export interface DealSetFinding {
  id: string;
  severity: 'conflict' | 'warning' | 'aligned';
  category:
    | 'governing_law'
    | 'payment_terms'
    | 'liability_cap'
    | 'confidentiality_term'
    | 'entity_name'
    | 'exhibit_reference'
    | 'open_brackets';
  title: string;
  detail: string;
  docs: Array<{ name: string; value: string }>;
}

export interface DealSetCrossCheckReport {
  documentCount: number;
  docs: DealSetDocProfile[];
  findings: DealSetFinding[];
  conflictCount: number;
  warningCount: number;
  alignedCount: number;
  status: 'aligned' | 'needs_review' | 'conflicts_found';
  summary: string;
}

function guessDocRole(name: string, text: string): DealSetDocProfile['roleGuess'] {
  const hay = `${name} ${text.slice(0, 600)}`.toLowerCase();
  if (/\bdpa\b|data processing (?:addendum|agreement)/i.test(hay)) return 'DPA';
  if (/\bsow\b|statement of work/i.test(hay)) return 'SOW';
  if (/order form|subscription order|quote/i.test(hay)) return 'Order Form';
  if (/\bnda\b|non-disclosure|confidentiality agreement/i.test(hay)) return 'NDA';
  if (/amendment|addendum/i.test(hay)) return 'Amendment';
  if (/\bmsa\b|master (?:services|subscription|saas) agreement/i.test(hay)) return 'MSA';
  return 'Agreement';
}

function uniqueSorted(values: Iterable<string>): string[] {
  const map = new Map<string, string>();
  for (const v of values) {
    const clean = v.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, clean);
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b));
}

function extractGoverningLaws(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /laws of (?:the )?(?:State|Commonwealth) of ([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/g,
    /governed by (?:and construed in accordance with )?(?:the )?laws of (England and Wales|Delaware|New York|California|Texas|Massachusetts|Illinois|Washington|Singapore|Ontario|Ireland|France|Germany)/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) found.push(m[1].trim());
    }
  }
  return uniqueSorted(found);
}

function extractPaymentTerms(text: string): string[] {
  const found: string[] = [];
  const netRe = /\bnet[\s-]?(\d{1,3})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = netRe.exec(text)) !== null) {
    found.push(`Net ${m[1]}`);
  }
  const withinRe = /(?:pay|payable|paid|invoiced?)\b[^.\n]{0,60}?\bwithin\s+(?:[a-z-]+\s*\()?(\d{1,3})\)?\s+(?:calendar\s+|business\s+)?days/gi;
  while ((m = withinRe.exec(text)) !== null) {
    found.push(`Net ${m[1]}`);
  }
  return uniqueSorted(found);
}

function extractLiabilityCaps(text: string): string[] {
  const found: string[] = [];
  const lines = text.split(/\n+/);
  for (const line of lines) {
    if (!/\b(liab(?:le|ility)|damages|cap|exceed(?:ing)?|aggregate)\b/i.test(line)) continue;
    if (/\b(?:no cap|uncapped|unlimited|shall not limit liability|without limit)\b/i.test(line)) {
      found.push('Uncapped / Carve-out');
    }
    const monthsRe = /\b(?:twelve|six|twenty-four|three|\d{1,2})\s*(?:\((\d{1,2})\)\s*)?months?(?:\s+of|\s+preceding)?\s+(?:the\s+)?fees/gi;
    let m: RegExpExecArray | null;
    while ((m = monthsRe.exec(line)) !== null) {
      const numMatch = m[0].match(/\d{1,2}/);
      const wordMap: Record<string, string> = { three: '3', six: '6', twelve: '12', 'twenty-four': '24' };
      const wordKey = Object.keys(wordMap).find(k => m![0].toLowerCase().startsWith(k));
      const n = numMatch?.[0] ?? (wordKey ? wordMap[wordKey] : m[0]);
      found.push(`${n} months fees`);
    }
    const multRe = /\b(\d+(?:\.\d+)?)\s*[x×]\s*(?:annual\s+)?fees/gi;
    while ((m = multRe.exec(line)) !== null) {
      found.push(`${m[1]}x fees`);
    }
    const dollarRe = /\b(?:USD|EUR|GBP|\$|€|£)\s*[\d,]+(?:\.\d+)?(?:\s*(?:million|thousand|m|k))?\b/gi;
    while ((m = dollarRe.exec(line)) !== null) {
      if (/\b(?:exceed|cap|aggregate|liability|super-?cap)\b/i.test(line)) {
        found.push(m[0].replace(/\s+/g, ' ').trim());
      }
    }
  }
  return uniqueSorted(found);
}

function extractConfidentialityTerms(text: string): string[] {
  const found: string[] = [];
  const lines = text.split(/\n+/);
  for (const line of lines) {
    if (!/\b(confidential|non-disclosure|survive|survival)\b/i.test(line)) continue;
    const yrRe = /\b(?:(one|two|three|four|five|seven|ten)\s*\((\d{1,2})\)|(\d{1,2}))\s+years?\b/gi;
    let m: RegExpExecArray | null;
    while ((m = yrRe.exec(line)) !== null) {
      const n = m[2] ?? m[3];
      if (n) found.push(`${n} years`);
    }
  }
  return uniqueSorted(found);
}

function extractEntities(text: string): string[] {
  const found: string[] = [];
  const re = /\b([A-Z][A-Za-z0-9&'.,-]*(?:\s+[A-Z][A-Za-z0-9&'.,-]*){0,4}\s+(?:Inc\.?|LLC|L\.L\.C\.?|Ltd\.?|Corp\.?|Corporation|Company|S\.A\.?|GmbH|L\.P\.?|LLP))(?=\s|[,;.)\]"']|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const clean = m[1]!.replace(/,\s*$/, '').trim();
    if (clean.length >= 4 && clean.length <= 80) found.push(clean);
  }
  return uniqueSorted(found);
}

function normalizeEntityRoot(entity: string): string {
  return entity
    .toLowerCase()
    .replace(/\b(inc\.?|llc|l\.l\.c\.?|ltd\.?|corp\.?|corporation|company|s\.a\.?|gmbh|l\.p\.?|llp)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractExhibitReferences(text: string): { referenced: string[]; defined: string[] } {
  const referenced: string[] = [];
  const defined: string[] = [];
  const lines = text.split(/\n+/);
  const labelRe = /\b((?:Exhibit|Schedule|Appendix|Attachment)\s+[A-Z0-9](?:[-.][A-Z0-9]+)?)\b/g;
  for (const line of lines) {
    const trimmed = line.trim();
    let m: RegExpExecArray | null;
    while ((m = labelRe.exec(trimmed)) !== null) {
      const label = m[1]!.replace(/\s+/g, ' ');
      referenced.push(label);
      // Treat standalone/heading lines (e.g. "EXHIBIT A — STATEMENT OF WORK" or "# Schedule 1") as defining that exhibit
      if (
        trimmed.length <= 90 &&
        new RegExp(`^(?:#+\\s*)?${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|\\s*[-:—])`, 'i').test(trimmed)
      ) {
        defined.push(label);
      }
    }
  }
  return { referenced: uniqueSorted(referenced), defined: uniqueSorted(defined) };
}

async function extractDocTextAndBrackets(input: DealSetDocumentInput): Promise<{
  text: string;
  bracketsCount: number;
  status: 'ready' | 'partial' | 'unavailable';
}> {
  const lower = input.path.toLowerCase();
  if (lower.endsWith('.docx')) {
    const pkg = openDocx(input.bytes);
    const md = docxToMarkdown(pkg, { changes: 'accept' }).markdown;
    const brackets = scanDocxBrackets(pkg, basename(input.path));
    return { text: md, bracketsCount: brackets.count, status: 'ready' };
  }
  if (lower.endsWith('.pdf')) {
    const ext = await extractDocument(input.bytes, 'pdf');
    const body = ext.body ?? '';
    const brackets = scanTextBrackets(body, basename(input.path));
    return { text: body, bracketsCount: brackets.count, status: ext.textStatus };
  }
  const body = new TextDecoder('utf-8').decode(input.bytes);
  const brackets = scanTextBrackets(body, basename(input.path));
  return { text: body, bracketsCount: brackets.count, status: 'ready' };
}

/**
 * Deterministic Multi-Document Deal Set Cross-Check (MSA + SOW + Order Form + DPA).
 * Surfaces governing law conflicts, payment term mismatches, liability cap divergences,
 * confidentiality term mismatches, inconsistent party legal names, orphaned Exhibit/Schedule
 * references, and unresolved `[brackets]` across the entire package.
 */
export async function analyzeDealSet(inputs: DealSetDocumentInput[]): Promise<DealSetCrossCheckReport> {
  if (inputs.length < 2) {
    throw new Error('Deal Set Cross-Check requires at least 2 documents in the same matter.');
  }
  if (inputs.length > 12) {
    throw new Error('Deal Set Cross-Check supports at most 12 documents at once.');
  }

  const docs: DealSetDocProfile[] = [];
  for (const input of inputs) {
    const name = basename(input.path);
    const { text, bracketsCount, status } = await extractDocTextAndBrackets(input);
    const exhibits = extractExhibitReferences(text);
    docs.push({
      path: input.path,
      name,
      roleGuess: guessDocRole(name, text),
      entities: extractEntities(text),
      governingLaws: extractGoverningLaws(text),
      paymentTerms: extractPaymentTerms(text),
      liabilityCaps: extractLiabilityCaps(text),
      confidentialityTerms: extractConfidentialityTerms(text),
      referencedExhibits: exhibits.referenced,
      definedExhibits: exhibits.defined,
      openBracketsCount: bracketsCount,
      extractionStatus: status,
    });
  }

  const findings: DealSetFinding[] = [];

  // 1. Governing law consistency
  const lawByDoc = docs.filter(d => d.governingLaws.length > 0);
  if (lawByDoc.length >= 2) {
    const distinctLaws = uniqueSorted(lawByDoc.flatMap(d => d.governingLaws));
    if (distinctLaws.length > 1) {
      findings.push({
        id: 'governing-law-conflict',
        severity: 'conflict',
        category: 'governing_law',
        title: `Governing law mismatch (${distinctLaws.join(' vs. ')})`,
        detail:
          'Documents in this deal set specify different governing law jurisdictions. Confirm whether an order-of-precedence clause intentionally overrides the master agreement or harmonize before execution.',
        docs: lawByDoc.map(d => ({ name: d.name, value: d.governingLaws.join(', ') })),
      });
    } else {
      findings.push({
        id: 'governing-law-aligned',
        severity: 'aligned',
        category: 'governing_law',
        title: `Governing law aligned (${distinctLaws[0]})`,
        detail: `All ${lawByDoc.length} documents specifying governing law agree on ${distinctLaws[0]}.`,
        docs: lawByDoc.map(d => ({ name: d.name, value: d.governingLaws.join(', ') })),
      });
    }
  }

  // 2. Payment terms consistency
  const payByDoc = docs.filter(d => d.paymentTerms.length > 0);
  if (payByDoc.length >= 2) {
    const distinctPay = uniqueSorted(payByDoc.flatMap(d => d.paymentTerms));
    if (distinctPay.length > 1) {
      findings.push({
        id: 'payment-terms-conflict',
        severity: 'conflict',
        category: 'payment_terms',
        title: `Payment terms mismatch (${distinctPay.join(' vs. ')})`,
        detail:
          'Payment windows differ across deal documents. Ensure the Order Form / SOW explicitly states whether it supersedes the MSA payment term.',
        docs: payByDoc.map(d => ({ name: d.name, value: d.paymentTerms.join(', ') })),
      });
    } else {
      findings.push({
        id: 'payment-terms-aligned',
        severity: 'aligned',
        category: 'payment_terms',
        title: `Payment terms aligned (${distinctPay[0]})`,
        detail: `All ${payByDoc.length} documents specifying payment terms agree on ${distinctPay[0]}.`,
        docs: payByDoc.map(d => ({ name: d.name, value: d.paymentTerms.join(', ') })),
      });
    }
  }

  // 3. Liability cap divergence
  const capByDoc = docs.filter(d => d.liabilityCaps.length > 0);
  if (capByDoc.length >= 2) {
    const distinctCaps = uniqueSorted(capByDoc.flatMap(d => d.liabilityCaps));
    if (distinctCaps.length > 1) {
      findings.push({
        id: 'liability-cap-divergence',
        severity: 'warning',
        category: 'liability_cap',
        title: `Liability cap terms differ across documents`,
        detail:
          'Different cap figures or carve-outs appear across the deal set. Verify whether the DPA/SOW intentionally creates a separate super-cap or should explicitly reference the MSA cap.',
        docs: capByDoc.map(d => ({ name: d.name, value: d.liabilityCaps.join(', ') })),
      });
    } else {
      findings.push({
        id: 'liability-cap-aligned',
        severity: 'aligned',
        category: 'liability_cap',
        title: `Liability cap aligned (${distinctCaps[0]})`,
        detail: `Documents specifying liability caps reference consistent terms (${distinctCaps[0]}).`,
        docs: capByDoc.map(d => ({ name: d.name, value: d.liabilityCaps.join(', ') })),
      });
    }
  }

  // 4. Confidentiality survival term consistency
  const confByDoc = docs.filter(d => d.confidentialityTerms.length > 0);
  if (confByDoc.length >= 2) {
    const distinctConf = uniqueSorted(confByDoc.flatMap(d => d.confidentialityTerms));
    if (distinctConf.length > 1) {
      findings.push({
        id: 'confidentiality-term-conflict',
        severity: 'conflict',
        category: 'confidentiality_term',
        title: `Confidentiality survival period differs (${distinctConf.join(' vs. ')})`,
        detail:
          'Confidentiality survival periods do not match across documents in the package.',
        docs: confByDoc.map(d => ({ name: d.name, value: d.confidentialityTerms.join(', ') })),
      });
    }
  }

  // 5. Party legal entity name suffix/form inconsistencies (e.g. "Acme Innovations Inc." vs "Acme Innovations LLC")
  const byRoot = new Map<string, Array<{ docName: string; entity: string }>>();
  for (const d of docs) {
    for (const ent of d.entities) {
      const root = normalizeEntityRoot(ent);
      if (root.length < 3) continue;
      const list = byRoot.get(root) ?? [];
      list.push({ docName: d.name, entity: ent });
      byRoot.set(root, list);
    }
  }
  for (const [root, occurrences] of byRoot.entries()) {
    const variants = uniqueSorted(occurrences.map(o => o.entity));
    if (variants.length > 1) {
      findings.push({
        id: `entity-mismatch-${root.replace(/\s+/g, '-')}`,
        severity: 'conflict',
        category: 'entity_name',
        title: `Inconsistent party legal name (${variants.join(' vs. ')})`,
        detail:
          'The same party appears with different legal entity names/suffixes across documents. Confirm the exact contracting legal entity before signing.',
        docs: occurrences.map(o => ({ name: o.docName, value: o.entity })),
      });
    }
  }

  // 6. Orphaned Exhibit / Schedule references across the entire deal set
  const allDefined = new Set(docs.flatMap(d => d.definedExhibits).map(e => e.toLowerCase()));
  const allDocNamesLower = docs.map(d => d.name.toLowerCase());
  const orphanRefs = new Map<string, Set<string>>();
  for (const d of docs) {
    for (const ref of d.referencedExhibits) {
      const refLower = ref.toLowerCase();
      const matchedByTitle = allDefined.has(refLower);
      const matchedByFileName = allDocNamesLower.some(n => n.includes(refLower));
      if (!matchedByTitle && !matchedByFileName) {
        const set = orphanRefs.get(ref) ?? new Set<string>();
        set.add(d.name);
        orphanRefs.set(ref, set);
      }
    }
  }
  if (orphanRefs.size > 0) {
    const labels = [...orphanRefs.keys()].sort();
    findings.push({
      id: 'orphaned-exhibits',
      severity: 'warning',
      category: 'exhibit_reference',
      title: `${labels.length} referenced Exhibit/Schedule not attached or titled in deal set`,
      detail: `Referenced but not found as a heading or separate file in this package: ${labels.join(', ')}.`,
      docs: labels.map(l => ({ name: [...orphanRefs.get(l)!].join(', '), value: l })),
    });
  }

  // 7. Unresolved [brackets] across the deal set
  const bracketDocs = docs.filter(d => d.openBracketsCount > 0);
  if (bracketDocs.length > 0) {
    const total = bracketDocs.reduce((acc, d) => acc + d.openBracketsCount, 0);
    findings.push({
      id: 'dealset-open-brackets',
      severity: 'warning',
      category: 'open_brackets',
      title: `${total} open [bracket${total === 1 ? '' : 's'}] across ${bracketDocs.length} document${bracketDocs.length === 1 ? '' : 's'}`,
      detail: 'Unresolved placeholder brackets remain in the deal set. Fill all placeholders before circulating execution copies.',
      docs: bracketDocs.map(d => ({ name: d.name, value: `${d.openBracketsCount} open` })),
    });
  }

  const conflictCount = findings.filter(f => f.severity === 'conflict').length;
  const warningCount = findings.filter(f => f.severity === 'warning').length;
  const alignedCount = findings.filter(f => f.severity === 'aligned').length;
  const status: DealSetCrossCheckReport['status'] =
    conflictCount > 0 ? 'conflicts_found' : warningCount > 0 ? 'needs_review' : 'aligned';

  const summary =
    `Cross-checked ${docs.length} documents: ` +
    `${conflictCount} conflict${conflictCount === 1 ? '' : 's'}, ` +
    `${warningCount} warning${warningCount === 1 ? '' : 's'}, ` +
    `${alignedCount} aligned check${alignedCount === 1 ? '' : 's'}.`;

  return {
    documentCount: docs.length,
    docs,
    findings,
    conflictCount,
    warningCount,
    alignedCount,
    status,
    summary,
  };
}
