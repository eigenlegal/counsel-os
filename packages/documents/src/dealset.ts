import { basename, extname } from 'node:path';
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
  displayName: string;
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
  extractionNote?: string;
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
    | 'open_brackets'
    | 'extraction';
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
  status: 'aligned' | 'needs_review' | 'conflicts_found' | 'incomplete';
  summary: string;
}

const SUPPORTED_TEXT_EXTS = new Set(['.docx', '.pdf', '.md', '.txt', '.rtf']);

const WORD_NUMS: Record<string, number> = {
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
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  'twenty-four': 24,
  thirty: 30,
  'thirty-six': 36,
  forty: 40,
  'forty-five': 45,
  sixty: 60,
  ninety: 90,
};

function parseWordOrDigit(raw: string): number | null {
  const clean = raw.toLowerCase().trim();
  const digit = clean.match(/\d+/);
  if (digit) return Number(digit[0]);
  return WORD_NUMS[clean] ?? null;
}

/** L4: Prioritize filename and document title line before body so an MSA mentioning "Statement of Work" stays MSA. */
function guessDocRole(name: string, text: string): DealSetDocProfile['roleGuess'] {
  const titleLine = text.split(/\n+/).find(l => l.trim().length > 0)?.slice(0, 140) ?? '';
  for (const hay of [name, titleLine]) {
    if (/\bdpa\b|data\s+processing\s+(?:addendum|agreement)/i.test(hay)) return 'DPA';
    if (/\bsow\b|statement\s+of\s+work/i.test(hay)) return 'SOW';
    if (/order\s+form|subscription\s+order|sales\s+order/i.test(hay)) return 'Order Form';
    if (/\bnda\b|non-disclosure|confidentiality\s+agreement/i.test(hay)) return 'NDA';
    if (/amendment|addendum/i.test(hay)) return 'Amendment';
    if (/\bmsa\b|master\s+(?:services|subscription|saas|customer)\s+agreement/i.test(hay)) return 'MSA';
  }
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

function titleCaseJurisdiction(raw: string): string {
  const lowerWords = new Set(['of', 'and', 'the']);
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) => (i > 0 && lowerWords.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

function splitSentences(text: string): string[] {
  const collapsed = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ');
  return collapsed
    .split(/(?<=[.!?;])\s+|\n{2,}/)
    .map(s => s.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** H4 + H5: Extracts governing law from governing-law clauses while ignoring incorporation recitals ("organized under the laws of Nevada"). */
function extractGoverningLaws(text: string): string[] {
  const found: string[] = [];
  for (const sent of splitSentences(text)) {
    // H5: Skip corporate formation / incorporation recitals!
    if (
      /\b(?:organized|incorporated|formed|existing|registered)\s+(?:and\s+existing\s+)?under\s+the\s+laws\s+of\b/i.test(
        sent,
      ) &&
      !/\b(?:governed\s+by|governing\s+law|construed\s+in\s+accordance)\b/i.test(sent)
    ) {
      continue;
    }
    if (!/\b(?:governed\s+by|governing\s+law|construed\s+(?:under|in\s+accordance\s+with))\b/i.test(sent)) {
      continue;
    }

    const patterns = [
      /laws\s+of\s+(?:the\s+)?(?:State|Commonwealth)\s+of\s+([A-Za-z]+(?:\s+[A-Za-z]+)?)(?=[.,;\s]|$)/gi,
      /governed\s+by\s+(?:and\s+construed\s+(?:under|in\s+accordance\s+with)\s+)?(?:the\s+)?(?:internal\s+)?laws\s+of\s+(?:the\s+)?([A-Za-z]+(?:\s+(?:and\s+)?[A-Za-z]+){0,2})(?=[.,;]|$|\s+(?:without|excluding|except))/gi,
      /governed\s+by\s+([A-Za-z]+(?:\s+[A-Za-z]+)?)\s+law\b/gi,
      /governing\s+law\s*[:\-–]\s*(?:the\s+)?(?:State\s+of\s+)?([A-Za-z]+(?:\s+(?:and\s+)?[A-Za-z]+){0,2})(?=[.,;]|$)/gi,
    ];
    for (const re of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(sent)) !== null) {
        let j = (m[1] ?? '').trim();
        j = j.replace(/^(?:the\s+)?(?:State|Commonwealth)\s+of\s+/i, '').trim();
        j = j.replace(/\s+(?:without|excluding|except|law|laws)$/i, '').trim();
        if (j && j.length >= 3 && !/^(?:applicable|internal|federal|local)$/i.test(j)) {
          found.push(titleCaseJurisdiction(j));
        }
      }
    }
  }
  return uniqueSorted(found);
}

/** H4 + H5: Extracts invoice payment terms (digits & number words) while ignoring refund/return/notice windows. */
function extractPaymentTerms(text: string): string[] {
  const found: string[] = [];
  for (const sent of splitSentences(text)) {
    // H5: Ignore refund / return / cure / notice periods that are NOT invoice payment windows
    if (/\b(?:refund|reimburse|return|cure|terminate|breach\s+notice)\b/i.test(sent) && !/\b(?:invoic|fee|payment\s+terms?)\b/i.test(sent)) {
      continue;
    }
    const netRe = /\bnet[\s-]?(\d{1,3})\b/gi;
    let m: RegExpExecArray | null;
    while ((m = netRe.exec(sent)) !== null) {
      found.push(`Net ${m[1]}`);
    }
    if (/\b(?:invoic|fees?|payment|pay|payable|due)\b/i.test(sent)) {
      const dueRe =
        /\b(?:within|due(?:\s+within)?|payable(?:\s+within)?)\s+(?:(one|two|three|five|ten|fifteen|twenty|thirty|forty-five|sixty|ninety)\s*(?:\((\d{1,3})\))?|(\d{1,3}))\s+(?:calendar\s+|business\s+)?days(?:\s+(?:of|from|after)\s+(?:receipt\s+of\s+)?(?:an?\s+)?(?:undisputed\s+)?(?:invoice|billing|date))?/gi;
      while ((m = dueRe.exec(sent)) !== null) {
        const n = parseWordOrDigit(m[2] ?? m[3] ?? m[1] ?? '');
        if (n !== null && n > 0 && n <= 180) {
          found.push(`Net ${n}`);
        }
      }
    }
  }
  return uniqueSorted(found);
}

/** H4: Extracts liability caps including `$1,000,000` (no broken `\b` before `$`), "fees paid in the 12 months preceding", "2x fees", and uncapped carve-outs. */
function extractLiabilityCaps(text: string): string[] {
  const found: string[] = [];
  for (const sent of splitSentences(text)) {
    if (!/\b(?:liab(?:le|ility)|damages|cap|exceed(?:ing)?|aggregate)\b/i.test(sent)) continue;
    if (
      /\b(?:no\s+cap|uncapped|unlimited|shall\s+not\s+limit\s+liability|without\s+limit)\b/i.test(sent) &&
      !/\b(?:neither\s+party\s+shall\s+have\s+unlimited|shall\s+not\s+be\s+(?:uncapped|unlimited))\b/i.test(sent)
    ) {
      found.push('Uncapped / Carve-out');
    }
    // Both "12 months of fees" AND "fees paid in the twelve (12) months preceding"
    const monthsFeesRe =
      /\b(?:(three|six|twelve|twenty-four)\s*(?:\((\d{1,2})\))?|(\d{1,2}))\s+months?(?:\s+(?:of|preceding|prior\s+to))?(?:\s+the)?\s+(?:fees|preceding|amounts?\s+paid)/gi;
    let m: RegExpExecArray | null;
    while ((m = monthsFeesRe.exec(sent)) !== null) {
      const n = parseWordOrDigit(m[2] ?? m[3] ?? m[1] ?? '');
      if (n !== null && /\b(?:fees?|amounts?\s+paid|paid\s+or\s+payable)\b/i.test(sent)) {
        found.push(`${n} months fees`);
      }
    }
    const multRe = /\b(\d+(?:\.\d+)?)\s*[x×]\s*(?:annual\s+)?(?:the\s+)?fees/gi;
    while ((m = multRe.exec(sent)) !== null) {
      found.push(`${m[1]}x fees`);
    }
    // H4: Match currency amounts properly without `\b` before non-word currency symbols `$`, `€`, `£`!
    const currencyRe =
      /(?:^|[\s(])((?:USD|EUR|GBP)\s*[\d,]+(?:\.\d+)?(?:\s*(?:million|thousand|m|k))?|(?:[$€£])\s*[\d,]+(?:\.\d+)?(?:\s*(?:million|thousand|m|k))?)(?=[.,;)\s]|$)/gi;
    while ((m = currencyRe.exec(sent)) !== null) {
      if (/\b(?:exceed|cap|aggregate|liability|super-?cap|damages)\b/i.test(sent)) {
        found.push(m[1]!.replace(/\s+/g, ' ').trim());
      }
    }
  }
  return uniqueSorted(found);
}

/** H4: Extracts confidentiality survival in years (including word numbers like "five years", months like "36 months" -> "3 years", and perpetuity). */
function extractConfidentialityTerms(text: string): string[] {
  const found: string[] = [];
  for (const sent of splitSentences(text)) {
    if (!/\b(?:confidential|non-disclosure|surviv(?:e|es|al|ing))\b/i.test(sent)) continue;
    if (/\b(?:in\s+perpetuity|perpetually|perpetual)\b/i.test(sent)) {
      found.push('Perpetual');
    }
    const yrRe =
      /\b(?:(one|two|three|four|five|six|seven|ten)\s*(?:\((\d{1,2})\))?|(\d{1,2}))\s+years?\b/gi;
    let m: RegExpExecArray | null;
    while ((m = yrRe.exec(sent)) !== null) {
      const n = parseWordOrDigit(m[2] ?? m[3] ?? m[1] ?? '');
      if (n !== null) found.push(`${n} years`);
    }
    const moRe = /\b(?:(twelve|twenty-four|thirty-six|sixty)\s*(?:\((\d{1,2})\))?|(\d{1,2}))\s+months?\b/gi;
    while ((m = moRe.exec(sent)) !== null) {
      const n = parseWordOrDigit(m[2] ?? m[3] ?? m[1] ?? '');
      if (n !== null && n >= 12) {
        found.push(n % 12 === 0 ? `${n / 12} years` : `${n} months`);
      }
    }
  }
  return uniqueSorted(found);
}

const LEADING_ENTITY_STOPWORDS = new Set([
  'between',
  'by',
  'and',
  'with',
  'for',
  'of',
  'the',
  'this',
  'that',
  'whereas',
  'customer',
  'supplier',
  'vendor',
  'provider',
  'client',
  'contractor',
  'licensor',
  'licensee',
  'buyer',
  'seller',
  'agreement',
  'master',
  'services',
  'statement',
  'work',
  'order',
  'form',
  'addendum',
  'nda',
  'msa',
  'sow',
  'dpa',
]);

const GENERIC_ENTITY_ROOTS = new Set(['', 'the', 'a', 'an', 'this', 'each', 'either', 'any', 'other', 'party', 'parent', 'subsidiary', 'affiliate']);

function canonicalSuffix(raw: string): string {
  const s = raw.replace(/\./g, '').toLowerCase();
  if (s === 'inc') return 'Inc.';
  if (s === 'llc') return 'LLC';
  if (s === 'ltd') return 'Ltd.';
  if (s === 'corp' || s === 'corporation') return 'Corp.';
  if (s === 'sa') return 'S.A.';
  if (s === 'gmbh') return 'GmbH';
  if (s === 'lp') return 'L.P.';
  if (s === 'llp') return 'LLP';
  return raw;
}

/** H4 + H5: Case-insensitive entity extraction stripping leading noise words, normalizing suffix punctuation, and ignoring generic/affiliate references. */
function extractEntities(text: string): string[] {
  const found: string[] = [];
  const collapsed = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ');
  const re =
    /\b([A-Za-z][A-Za-z0-9&'.-]*(?:[,\s]+[A-Za-z][A-Za-z0-9&'.-]*){0,5})[,\s]+(Inc\.?|LLC|L\.L\.C\.?|Ltd\.?|Corp\.?|Corporation|S\.A\.?|GmbH|L\.P\.?|LLP)(?=\s|[,;.)\]"']|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(collapsed)) !== null) {
    // H5: Skip affiliate mentions like "its affiliate Acme LLC"
    const beforeCtx = collapsed.slice(Math.max(0, m.index - 28), m.index).toLowerCase();
    if (/\b(?:affiliate|subsidiary|parent|successor|assign)s?\s*$/i.test(beforeCtx)) {
      continue;
    }

    const rawName = (m[1] ?? '').replace(/,\s*$/, '').trim();
    const rawSuffix = m[2]!;
    // Strip leading boilerplate/preposition words ("Between Acme Inc." -> "Acme Inc.")
    const words = rawName.split(/\s+/).filter(Boolean);
    while (words.length > 0 && LEADING_ENTITY_STOPWORDS.has(words[0]!.replace(/[^a-z]/gi, '').toLowerCase())) {
      words.shift();
    }
    // Require capitalized entity words (avoid grabbing lowercase prose phrases ending in "Corporation")
    const entityWords: string[] = [];
    let firstEntityWordIdx = words.length;
    for (let i = words.length - 1; i >= 0; i--) {
      const w = words[i]!;
      const cleanW = w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.&'-]+$/g, '');
      if (!cleanW) break;
      if (/^[A-Z0-9]/.test(cleanW) || cleanW === '&' || cleanW.toLowerCase() === 'of') {
        entityWords.unshift(cleanW);
        firstEntityWordIdx = i;
      } else {
        break;
      }
    }
    // H5: Skip affiliate mentions like "its affiliate Acme Cloud Services LLC" (inspect words immediately preceding the entity!)
    const immediatePrefix = `${beforeCtx} ${words.slice(0, firstEntityWordIdx).join(' ')}`.trim().toLowerCase();
    if (/\b(?:affiliate|subsidiary|parent|successor|assign)s?\s*$/i.test(immediatePrefix)) {
      continue;
    }
    while (entityWords.length > 0 && LEADING_ENTITY_STOPWORDS.has(entityWords[0]!.toLowerCase())) {
      entityWords.shift();
    }
    const baseName = entityWords.join(' ').replace(/,\s*$/, '').trim();
    const root = baseName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (root.length < 3 || GENERIC_ENTITY_ROOTS.has(root)) continue;

    // Normalize casing (ALL-CAPS -> Title Case) and punctuation (`, Inc.` vs `Inc.`) so punctuation-only diffs don't trigger false conflicts (H5)!
    const normalizedBase =
      baseName === baseName.toUpperCase() ? titleCaseJurisdiction(baseName) : baseName;
    const canonical = `${normalizedBase} ${canonicalSuffix(rawSuffix)}`;
    if (canonical.length <= 80) found.push(canonical);
  }
  return uniqueSorted(found);
}

function normalizeEntityRoot(entity: string): string {
  return entity
    .toLowerCase()
    .replace(/\b(?:inc\.?|llc|l\.l\.c\.?|ltd\.?|corp\.?|corporation|s\.a\.?|gmbh|l\.p\.?|llp)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** M7: Case-insensitive multi-char Exhibit/Schedule extraction that does not confuse prose incorporation sentences with headings. */
function extractExhibitReferences(text: string): { referenced: string[]; defined: string[] } {
  const referenced: string[] = [];
  const defined: string[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const labelRe = /\b((?:Exhibit|Schedule|Appendix|Attachment)\s+(?:[A-Z]{1,3}|\d{1,3})(?:[-.][A-Z0-9]{1,3})?)\b/gi;
  const PROSE_VERB_RE = /\b(?:is|are|was|were|shall|will|may|incorporated|attached|set\s+forth|referenced|described)\b/i;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let m: RegExpExecArray | null;
    while ((m = labelRe.exec(trimmed)) !== null) {
      const parts = m[1]!.trim().split(/\s+/);
      const kind = parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1).toLowerCase();
      const code = parts.slice(1).join(' ').toUpperCase();
      const label = `${kind} ${code}`;
      referenced.push(label);

      // M7: Treat as defining heading ONLY if line starts with the label, is concise, and is NOT a prose sentence ("Exhibit A is incorporated by reference.")
      const startsWithLabel = new RegExp(
        `^(?:#+\\s*)?${parts[0]!}\\s+${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*$|\\s*[-:—–]|\\s+[A-Z])`,
        'i',
      ).test(trimmed);
      if (startsWithLabel && trimmed.length <= 80 && !trimmed.endsWith('.') && !PROSE_VERB_RE.test(trimmed)) {
        defined.push(label);
      }
    }
  }
  return { referenced: uniqueSorted(referenced), defined: uniqueSorted(defined) };
}

function fileNameMatchesExhibit(fileName: string, exhibitLabel: string): boolean {
  const stem = fileName.replace(/\.[^.]+$/, '');
  const tokens = exhibitLabel.toLowerCase().split(/\s+/);
  const pattern = tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_-]+');
  return new RegExp(`(?:^|[\\s_\\-(])${pattern}(?=$|[\\s_\\-).])`, 'i').test(stem);
}

async function extractDocTextAndBrackets(input: DealSetDocumentInput): Promise<{
  text: string;
  bracketsCount: number;
  status: 'ready' | 'partial' | 'unavailable';
  note?: string;
}> {
  const ext = extname(input.path).toLowerCase();
  const name = basename(input.path);
  if (!SUPPORTED_TEXT_EXTS.has(ext)) {
    return {
      text: '',
      bracketsCount: 0,
      status: 'unavailable',
      note: `Unsupported file format (${ext || 'unknown'}). Convert to .docx, .pdf, or .md to cross-check.`,
    };
  }
  try {
    if (ext === '.docx') {
      const pkg = openDocx(input.bytes);
      const md = docxToMarkdown(pkg, { changes: 'accept' }).markdown;
      const brackets = scanDocxBrackets(pkg, name);
      if (md.replace(/\s+/g, '').length < 20) {
        return { text: md, bracketsCount: brackets.count, status: 'unavailable', note: 'Document appears empty.' };
      }
      return { text: md, bracketsCount: brackets.count, status: 'ready' };
    }
    if (ext === '.pdf') {
      const res = await extractDocument(input.bytes, 'pdf');
      const body = res.body ?? '';
      const brackets = scanTextBrackets(body, name);
      if (res.textStatus !== 'ready' || body.replace(/\s+/g, '').length < 20) {
        const specificPartialNote = res.extraction.notes.slice(1).join(' ').trim();
        return {
          text: body,
          bracketsCount: brackets.count,
          status: res.textStatus === 'partial' ? 'partial' : 'unavailable',
          note:
            res.textStatus === 'partial'
              ? specificPartialNote ||
                'PDF text was only partially extracted (some pages, form fields, signatures, or annotations may not be included).'
              : 'PDF contains no extractable text (blank or scanned image PDF).',
        };
      }
      return { text: body, bracketsCount: brackets.count, status: 'ready' };
    }
    const body = new TextDecoder('utf-8').decode(input.bytes);
    const brackets = scanTextBrackets(body, name);
    if (body.replace(/\s+/g, '').length < 20) {
      return { text: body, bracketsCount: brackets.count, status: 'unavailable', note: 'File appears empty.' };
    }
    return { text: body, bracketsCount: brackets.count, status: 'ready' };
  } catch (err) {
    return {
      text: '',
      bracketsCount: 0,
      status: 'unavailable',
      note: err instanceof Error ? err.message : 'Could not extract document text.',
    };
  }
}

/**
 * Deterministic Multi-Document Deal Set Cross-Check (MSA + SOW + Order Form + DPA).
 * Surfaces governing law conflicts, payment term mismatches, liability cap divergences,
 * confidentiality term mismatches, inconsistent party legal names, orphaned Exhibit/Schedule
 * references, open `[brackets]`, and unreadable/incomplete documents (H3, H4, H5, M7).
 */
export async function analyzeDealSet(inputs: DealSetDocumentInput[]): Promise<DealSetCrossCheckReport> {
  if (inputs.length < 2) {
    throw new Error('Deal Set Cross-Check requires at least 2 documents in the same matter.');
  }
  if (inputs.length > 12) {
    throw new Error('Deal Set Cross-Check supports at most 12 documents at once.');
  }

  // L4: Disambiguate duplicate basenames with relative paths
  const nameCounts = new Map<string, number>();
  for (const inp of inputs) {
    const n = basename(inp.path).toLowerCase();
    nameCounts.set(n, (nameCounts.get(n) ?? 0) + 1);
  }

  const docs: DealSetDocProfile[] = [];
  for (const input of inputs) {
    const name = basename(input.path);
    const displayName = (nameCounts.get(name.toLowerCase()) ?? 0) > 1 ? input.path : name;
    const { text, bracketsCount, status, note } = await extractDocTextAndBrackets(input);
    const exhibits = status === 'unavailable' ? { referenced: [], defined: [] } : extractExhibitReferences(text);
    docs.push({
      path: input.path,
      name,
      displayName,
      roleGuess: status === 'unavailable' ? 'Agreement' : guessDocRole(name, text),
      entities: status === 'unavailable' ? [] : extractEntities(text),
      governingLaws: status === 'unavailable' ? [] : extractGoverningLaws(text),
      paymentTerms: status === 'unavailable' ? [] : extractPaymentTerms(text),
      liabilityCaps: status === 'unavailable' ? [] : extractLiabilityCaps(text),
      confidentialityTerms: status === 'unavailable' ? [] : extractConfidentialityTerms(text),
      referencedExhibits: exhibits.referenced,
      definedExhibits: exhibits.defined,
      openBracketsCount: bracketsCount,
      extractionStatus: status,
      ...(note ? { extractionNote: note } : {}),
    });
  }

  const findings: DealSetFinding[] = [];

  // H3: Surface unreadable or partially readable documents explicitly
  const unreadableDocs = docs.filter(d => d.extractionStatus !== 'ready');
  if (unreadableDocs.length > 0) {
    findings.push({
      id: 'unreadable-documents',
      severity: 'warning',
      category: 'extraction',
      title: `${unreadableDocs.length} document${unreadableDocs.length === 1 ? '' : 's'} could not be fully read`,
      detail: 'Cross-check coverage is incomplete because one or more files are empty, scanned images, or unsupported formats.',
      docs: unreadableDocs.map(d => ({ name: d.displayName, value: d.extractionNote ?? d.extractionStatus })),
    });
  }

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
        docs: lawByDoc.map(d => ({ name: d.displayName, value: d.governingLaws.join(', ') })),
      });
    } else {
      findings.push({
        id: 'governing-law-aligned',
        severity: 'aligned',
        category: 'governing_law',
        title: `Governing law aligned (${distinctLaws[0]})`,
        detail: `All ${lawByDoc.length} documents specifying governing law agree on ${distinctLaws[0]}.`,
        docs: lawByDoc.map(d => ({ name: d.displayName, value: d.governingLaws.join(', ') })),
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
        docs: payByDoc.map(d => ({ name: d.displayName, value: d.paymentTerms.join(', ') })),
      });
    } else {
      findings.push({
        id: 'payment-terms-aligned',
        severity: 'aligned',
        category: 'payment_terms',
        title: `Payment terms aligned (${distinctPay[0]})`,
        detail: `All ${payByDoc.length} documents specifying payment terms agree on ${distinctPay[0]}.`,
        docs: payByDoc.map(d => ({ name: d.displayName, value: d.paymentTerms.join(', ') })),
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
        docs: capByDoc.map(d => ({ name: d.displayName, value: d.liabilityCaps.join(', ') })),
      });
    } else {
      findings.push({
        id: 'liability-cap-aligned',
        severity: 'aligned',
        category: 'liability_cap',
        title: `Liability cap aligned (${distinctCaps[0]})`,
        detail: `Documents specifying liability caps reference consistent terms (${distinctCaps[0]}).`,
        docs: capByDoc.map(d => ({ name: d.displayName, value: d.liabilityCaps.join(', ') })),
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
        detail: 'Confidentiality survival periods do not match across documents in the package.',
        docs: confByDoc.map(d => ({ name: d.displayName, value: d.confidentialityTerms.join(', ') })),
      });
    } else {
      findings.push({
        id: 'confidentiality-term-aligned',
        severity: 'aligned',
        category: 'confidentiality_term',
        title: `Confidentiality survival aligned (${distinctConf[0]})`,
        detail: `Documents specifying confidentiality survival agree on ${distinctConf[0]}.`,
        docs: confByDoc.map(d => ({ name: d.displayName, value: d.confidentialityTerms.join(', ') })),
      });
    }
  }

  // 5. Party legal entity name inconsistencies (normalized suffixes/punctuation)
  const byRoot = new Map<string, Array<{ docName: string; entity: string }>>();
  for (const d of docs) {
    for (const ent of d.entities) {
      const root = normalizeEntityRoot(ent);
      if (root.length < 3 || GENERIC_ENTITY_ROOTS.has(root)) continue;
      const list = byRoot.get(root) ?? [];
      list.push({ docName: d.displayName, entity: ent });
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
          'The same party appears with different legal entity types across documents. Confirm the exact contracting legal entity before signing.',
        docs: occurrences.map(o => ({ name: o.docName, value: o.entity })),
      });
    }
  }

  // 6. Orphaned Exhibit / Schedule references across the entire deal set (M7)
  const allDefined = new Set(docs.flatMap(d => d.definedExhibits).map(e => e.toLowerCase()));
  const orphanRefs = new Map<string, Set<string>>();
  for (const d of docs) {
    for (const ref of d.referencedExhibits) {
      const matchedByTitle = allDefined.has(ref.toLowerCase());
      const matchedByFileName = docs.some(other => fileNameMatchesExhibit(other.name, ref));
      if (!matchedByTitle && !matchedByFileName) {
        const set = orphanRefs.get(ref) ?? new Set<string>();
        set.add(d.displayName);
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
      docs: bracketDocs.map(d => ({ name: d.displayName, value: `${d.openBracketsCount} open` })),
    });
  }

  const conflictCount = findings.filter(f => f.severity === 'conflict').length;
  const warningCount = findings.filter(f => f.severity === 'warning').length;
  const alignedCount = findings.filter(f => f.severity === 'aligned').length;

  // H3: NEVER report `aligned` when documents were unreadable OR when zero comparable terms were found!
  let status: DealSetCrossCheckReport['status'];
  if (conflictCount > 0) {
    status = 'conflicts_found';
  } else if (unreadableDocs.length > 0 || (warningCount === 0 && alignedCount === 0)) {
    status = 'incomplete';
    if (unreadableDocs.length === 0 && alignedCount === 0) {
      findings.push({
        id: 'no-comparable-terms',
        severity: 'warning',
        category: 'extraction',
        title: 'No comparable cross-document terms detected',
        detail:
          'None of the checked terms (governing law, payment terms, liability cap, confidentiality survival) appeared in two or more documents. Review manually.',
        docs: docs.map(d => ({ name: d.displayName, value: d.roleGuess })),
      });
    }
  } else if (warningCount > 0) {
    status = 'needs_review';
  } else {
    status = 'aligned';
  }

  const summary =
    status === 'incomplete'
      ? `Incomplete cross-check across ${docs.length} documents (${unreadableDocs.length} unreadable; ${alignedCount} comparable checks aligned).`
      : `Cross-checked ${docs.length} documents: ` +
        `${conflictCount} conflict${conflictCount === 1 ? '' : 's'}, ` +
        `${warningCount} warning${warningCount === 1 ? '' : 's'}, ` +
        `${alignedCount} aligned check${alignedCount === 1 ? '' : 's'}.`;

  return {
    documentCount: docs.length,
    docs,
    findings,
    conflictCount,
    warningCount: findings.filter(f => f.severity === 'warning').length,
    alignedCount,
    status,
    summary,
  };
}
