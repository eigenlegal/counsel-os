import { basename, extname } from 'node:path';
import { docxToMarkdown, extractDocument, openDocx, scanDocxBrackets, scanTextBrackets } from '@counsel-os/documents';

export type IntakeSeverity = 'GREEN' | 'YELLOW' | 'RED' | 'UNABLE_TO_ASSESS';

export interface IntakeGuardrailHit {
  id: string;
  severity: 'YELLOW' | 'RED';
  rule: string;
  plainEnglishExplanation: string;
  recommendedAction: string;
  evidence?: string;
}

export interface ClientIntakeReport {
  documentPath: string;
  documentName: string;
  agreementType: string;
  verdict: IntakeSeverity;
  disposition:
    | 'No Listed Triggers Found'
    | 'Counsel Review Recommended'
    | 'Escalate to Legal Counsel'
    | 'Unable to Assess — Manual Review Required';
  selfServiceAllowed: boolean;
  checksEvaluated: number;
  redTriggers: IntakeGuardrailHit[];
  yellowTriggers: IntakeGuardrailHit[];
  openBracketsCount: number;
  practiceRulesApplied: boolean;
  practiceRulesCount: number;
  unparsedPracticeRules: string[];
  assessmentLimitations: string[];
  stakeholderHandoff: string;
}

const SUPPORTED_INTAKE_EXTS = new Set(['.docx', '.pdf', '.md', '.txt', '.rtf']);

const CONTRACT_SIGNAL_RE =
  /\b(?:agreement|contract|party|parties|confidential|liability|indemnif|governing\s+law|obligations?|shall|warrant(?:y|ies)|fees|payment|termination|license|services|nda|msa|sow|dpa|section\s+\d)\b/i;

function guessAgreementType(name: string, text: string): string {
  const hay = `${name} ${text.slice(0, 300)}`.toLowerCase();
  if (/\bnda\b|non-disclosure|confidentiality\s+agreement/i.test(hay)) return 'NDA';
  if (/\bdpa\b|data\s+processing/i.test(hay)) return 'DPA';
  if (/\bsow\b|statement\s+of\s+work/i.test(hay)) return 'SOW';
  if (/order\s+form|subscription\s+order/i.test(hay)) return 'Order Form';
  if (/\bmsa\b|master\s+(?:services|subscription|saas)/i.test(hay)) return 'MSA';
  return 'Commercial Agreement';
}

/** C2: Normalizes wrapped PDF line breaks into sentences while preserving clean punctuation boundaries. */
function splitNormalizedSentences(text: string): string[] {
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/-\n([a-z])/g, '$1')
    .replace(/[ \t]+/g, ' ');
  return cleaned
    .split(/(?<=[.!?;])\s+|\n{2,}/)
    .map(s => s.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** H1: Checks whether a match inside a sentence is negated in the same clause (e.g. "Neither party grants residual knowledge", "not subject to HIPAA", "nothing herein is a non-compete"). */
function isNegatedInClause(sentence: string, matchIndex: number): boolean {
  const before = sentence.slice(Math.max(0, matchIndex - 75), matchIndex);
  // Reset negation window at clause-breaking contrast/punctuation
  const lastClause = before.split(/[,;:]|\b(?:except|unless|however|but|provided\s+that)\b/i).pop() ?? '';
  return /\b(?:neither\s+party|no\s+party|not\s+subject\s+to|not\s+be|not\s+have|shall\s+not\s+(?:be|have|grant|include|apply|constitute)|does\s+not\s+(?:grant|create|constitute|apply)|will\s+not\s+(?:be|have|grant)|nothing\s+(?:herein|in\s+this)|without\s+any|never|no\s+(?:residual|non-compete|exclusiv|unlimited|uncapped))\b/i.test(
    lastClause,
  );
}

/** H1: Parses exact numeric dollar/currency value from a matched monetary string (e.g. `$1,000,000` -> 1_000_000, `USD 5,000` -> 5_000). */
function parseMoneyAmount(raw: string): number | null {
  const lower = raw.toLowerCase().replace(/,/g, '');
  if (/\bfive\s+thousand\b/.test(lower)) return 5_000;
  if (/\bten\s+thousand\b/.test(lower)) return 10_000;
  const numMatch = lower.match(/(\d+(?:\.\d+)?)/);
  if (!numMatch) return null;
  let val = Number(numMatch[1]);
  if (!Number.isFinite(val)) return null;
  if (/\b(?:million|m)\b/.test(lower)) val *= 1_000_000;
  else if (/\b(?:thousand|k)\b/.test(lower)) val *= 1_000;
  return val;
}

/**
 * H2: Parses escalation rules from `practice/practice.md` under Escalation / Red Lines /
 * Never Accept headings — supporting straight quotes, curly quotes, backticks, unquoted
 * bullets, numbered lists, prose, and sub-headings without a 10-rule silent cap!
 */
function extractPracticeEscalationRules(practiceText?: string | null): {
  keywords: string[];
  unparsedRules: string[];
} {
  if (!practiceText || !practiceText.trim()) return { keywords: [], unparsedRules: [] };
  const lines = practiceText
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .split('\n');

  let escalationHeadingLevel: number | null = null;
  const keywords: string[] = [];
  const unparsedRules: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!;
      if (/escalat|red\s*line|never\s+accept|hard\s+stop/i.test(headingText)) {
        escalationHeadingLevel = level;
      } else if (escalationHeadingLevel !== null && level <= escalationHeadingLevel) {
        // Only exit escalation section on a peer or higher-level heading (sub-headings stay inside!)
        escalationHeadingLevel = null;
      }
      continue;
    }

    if (escalationHeadingLevel === null) continue;

    // Strip bullet (`-`, `*`) or numbered list (`1.`, `1)`) prefix
    const body = trimmed.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!body || body.length < 4) continue;

    // 1. Quoted phrases (`"..."`, `'...'`, `` `...` ``)
    const quoted = body.match(/"([^"]{3,80})"|'([^']{3,80})'|`([^`]{3,80})`/g);
    if (quoted && quoted.length > 0) {
      for (const q of quoted) {
        const clean = q.slice(1, -1).trim();
        if (clean.length >= 3) keywords.push(clean);
      }
      continue;
    }

    // 2. Unquoted bullet / numbered rule / prose: strip leading directive verbs to extract concrete target phrase
    const stripped = body
      .replace(/^\*\*[^*]+\*\*\s*[:\-–]\s*/, '')
      .replace(
        /^(?:always\s+)?(?:escalate|never\s+accept|reject|flag|block|prohibit|forbid|require\s+counsel\s+(?:for|on))\s+(?:any\s+|all\s+)?/i,
        '',
      )
      .replace(/[.;]+$/, '')
      .trim();

    if (stripped.length >= 4 && stripped.length <= 65 && stripped.split(/\s+/).length <= 7) {
      keywords.push(stripped);
    } else {
      // Complex prose rule that cannot be deterministically verified by keyword matching -> surface transparently!
      unparsedRules.push(body);
    }
  }

  return {
    keywords: [...new Set(keywords.map(k => k.trim()))],
    unparsedRules,
  };
}

/**
 * Deterministic, playbook-governed Client Intake Triage (C1, C2, H1, H2).
 * - Fails closed (`UNABLE_TO_ASSESS`, `selfServiceAllowed: false`) on empty, unreadable,
 *   partial PDFs, unsupported binary formats, or non-contract text.
 * - Normalizes wrapped PDF lines before matching.
 * - Parses monetary caps numerically, requires liability context, handles clause negation,
 *   and applies all quoted/unquoted escalation rules from `practice/practice.md`.
 * - Never claims "Cleared"; reports "No Listed Triggers Found" so legal judgment stays with counsel.
 */
export async function evaluateClientIntake(params: {
  path: string;
  bytes: Uint8Array;
  practiceText?: string | null;
  requesterContext?: string;
}): Promise<ClientIntakeReport> {
  const name = basename(params.path);
  const ext = extname(params.path).toLowerCase();
  const assessmentLimitations: string[] = [];

  let text = '';
  let openBracketsCount = 0;
  let extractionStatus: 'ready' | 'partial' | 'unavailable' = 'ready';

  let partialExtractionDetail: string | null = null;
  if (!SUPPORTED_INTAKE_EXTS.has(ext)) {
    extractionStatus = 'unavailable';
    assessmentLimitations.push(
      `Unsupported file format "${ext || '(none)'}". Convert to .docx, .pdf, or .md before running intake triage.`,
    );
  } else {
    try {
      if (ext === '.docx') {
        const pkg = openDocx(params.bytes);
        text = docxToMarkdown(pkg, { changes: 'accept' }).markdown;
        openBracketsCount = scanDocxBrackets(pkg, name).count;
      } else if (ext === '.pdf') {
        const extRes = await extractDocument(params.bytes, 'pdf');
        text = extRes.body ?? '';
        extractionStatus = extRes.textStatus;
        openBracketsCount = scanTextBrackets(text, name).count;
        if (extRes.textStatus === 'partial') {
          partialExtractionDetail =
            extRes.extraction.notes.slice(1).join(' ').trim() ||
            'PDF text extraction was partial (some pages, form fields, signatures, or annotations were not fully extracted as plain text).';
          assessmentLimitations.push(partialExtractionDetail);
        } else if (extRes.textStatus === 'unavailable') {
          assessmentLimitations.push('PDF contains no extractable text (blank or scanned image PDF).');
        }
      } else {
        text = new TextDecoder('utf-8').decode(params.bytes);
        openBracketsCount = scanTextBrackets(text, name).count;
      }
    } catch (err) {
      extractionStatus = 'unavailable';
      assessmentLimitations.push(
        `Could not read document: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const compactLen = text.replace(/\s+/g, '').length;
  if (extractionStatus === 'ready' && compactLen < 40) {
    extractionStatus = 'unavailable';
    assessmentLimitations.push('Document is empty or too short to evaluate as a legal agreement.');
  } else if (extractionStatus === 'ready' && !CONTRACT_SIGNAL_RE.test(text)) {
    extractionStatus = 'unavailable';
    assessmentLimitations.push('Document does not appear to contain legal contract terms.');
  }

  const agreementType = guessAgreementType(name, text);

  // C1: Fail closed immediately when document cannot be reliably read!
  if (extractionStatus === 'unavailable') {
    return {
      documentPath: params.path,
      documentName: name,
      agreementType,
      verdict: 'UNABLE_TO_ASSESS',
      disposition: 'Unable to Assess — Manual Review Required',
      selfServiceAllowed: false,
      checksEvaluated: 0,
      redTriggers: [],
      yellowTriggers: [],
      openBracketsCount,
      practiceRulesApplied: false,
      practiceRulesCount: 0,
      unparsedPracticeRules: [],
      assessmentLimitations,
      stakeholderHandoff:
        `**Governed Intake Triage — ${name}**\n**Verdict:** UNABLE TO ASSESS — Manual Review Required\n\n` +
        assessmentLimitations.map(l => `- ${l}`).join('\n'),
    };
  }

  const sentences = splitNormalizedSentences(text);
  const redTriggers: IntakeGuardrailHit[] = [];
  const yellowTriggers: IntakeGuardrailHit[] = [];
  let checksEvaluated = 0;

  const findNonNegated = (re: RegExp): { sentence: string; match: RegExpExecArray } | null => {
    for (const s of sentences) {
      re.lastIndex = 0;
      const m = re.exec(s);
      if (m && !isNegatedInClause(s, m.index)) {
        return { sentence: s, match: m };
      }
    }
    return null;
  };

  // 1. Residual knowledge / unaided memory IP grab (C2 + H1 negation-aware)
  checksEvaluated++;
  const residualHit = findNonNegated(/\b(?:residual\s+knowledge|unaided\s+memory|residuals?\s+clause)\b/i);
  if (residualHit) {
    redTriggers.push({
      id: 'residual-knowledge',
      severity: 'RED',
      rule: 'Residual Knowledge / Unaided Memory Clause',
      plainEnglishExplanation:
        'Allows the counterparty to reuse ideas or know-how remembered by their personnel without restriction, which can weaken trade-secret protection.',
      recommendedAction: 'Escalate to legal counsel to delete the residual knowledge clause before signing.',
      evidence: residualHit.sentence.slice(0, 220),
    });
  }

  // 2. Micro liability cap OR uncapped/unlimited general liability (H1 numeric + liability context + negation-aware)
  checksEvaluated++;
  let capFlagged = false;
  for (const s of sentences) {
    if (!/\b(?:liab(?:le|ility)|damages)\b/i.test(s)) continue;
    // Check uncapped / unlimited liability (including "liability shall be uncapped" / "shall be unlimited")
    const uncappedRe =
      /\b(?:unlimited\s+liability|uncapped\s+liability|liable\s+without\s+limit|(?:liability|damages)\s+(?:shall\s+be|is|are)\s+(?:uncapped|unlimited))\b/i;
    const um = uncappedRe.exec(s);
    if (um && !isNegatedInClause(s, um.index)) {
      redTriggers.push({
        id: 'uncapped-liability',
        severity: 'RED',
        rule: 'Uncapped / Unlimited Liability',
        plainEnglishExplanation:
          'Exposes a party to unlimited liability without a financial ceiling.',
        recommendedAction: 'Escalate to legal counsel to align general liability cap with Your Practice standards.',
        evidence: s.slice(0, 220),
      });
      capFlagged = true;
      break;
    }

    // Check low / micro monetary caps (parse real numeric value so $1,000,000 is NEVER flagged as $1,000!)
    if (/\b(?:cap(?:ped)?|exceed(?:ing)?|limit(?:ed)?\s+to|aggregate)\b/i.test(s)) {
      if (/\b(?:one\s*(?:\(1\)\s*)?month|1\s+month)\b/i.test(s)) {
        redTriggers.push({
          id: 'micro-liability-cap',
          severity: 'RED',
          rule: 'Sub-Market / Micro Liability Cap (1 Month)',
          plainEnglishExplanation: 'Caps liability at a single month of fees, well below market 12-month standards.',
          recommendedAction: 'Escalate to legal counsel to negotiate a market 12-month fee cap.',
          evidence: s.slice(0, 220),
        });
        capFlagged = true;
        break;
      }
      const moneyRe =
        /(?:^|[\s(])((?:USD|EUR|GBP)\s*[\d,]+(?:\.\d+)?(?:\s*(?:million|thousand|m|k))?|(?:[$€£])\s*[\d,]+(?:\.\d+)?(?:\s*(?:million|thousand|m|k))?|five\s+thousand|ten\s+thousand)(?=[.,;)\s]|$)/gi;
      let mm: RegExpExecArray | null;
      while ((mm = moneyRe.exec(s)) !== null) {
        const amount = parseMoneyAmount(mm[1]!);
        if (amount !== null && amount <= 10_000) {
          redTriggers.push({
            id: 'micro-liability-cap',
            severity: 'RED',
            rule: `Sub-Market / Micro Liability Cap (${mm[1]!.trim()})`,
            plainEnglishExplanation:
              'Caps liability recovery at an unusually low dollar figure ($10,000 or less), leaving the business under-protected if a serious breach occurs.',
            recommendedAction: 'Escalate to legal counsel to negotiate a market 12-month fee cap and confidentiality carve-out.',
            evidence: s.slice(0, 220),
          });
          capFlagged = true;
          break;
        }
      }
      if (capFlagged) break;
    }
  }

  // 3. Exclusivity, Non-Compete, or MFN Pricing (H1 expanded + negation-aware)
  checksEvaluated++;
  const restrictiveHit = findNonNegated(
    /\b(?:most[\s-]favored[\s-](?:nation|customer|pricing)|mfn\s+pricing|sole\s+and\s+exclusive\s+(?:provider|supplier|vendor)|exclusive\s+(?:supplier|provider|vendor)|exclusivity\s+obligation|non-compete|covenant\s+not\s+to\s+compete)\b/i,
  );
  if (restrictiveHit) {
    redTriggers.push({
      id: 'restrictive-commercial',
      severity: 'RED',
      rule: 'Exclusivity / Non-Compete / MFN Pricing',
      plainEnglishExplanation: 'Restricts future pricing flexibility or who the business can work with.',
      recommendedAction: 'Escalate to legal counsel and deal leadership before committing.',
      evidence: restrictiveHit.sentence.slice(0, 220),
    });
  }

  // 4. Regulated data / AI training triggers (H1 expanded + negation-aware)
  checksEvaluated++;
  const regDataHit = findNonNegated(
    /\b(?:hipaa|protected\s+health\s+information|\bphi\b|gdpr|special\s+categories\s+of\s+personal\s+data|biometric\s+data|train(?:ing)?\s+(?:its\s+|any\s+|our\s+)?(?:ai|artificial\s+intelligence|machine\s+learning|foundation)\s+models?)\b/i,
  );
  if (regDataHit) {
    redTriggers.push({
      id: 'regulated-data-ai',
      severity: 'RED',
      rule: 'Regulated Data / AI Training Trigger',
      plainEnglishExplanation:
        'References regulated personal/health data or AI model training rights requiring a formal DPA/BAA or explicit opt-out.',
      recommendedAction: 'Escalate to privacy/commercial counsel for regulatory review.',
      evidence: regDataHit.sentence.slice(0, 220),
    });
  }

  // 5. Custom escalation rules from Your Practice (`practice/practice.md`, H2)
  const { keywords: customKeywords, unparsedRules } = extractPracticeEscalationRules(params.practiceText);
  for (const kw of customKeywords) {
    checksEvaluated++;
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const hit = findNonNegated(new RegExp(escaped, 'i'));
    if (hit) {
      redTriggers.push({
        id: `practice-trigger-${kw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        severity: 'RED',
        rule: `Your Practice Escalation Trigger (“${kw}”)`,
        plainEnglishExplanation: 'Matches an explicit escalation rule configured in Your Practice playbook.',
        recommendedAction: 'Escalate to legal counsel per Your Practice standards.',
        evidence: hit.sentence.slice(0, 220),
      });
    }
  }

  // 6. Non-Solicitation clause (Yellow, H1 — note that non-solicit clauses are phrased as prohibitions like "Neither party may solicit...")
  checksEvaluated++;
  for (const s of sentences) {
    if (/\b(?:no\s+non-solicitation|nothing\s+herein\s+(?:is|constitutes)\s+a?\s*non-solicitation)\b/i.test(s)) {
      continue;
    }
    if (/\b(?:non-solicitation|(?:not|never|neither\s+party\s+(?:may|shall))\s+(?:directly\s+or\s+indirectly\s+)?solicit\s+(?:or\s+hire|for\s+employment)|solicit\s+for\s+employment)\b/i.test(s)) {
      yellowTriggers.push({
        id: 'non-solicitation',
        severity: 'YELLOW',
        rule: 'Employee / Contractor Non-Solicitation',
        plainEnglishExplanation:
          'Restricts hiring the counterparty’s employees or contractors, which can create operational risk for recruiting teams.',
        recommendedAction: 'Ask counsel to remove or carve out general job postings and unsolicited applicants.',
        evidence: s.slice(0, 220),
      });
      break;
    }
  }

  // 7. Long confidentiality survival (>= 5 years or perpetual) (Yellow, H1 expanded)
  checksEvaluated++;
  for (const s of sentences) {
    if (!/\b(?:survive|confidential|non-disclosure)\b/i.test(s)) continue;
    if (/\b(?:in\s+perpetuity|perpetually|five\s*(?:\(5\)\s*)?years?|seven\s*(?:\(7\)\s*)?years?|ten\s*(?:\(10\)\s*)?years?|(?:[5-9]|1\d)\s+years?)\b/i.test(s)) {
      yellowTriggers.push({
        id: 'long-confidentiality-survival',
        severity: 'YELLOW',
        rule: 'Extended Confidentiality Survival (5+ Years / Perpetual)',
        plainEnglishExplanation:
          'Extends confidentiality tracking obligations beyond standard 3-year commercial terms.',
        recommendedAction: 'Request standard 3-year survival (with trade secrets protected as long as applicable).',
        evidence: s.slice(0, 220),
      });
      break;
    }
  }

  // 8. Long auto-renewal notice window (>= 60 days) (Yellow, H1 expanded for "renews automatically" + word numbers)
  checksEvaluated++;
  for (const s of sentences) {
    if (!/\b(?:auto(?:matically)?[\s-]*renew|renews?\s+automatically)\b/i.test(s)) continue;
    if (/\b(?:60|90|120|sixty|ninety)\s*(?:\(\d+\)\s*)?days?\b/i.test(s)) {
      yellowTriggers.push({
        id: 'long-auto-renewal-notice',
        severity: 'YELLOW',
        rule: 'Long Auto-Renewal Opt-Out Window (60+ Days)',
        plainEnglishExplanation:
          'Requires advance cancellation notice 60–90+ days before expiration, making it easy to accidentally lock into another year.',
        recommendedAction: 'Shorten opt-out notice window to 30 days or switch to mutual written renewal.',
        evidence: s.slice(0, 220),
      });
      break;
    }
  }

  // 9. Open [brackets] / unfilled placeholders (Yellow)
  checksEvaluated++;
  if (openBracketsCount > 0) {
    yellowTriggers.push({
      id: 'open-brackets',
      severity: 'YELLOW',
      rule: `${openBracketsCount} Unresolved [Bracket${openBracketsCount === 1 ? '' : 's'}]`,
      plainEnglishExplanation: 'The document still contains placeholder brackets that must be filled in before signature.',
      recommendedAction: 'Complete all bracketed fields and re-run check before circulating.',
    });
  }

  // C1 + H2: Block GREEN if PDF extraction was partial OR if Your Practice contains complex prose escalation rules that need lawyer review!
  if (extractionStatus === 'partial') {
    yellowTriggers.push({
      id: 'partial-extraction',
      severity: 'YELLOW',
      rule: 'Partial PDF Text Extraction',
      plainEnglishExplanation:
        partialExtractionDetail ??
        'Parts of this PDF (such as scanned images, annotations, form fields, or digital signatures) could not be fully read as plain text.',
      recommendedAction: 'Have counsel inspect the original PDF directly.',
    });
  }
  if (unparsedRules.length > 0) {
    yellowTriggers.push({
      id: 'practice-prose-rules',
      severity: 'YELLOW',
      rule: `${unparsedRules.length} Custom Playbook Rule${unparsedRules.length === 1 ? '' : 's'} Require Counsel Verification`,
      plainEnglishExplanation:
        'Your Practice contains nuanced escalation criteria that cannot be verified by keyword matching alone.',
      recommendedAction: 'Review against Your Practice escalation rules before approving.',
      evidence: unparsedRules.slice(0, 2).join(' | ').slice(0, 220),
    });
  }

  const verdict: IntakeSeverity =
    redTriggers.length > 0 ? 'RED' : yellowTriggers.length > 0 ? 'YELLOW' : 'GREEN';
  const disposition: ClientIntakeReport['disposition'] =
    verdict === 'RED'
      ? 'Escalate to Legal Counsel'
      : verdict === 'YELLOW'
        ? 'Counsel Review Recommended'
        : 'No Listed Triggers Found';
  const selfServiceAllowed = verdict === 'GREEN';

  const handoffLines: string[] = [
    `**Governed Intake Triage — ${name} (${agreementType})**`,
    `**Verdict:** ${verdict} — ${disposition}`,
    ...(params.requesterContext ? [`**Context:** ${params.requesterContext}`] : []),
    '',
  ];
  if (redTriggers.length > 0) {
    handoffLines.push('**Mandatory Escalation Triggers:**');
    for (const r of redTriggers) {
      handoffLines.push(`- **${r.rule}:** ${r.plainEnglishExplanation} Action: ${r.recommendedAction}`);
    }
  }
  if (yellowTriggers.length > 0) {
    if (redTriggers.length > 0) handoffLines.push('');
    handoffLines.push('**Recommended Negotiable Adjustments / Counsel Checks:**');
    for (const y of yellowTriggers) {
      handoffLines.push(`- **${y.rule}:** ${y.plainEnglishExplanation} Action: ${y.recommendedAction}`);
    }
  }
  if (verdict === 'GREEN') {
    handoffLines.push(
      `No listed automated escalation triggers or open brackets were detected across ${checksEvaluated} checks. Final commercial and legal approval remains with the designated reviewer.`,
    );
  }

  return {
    documentPath: params.path,
    documentName: name,
    agreementType,
    verdict,
    disposition,
    selfServiceAllowed,
    checksEvaluated,
    redTriggers,
    yellowTriggers,
    openBracketsCount,
    practiceRulesApplied: customKeywords.length > 0,
    practiceRulesCount: customKeywords.length,
    unparsedPracticeRules: unparsedRules,
    assessmentLimitations,
    stakeholderHandoff: handoffLines.join('\n'),
  };
}
