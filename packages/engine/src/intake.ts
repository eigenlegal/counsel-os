import { basename } from 'node:path';
import { docxToMarkdown, extractDocument, openDocx, scanDocxBrackets, scanTextBrackets } from '@counsel-os/documents';

export type IntakeSeverity = 'GREEN' | 'YELLOW' | 'RED';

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
  disposition: 'Self-Service Ready' | 'Counsel Review Recommended' | 'Escalate to Legal Counsel';
  selfServiceAllowed: boolean;
  checksEvaluated: number;
  redTriggers: IntakeGuardrailHit[];
  yellowTriggers: IntakeGuardrailHit[];
  openBracketsCount: number;
  practiceRulesApplied: boolean;
  stakeholderHandoff: string;
}

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + length + 90);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function guessAgreementType(name: string, text: string): string {
  const hay = `${name} ${text.slice(0, 600)}`.toLowerCase();
  if (/\bnda\b|non-disclosure|confidentiality agreement/i.test(hay)) return 'NDA';
  if (/\bdpa\b|data processing/i.test(hay)) return 'DPA';
  if (/\bsow\b|statement of work/i.test(hay)) return 'SOW';
  if (/order form|subscription order/i.test(hay)) return 'Order Form';
  if (/\bmsa\b|master (?:services|subscription|saas)/i.test(hay)) return 'MSA';
  return 'Commercial Agreement';
}

/**
 * Extracts explicit custom escalation phrases from `practice/practice.md` under
 * "Escalation" / "Red Lines" / "Never Accept" headings (if present).
 */
function extractPracticeEscalationKeywords(practiceText?: string | null): string[] {
  if (!practiceText) return [];
  const lines = practiceText.replace(/\r\n?/g, '\n').split('\n');
  let inEscalationSection = false;
  const keywords: string[] = [];
  for (const line of lines) {
    if (/^#{1,4}\s+/.test(line)) {
      inEscalationSection = /escalat|red\s*line|never\s+accept|hard\s+stop/i.test(line);
      continue;
    }
    if (!inEscalationSection) continue;
    const bullet = line.match(/^\s*[-*]\s+(.+)/);
    if (!bullet) continue;
    const quoted = bullet[1]!.match(/"([^"]{4,60})"|'([^']{4,60})'|`([^`]{4,60})`/g);
    if (quoted) {
      for (const q of quoted) {
        const clean = q.slice(1, -1).trim();
        if (clean.length >= 4) keywords.push(clean);
      }
    }
  }
  return [...new Set(keywords)].slice(0, 10);
}

/**
 * Deterministic, playbook-governed Client Intake Triage.
 * Evaluates a routine incoming agreement against firm guardrails and `practice/practice.md`
 * to determine whether a business stakeholder can self-serve (`GREEN`), needs targeted
 * counsel review (`YELLOW`), or hits a mandatory legal escalation (`RED`).
 */
export async function evaluateClientIntake(params: {
  path: string;
  bytes: Uint8Array;
  practiceText?: string | null;
  requesterContext?: string;
}): Promise<ClientIntakeReport> {
  const name = basename(params.path);
  const lower = params.path.toLowerCase();

  let text = '';
  let openBracketsCount = 0;
  if (lower.endsWith('.docx')) {
    const pkg = openDocx(params.bytes);
    text = docxToMarkdown(pkg, { changes: 'accept' }).markdown;
    openBracketsCount = scanDocxBrackets(pkg, name).count;
  } else if (lower.endsWith('.pdf')) {
    const ext = await extractDocument(params.bytes, 'pdf');
    text = ext.body ?? '';
    openBracketsCount = scanTextBrackets(text, name).count;
  } else {
    text = new TextDecoder('utf-8').decode(params.bytes);
    openBracketsCount = scanTextBrackets(text, name).count;
  }

  const agreementType = guessAgreementType(name, text);
  const redTriggers: IntakeGuardrailHit[] = [];
  const yellowTriggers: IntakeGuardrailHit[] = [];
  let checksEvaluated = 0;

  // 1. Residual knowledge / unaided memory IP grab
  checksEvaluated++;
  const residualMatch = /\b(?:residual knowledge|unaided memory|residuals? clause)\b/i.exec(text);
  if (residualMatch) {
    redTriggers.push({
      id: 'residual-knowledge',
      severity: 'RED',
      rule: 'Residual Knowledge / Unaided Memory Clause',
      plainEnglishExplanation:
        'Allows the counterparty to reuse ideas or know-how remembered by their personnel without restriction, which can weaken trade-secret protection.',
      recommendedAction: 'Escalate to legal counsel to delete the residual knowledge clause before signing.',
      evidence: snippetAround(text, residualMatch.index, residualMatch[0].length),
    });
  }

  // 2. Micro or uncapped liability exposure
  checksEvaluated++;
  const tinyCapMatch =
    /(?:exceed(?:ing)?|capped at|limit(?:ed)? to)[^.\n]{0,50}?(?:\$\s*[1-9],?\d{3}\b|five thousand|ten thousand|one\s*\(1\)\s*month)/i.exec(
      text,
    );
  const uncappedMatch =
    /\b(?:unlimited liability|uncapped liability|liable without limit)\b/i.exec(text);
  if (tinyCapMatch) {
    redTriggers.push({
      id: 'micro-liability-cap',
      severity: 'RED',
      rule: 'Sub-Market / Micro Liability Cap',
      plainEnglishExplanation:
        'Caps recovery at an unusually low dollar amount or single-month fee cap, leaving the company exposed if a serious breach occurs.',
      recommendedAction: 'Escalate to legal counsel to negotiate a market 12-month fee cap and confidentiality carve-out.',
      evidence: snippetAround(text, tinyCapMatch.index, tinyCapMatch[0].length),
    });
  } else if (uncappedMatch) {
    redTriggers.push({
      id: 'uncapped-liability',
      severity: 'RED',
      rule: 'Uncapped General Liability',
      plainEnglishExplanation:
        'Exposes the company to unlimited general liability without a financial ceiling.',
      recommendedAction: 'Escalate to legal counsel to cap general liability at 12 months of fees.',
      evidence: snippetAround(text, uncappedMatch.index, uncappedMatch[0].length),
    });
  }

  // 3. Exclusivity, Non-Compete, or MFN Pricing
  checksEvaluated++;
  const restrictiveMatch =
    /\b(?:most[\s-]favored[\s-](?:nation|customer)|mfn pricing|exclusive supplier|exclusivity obligation|non-compete|covenant not to compete)\b/i.exec(
      text,
    );
  if (restrictiveMatch) {
    redTriggers.push({
      id: 'restrictive-commercial',
      severity: 'RED',
      rule: 'Exclusivity / Non-Compete / MFN Pricing',
      plainEnglishExplanation:
        'Restricts future pricing flexibility or who the business can work with.',
      recommendedAction: 'Escalate to legal counsel and deal leadership before committing.',
      evidence: snippetAround(text, restrictiveMatch.index, restrictiveMatch[0].length),
    });
  }

  // 4. Regulated data / AI training triggers
  checksEvaluated++;
  const regDataMatch =
    /\b(?:hipaa|protected health information|\bphi\b|gdpr|special categories of personal data|biometric data|train(?:ing)?\s+(?:ai|machine learning|foundation)\s+models?)\b/i.exec(
      text,
    );
  if (regDataMatch) {
    redTriggers.push({
      id: 'regulated-data-ai',
      severity: 'RED',
      rule: 'Regulated Data / AI Training Trigger',
      plainEnglishExplanation:
        'References regulated personal/health data or AI model training rights requiring a formal DPA/BAA or explicit opt-out.',
      recommendedAction: 'Escalate to privacy/commercial counsel for regulatory review.',
      evidence: snippetAround(text, regDataMatch.index, regDataMatch[0].length),
    });
  }

  // 5. Custom escalation quoted triggers from Your Practice (`practice/practice.md`)
  const customTriggers = extractPracticeEscalationKeywords(params.practiceText);
  for (const kw of customTriggers) {
    checksEvaluated++;
    const idx = text.toLowerCase().indexOf(kw.toLowerCase());
    if (idx >= 0) {
      redTriggers.push({
        id: `practice-trigger-${kw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        severity: 'RED',
        rule: `Your Practice Escalation Trigger (“${kw}”)`,
        plainEnglishExplanation: `Matches an explicit escalation trigger configured in Your Practice playbook.`,
        recommendedAction: 'Escalate to legal counsel per Your Practice standards.',
        evidence: snippetAround(text, idx, kw.length),
      });
    }
  }

  // 6. Non-Solicitation clause (Yellow)
  checksEvaluated++;
  const nonSolicitMatch = /\b(?:non-solicitation|not directly or indirectly solicit or hire)\b/i.exec(text);
  if (nonSolicitMatch) {
    yellowTriggers.push({
      id: 'non-solicitation',
      severity: 'YELLOW',
      rule: 'Employee / Contractor Non-Solicitation',
      plainEnglishExplanation:
        'Restricts hiring the counterparty’s employees or contractors, which can create operational risk for recruiting teams.',
      recommendedAction: 'Ask counsel to remove or carve out general job postings and unsolicited applicants.',
      evidence: snippetAround(text, nonSolicitMatch.index, nonSolicitMatch[0].length),
    });
  }

  // 7. Long confidentiality survival (>= 5 years) (Yellow)
  checksEvaluated++;
  const longSurvMatch =
    /(?:survive|confidential)[^.\n]{0,70}?\b(?:five\s*\(5\)|seven\s*\(7\)|ten\s*\(10\)|[5-9]|10)\s+years?\b/i.exec(text);
  if (longSurvMatch) {
    yellowTriggers.push({
      id: 'long-confidentiality-survival',
      severity: 'YELLOW',
      rule: 'Extended Confidentiality Survival (5+ Years)',
      plainEnglishExplanation:
        'Extends confidentiality tracking obligations beyond standard 3-year commercial terms.',
      recommendedAction: 'Request standard 3-year survival (with trade secrets protected as long as applicable).',
      evidence: snippetAround(text, longSurvMatch.index, longSurvMatch[0].length),
    });
  }

  // 8. Long auto-renewal notice window (>= 60 days) (Yellow)
  checksEvaluated++;
  const longRenewMatch =
    /auto(?:matically)?[\s-]*renew[^.\n]{0,90}?\b(?:60|90|120|sixty|ninety)\s*(?:\(\d+\)\s*)?days?\b/i.exec(text);
  if (longRenewMatch) {
    yellowTriggers.push({
      id: 'long-auto-renewal-notice',
      severity: 'YELLOW',
      rule: 'Long Auto-Renewal Opt-Out Window (60+ Days)',
      plainEnglishExplanation:
        'Requires advance cancellation notice 60–90+ days before expiration, making it easy to accidentally lock into another year.',
      recommendedAction: 'Shorten opt-out notice window to 30 days or switch to mutual written renewal.',
      evidence: snippetAround(text, longRenewMatch.index, longRenewMatch[0].length),
    });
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

  const verdict: IntakeSeverity =
    redTriggers.length > 0 ? 'RED' : yellowTriggers.length > 0 ? 'YELLOW' : 'GREEN';
  const disposition: ClientIntakeReport['disposition'] =
    verdict === 'RED'
      ? 'Escalate to Legal Counsel'
      : verdict === 'YELLOW'
        ? 'Counsel Review Recommended'
        : 'Self-Service Ready';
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
    handoffLines.push('**Recommended Negotiable Adjustments:**');
    for (const y of yellowTriggers) {
      handoffLines.push(`- **${y.rule}:** ${y.plainEnglishExplanation} Action: ${y.recommendedAction}`);
    }
  }
  if (verdict === 'GREEN') {
    handoffLines.push(
      `All ${checksEvaluated} automated playbook guardrails passed with zero escalation triggers and zero open brackets. Cleared for self-service progression within standard approval thresholds.`,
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
    practiceRulesApplied: Boolean(params.practiceText?.trim()),
    stakeholderHandoff: handoffLines.join('\n'),
  };
}
