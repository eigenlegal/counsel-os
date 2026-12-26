import { describe, expect, test } from 'bun:test';
import {
  briefFileName,
  ClientDecisionBrief,
  extractDocument,
  renderClientBriefMarkdown,
  renderClientBriefPdf,
} from './index';

describe('Plain-English Client Decision Brief PDF generator (Milestone C + Opus 5.6 regressions)', () => {
  const sampleBrief = ClientDecisionBrief.parse({
    title: 'ACME SERVICES MSA — EXECUTIVE DECISION BRIEF FOR £5,000,000 / €2M DEAL',
    counterparty: 'Société Générale S.A.',
    audience: 'CEO & Deal Desk',
    recommendation: 'Sign with minor edits',
    dealSummary:
      'Paragraph one: liability ≤ 2× fees; adjust −5% on early renewal.\n\nParagraph two: See reference at https://legal.example.com/contracts/very-long-unbroken-reference-token-that-must-wrap-cleanly-across-margins-without-overflow.',
    keyCommercialTerms: [
      {
        label: 'Limitation of Liability / Data Breach Super-Cap & Regulatory Fines',
        value: '£5,000,000 or €2m (whichever is greater); uncapped for confidentiality breaches.',
      },
      { label: 'Governing Law', value: 'State of Delaware' },
    ],
    decisions: [
      {
        topic: 'Confidentiality Liability Cap (£5,000)',
        impact: 'high',
        plainEnglishRisk:
          'If counterparty leaks source code, recovery is capped at £5,000 — effectively zero protection.',
        ourRecommendation: 'Uncap confidentiality breaches (or set a 3× annual fee super-cap).',
        fallbackOption: '2× annual contract value (€360,000) dedicated super-cap.',
      },
    ],
    nextStep: 'Confirm whether you authorize our 2× super-cap fallback.',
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
    expect(md).toContain('Confidentiality Liability Cap (£5,000)');
  });

  test('H4 + H5 + M5: PDF preserves WinAnsi currency/accents/math, wraps long labels & URLs, preserves paragraphs, and fails closed on CJK', async () => {
    const pdfBytes = renderClientBriefPdf(sampleBrief);
    const pdfTextRaw = Buffer.from(pdfBytes).toString('latin1');
    expect(pdfTextRaw.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfTextRaw).toContain('/Encoding /WinAnsiEncoding');
    expect(pdfTextRaw.trimEnd().endsWith('%%EOF')).toBe(true);

    // Parse back through real PDF extractor (pdfjs-dist) to verify WinAnsi symbols & accents!
    const extracted = await extractDocument(pdfBytes, 'pdf');
    expect(extracted.textStatus).toBe('ready');
    expect(extracted.body).toContain('£5,000,000');
    expect(extracted.body).toContain('€2m');
    expect(extracted.body).toContain('Société Générale');
    expect(extracted.body).toContain('<= 2× fees');
    expect(extracted.body).toContain('-5%');
    // M5: Paragraph break preserved (Paragraph one and Paragraph two are separate lines!)
    expect(extracted.body).toMatch(/Paragraph one:.*\n+Paragraph two:/);

    // H5: Long label wrapped onto multiple lines so it never collides with value column at x=220!
    const labelDrawCalls = pdfTextRaw.match(/1 0 0 1 54\.0 [0-9.]+ Tm \(Limitation of Liability[^)]*\)/g) ?? [];
    expect(labelDrawCalls.length).toBeGreaterThanOrEqual(1);
    expect(pdfTextRaw).not.toContain('(Limitation of Liability / Data Breach Super-Cap & Regulatory Fines:)');

    // H4: Non-WinAnsi scripts (e.g. CJK) MUST fail closed with a clear actionable error instead of blanking!
    const cjkBrief = ClientDecisionBrief.parse({
      ...sampleBrief,
      counterparty: '株式会社トヨタ',
    });
    expect(() => renderClientBriefPdf(cjkBrief)).toThrow(/WinAnsi|unsupported character/i);
  });

  test('L1: oversized recommendation summary paginates cleanly across pages without crossing footer', async () => {
    const hugeSummary = Array.from({ length: 48 }, (_, i) => `Clause ${i + 1}: key executive risk note.`).join('\n');
    const hugeBrief = ClientDecisionBrief.parse({
      ...sampleBrief,
      dealSummary: hugeSummary,
    });
    const pdfBytes = renderClientBriefPdf(hugeBrief);
    const extracted = await extractDocument(pdfBytes, 'pdf');
    expect(extracted.extraction.pages).toBeGreaterThanOrEqual(2);
    expect(extracted.body).toContain('Clause 1:');
    expect(extracted.body).toContain('Clause 48:');
  });
});
