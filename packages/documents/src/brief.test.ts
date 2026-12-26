import { describe, expect, test } from 'bun:test';
import {
  briefFileName,
  ClientDecisionBrief,
  extractDocument,
  renderClientBriefMarkdown,
  renderClientBriefPdf,
} from './index';

describe('Plain-English Client Decision Brief PDF generator (Milestone C)', () => {
  const sampleBrief = ClientDecisionBrief.parse({
    title: 'Acme Services MSA — Executive Decision Brief',
    counterparty: 'Acme Innovations Inc.',
    audience: 'CEO & Deal Desk',
    recommendation: 'Sign with minor edits',
    dealSummary:
      'Overall commercial structure is market standard. Two clauses require targeted adjustments before signature: removing the asymmetric $5,000 confidentiality breach cap and shortening auto-renewal notice from 90 to 30 days.',
    keyCommercialTerms: [
      { label: 'Annual Contract Value', value: '$180,000 / year (Net 30)' },
      { label: 'Term & Renewal', value: '12 months, auto-renews unless 30 days notice' },
      { label: 'Liability Cap', value: '12 months of fees paid (uncapped for confidentiality)' },
      { label: 'Governing Law', value: 'State of Delaware' },
    ],
    decisions: [
      {
        topic: 'Confidentiality Liability Cap ($5,000)',
        impact: 'high',
        plainEnglishRisk:
          'If Acme leaks our source code or customer list, our recovery is capped at $5,000 — effectively zero protection.',
        ourRecommendation: 'Uncap confidentiality breaches (or at minimum set a 3x annual fee super-cap).',
        fallbackOption: '2x annual contract value ($360,000) dedicated super-cap.',
      },
      {
        topic: 'Auto-Renewal Opt-Out Window (90 days)',
        impact: 'medium',
        plainEnglishRisk: 'A 90-day advance notice window is easy to miss and locks us in for another full year.',
        ourRecommendation: 'Reduce notice window to 30 days prior to expiration.',
      },
    ],
    nextStep: 'Confirm whether you authorize our 2x super-cap fallback if Acme pushes back on uncapped confidentiality.',
    preparedDate: '2026-12-26',
  });

  test('briefFileName produces a clean external PDF filename', () => {
    expect(briefFileName('Acme MSA: Draft / Review', new Date(2026, 11, 26))).toBe(
      'Acme MSA Draft Review - Client Decision Brief (2026-12-26).pdf',
    );
    expect(briefFileName('Acme Executive Brief', new Date(2026, 11, 26))).toBe(
      'Acme Executive Brief (2026-12-26).pdf',
    );
  });

  test('renderClientBriefMarkdown renders clean copyable executive summary', () => {
    const md = renderClientBriefMarkdown(sampleBrief);
    expect(md).toContain('**Recommendation:** Sign with minor edits');
    expect(md).toContain('Confidentiality Liability Cap ($5,000)');
    expect(md).toContain('2x annual contract value');
  });

  test('renderClientBriefPdf generates a valid standards-compliant PDF readable by extractDocument', async () => {
    const pdfBytes = renderClientBriefPdf(sampleBrief);
    const header = new TextDecoder().decode(pdfBytes.subarray(0, 8));
    const tail = new TextDecoder().decode(pdfBytes.subarray(pdfBytes.byteLength - 16));
    expect(header).toBe('%PDF-1.4');
    expect(tail).toContain('%%EOF');

    // Parse back through real PDF extractor (pdfjs-dist) to verify structural integrity!
    const extracted = await extractDocument(pdfBytes, 'pdf');
    expect(extracted.textStatus).toBe('ready');
    expect(extracted.body).toContain('Acme Services MSA');
    expect(extracted.body).toContain('SIGN WITH MINOR EDITS');
    expect(extracted.body).toContain('Confidentiality Liability Cap');
    expect(extracted.body).toContain('State of Delaware');
  });
});
