import { z } from 'zod';

export const BriefRecommendation = z.enum([
  'Sign as-is',
  'Sign with minor edits',
  'Push back on key terms',
  'Escalate / Do not sign',
]);
export type BriefRecommendation = z.infer<typeof BriefRecommendation>;

export const BriefDecisionItem = z.object({
  topic: z.string().min(1).max(160),
  impact: z.enum(['low', 'medium', 'high']).default('medium'),
  plainEnglishRisk: z.string().min(1).max(800),
  ourRecommendation: z.string().min(1).max(800),
  fallbackOption: z.string().max(600).optional(),
});
export type BriefDecisionItem = z.infer<typeof BriefDecisionItem>;

export const ClientDecisionBrief = z.object({
  title: z.string().min(1).max(200),
  matterTitle: z.string().max(200).optional(),
  counterparty: z.string().max(200).optional(),
  audience: z.string().max(120).default('Executive / Business Stakeholder'),
  recommendation: BriefRecommendation,
  dealSummary: z.string().min(1).max(2000),
  keyCommercialTerms: z
    .array(
      z.object({
        label: z.string().min(1).max(120),
        value: z.string().min(1).max(400),
      }),
    )
    .max(15)
    .default([]),
  decisions: z.array(BriefDecisionItem).max(15).default([]),
  nextStep: z.string().max(600).optional(),
  preparedDate: z.string().max(30).optional(),
});
export type ClientDecisionBrief = z.infer<typeof ClientDecisionBrief>;

function localDateIso(d: Date = new Date()): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function briefFileName(title: string, date: Date = new Date()): string {
  const safeStem = title
    .replace(/\.pdf$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 75);
  const stem = safeStem || 'Client Decision Brief';
  const hasBriefWord = /brief/i.test(stem);
  return `${stem}${hasBriefWord ? '' : ' - Client Decision Brief'} (${localDateIso(date)}).pdf`;
}

/**
 * Plain-English Markdown version of a Client Decision Brief for 1-click copy into
 * Slack, email, or executive memos.
 */
export function renderClientBriefMarkdown(brief: ClientDecisionBrief): string {
  const lines: string[] = [];
  lines.push(`**${brief.title}**`);
  const metaParts: string[] = [];
  if (brief.counterparty) metaParts.push(`Counterparty: ${brief.counterparty}`);
  metaParts.push(`Audience: ${brief.audience}`);
  metaParts.push(`Date: ${brief.preparedDate ?? localDateIso()}`);
  lines.push(metaParts.join(' · '));
  lines.push('');
  lines.push(`**Recommendation:** ${brief.recommendation}`);
  lines.push('');
  lines.push(brief.dealSummary);

  if (brief.keyCommercialTerms.length > 0) {
    lines.push('');
    lines.push('**Key Commercial Terms**');
    for (const term of brief.keyCommercialTerms) {
      lines.push(`- **${term.label}:** ${term.value}`);
    }
  }

  if (brief.decisions.length > 0) {
    lines.push('');
    lines.push('**Decisions & Plain-English Risk Summary**');
    for (const [idx, d] of brief.decisions.entries()) {
      lines.push(
        `- **${idx + 1}. ${d.topic} (${d.impact.toUpperCase()} impact):** ${d.plainEnglishRisk} Recommendation: ${d.ourRecommendation}${d.fallbackOption ? ` Fallback: ${d.fallbackOption}` : ''}`,
      );
    }
  }

  if (brief.nextStep) {
    lines.push('');
    lines.push(`**Next Step:** ${brief.nextStep}`);
  }
  return lines.join('\n');
}

// ── Pure Zero-Dependency Editorial PDF 1.4 Renderer ──────────────────────────

/** Maps common typographic Unicode characters cleanly into WinAnsi/ASCII for standard Type1 PDF fonts. */
function toPdfSafeText(input: string): string {
  return input
    .replace(/\r\n/g, '\n')
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022|\u00B7/g, '*')
    .replace(/\u00A7/g, 'Sec. ')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function escapePdfLiteral(raw: string): string {
  return toPdfSafeText(raw).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const safe = toPdfSafeText(text);
  const out: string[] = [];
  for (const para of safe.split('\n')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let line = '';
    for (const w of words) {
      if (!line) {
        if (w.length <= maxChars) {
          line = w;
        } else {
          // Hard-wrap overly long unbroken token
          for (let i = 0; i < w.length; i += maxChars) {
            const chunk = w.slice(i, i + maxChars);
            if (i + maxChars < w.length) out.push(chunk);
            else line = chunk;
          }
        }
      } else if (line.length + 1 + w.length <= maxChars) {
        line = `${line} ${w}`;
      } else {
        out.push(line);
        line = w;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/**
 * Generates a crisp, multi-page, zero-dependency editorial PDF 1.4 document of a
 * Plain-English Client Decision Brief using built-in Type1 Helvetica fonts.
 * Works identically on macOS, Windows, Linux, CLI, and daemon without spawning a browser.
 */
export function renderClientBriefPdf(brief: ClientDecisionBrief): Uint8Array {
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 54;
  const TOP_Y = PAGE_H - 56;
  const BOTTOM_Y = 58;

  const pages: string[][] = [[]];
  let y = TOP_Y;

  const curPage = () => pages[pages.length - 1]!;
  const ensureSpace = (needed: number) => {
    if (y - needed < BOTTOM_Y) {
      pages.push([]);
      y = TOP_Y;
    }
  };

  const drawText = (
    text: string,
    opts: { x?: number; size?: number; bold?: boolean; color?: [number, number, number]; leading?: number } = {},
  ) => {
    const x = opts.x ?? MARGIN_X;
    const size = opts.size ?? 10.5;
    const font = opts.bold ? 'F2' : 'F1';
    const [r, g, b] = opts.color ?? [0.12, 0.13, 0.15];
    const leading = opts.leading ?? size * 1.45;
    ensureSpace(leading);
    curPage().push(
      `BT /${font} ${size.toFixed(1)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 1 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Tm (${escapePdfLiteral(text)}) Tj ET`,
    );
    y -= leading;
  };

  const drawRule = (gapBefore = 4, gapAfter = 12) => {
    y -= gapBefore;
    ensureSpace(gapAfter + 4);
    curPage().push(
      `0.820 0.810 0.785 RG 0.75 w ${MARGIN_X} ${y.toFixed(1)} m ${PAGE_W - MARGIN_X} ${y.toFixed(1)} l S`,
    );
    y -= gapAfter;
  };

  const drawWrapped = (
    text: string,
    opts: { x?: number; size?: number; bold?: boolean; color?: [number, number, number]; maxChars?: number; leading?: number } = {},
  ) => {
    const size = opts.size ?? 10.5;
    const x = opts.x ?? MARGIN_X;
    const availW = PAGE_W - MARGIN_X - x;
    const maxChars = opts.maxChars ?? Math.max(30, Math.floor(availW / (size * 0.52)));
    for (const line of wrapText(text, maxChars)) {
      if (!line) {
        y -= (opts.leading ?? size * 1.45) * 0.55;
      } else {
        drawText(line, opts);
      }
    }
  };

  // Masthead
  drawText('COUNSEL OS  |  CLIENT DECISION BRIEF', {
    size: 8.5,
    bold: true,
    color: [0.14, 0.34, 0.25],
    leading: 16,
  });
  drawWrapped(brief.title, { size: 18, bold: true, color: [0.10, 0.11, 0.13], leading: 23 });

  const metaParts: string[] = [];
  if (brief.counterparty) metaParts.push(`Counterparty: ${brief.counterparty}`);
  metaParts.push(`Prepared for: ${brief.audience}`);
  metaParts.push(`Date: ${brief.preparedDate ?? localDateIso()}`);
  drawWrapped(metaParts.join('   |   '), { size: 9.5, color: [0.40, 0.41, 0.44], leading: 14 });
  drawRule(4, 14);

  // Executive Recommendation Box (full thin perimeter, calm warm paper fill — zero colored left bars)
  const recLines = wrapText(brief.dealSummary, 84);
  const boxHeight = 36 + recLines.length * 15;
  ensureSpace(boxHeight + 14);
  const boxBottom = y - boxHeight + 10;
  curPage().push(
    `0.969 0.961 0.941 rg 0.850 0.835 0.805 RG 0.8 w ${MARGIN_X} ${boxBottom.toFixed(1)} ${(PAGE_W - MARGIN_X * 2).toFixed(1)} ${boxHeight.toFixed(1)} re B`,
  );
  y -= 8;
  drawText(`RECOMMENDATION: ${brief.recommendation.toUpperCase()}`, {
    x: MARGIN_X + 14,
    size: 10,
    bold: true,
    color: [0.14, 0.34, 0.25],
    leading: 17,
  });
  for (const rl of recLines) {
    drawText(rl, { x: MARGIN_X + 14, size: 10.5, color: [0.14, 0.15, 0.17], leading: 15 });
  }
  y = boxBottom - 18;

  // Key Commercial Terms
  if (brief.keyCommercialTerms.length > 0) {
    ensureSpace(40);
    drawText('KEY COMMERCIAL TERMS', { size: 9.5, bold: true, color: [0.35, 0.36, 0.39], leading: 16 });
    drawRule(0, 10);
    for (const term of brief.keyCommercialTerms) {
      const valLines = wrapText(term.value, 60);
      ensureSpace(Math.max(1, valLines.length) * 14 + 6);
      const rowTop = y;
      drawText(`${term.label}:`, { size: 10, bold: true, color: [0.14, 0.15, 0.17], leading: 14 });
      y = rowTop;
      for (const vl of valLines) {
        drawText(vl, { x: MARGIN_X + 150, size: 10, color: [0.18, 0.19, 0.21], leading: 14 });
      }
      y -= 4;
    }
    y -= 8;
  }

  // Executive Decisions & Plain-English Risk Summary
  if (brief.decisions.length > 0) {
    ensureSpace(44);
    drawText('KEY DECISIONS & PLAIN-ENGLISH RISK SUMMARY', {
      size: 9.5,
      bold: true,
      color: [0.35, 0.36, 0.39],
      leading: 16,
    });
    drawRule(0, 10);

    for (const [idx, item] of brief.decisions.entries()) {
      ensureSpace(64);
      const impactColor: [number, number, number] =
        item.impact === 'high'
          ? [0.64, 0.19, 0.18]
          : item.impact === 'medium'
            ? [0.58, 0.41, 0.12]
            : [0.14, 0.34, 0.25];
      drawWrapped(`${idx + 1}. ${item.topic}   [${item.impact.toUpperCase()} IMPACT]`, {
        size: 11,
        bold: true,
        color: impactColor,
        leading: 16,
      });
      drawWrapped(`Plain-English Risk: ${item.plainEnglishRisk}`, {
        x: MARGIN_X + 10,
        size: 10,
        color: [0.18, 0.19, 0.21],
        leading: 14.5,
      });
      drawWrapped(`Recommended Position: ${item.ourRecommendation}`, {
        x: MARGIN_X + 10,
        size: 10,
        bold: true,
        color: [0.12, 0.13, 0.15],
        leading: 14.5,
      });
      if (item.fallbackOption) {
        drawWrapped(`Fallback Option: ${item.fallbackOption}`, {
          x: MARGIN_X + 10,
          size: 9.8,
          color: [0.35, 0.36, 0.39],
          leading: 14,
        });
      }
      y -= 8;
    }
  }

  // Next Step
  if (brief.nextStep) {
    ensureSpace(44);
    drawRule(2, 10);
    drawText('NEXT STEP', { size: 9.5, bold: true, color: [0.14, 0.34, 0.25], leading: 15 });
    drawWrapped(brief.nextStep, { size: 10.5, color: [0.12, 0.13, 0.15], leading: 15 });
  }

  // Add running footers to every page
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i++) {
    const footer = `Counsel OS  |  Plain-English Client Decision Brief  |  Page ${i + 1} of ${totalPages}`;
    pages[i]!.push(
      `0.850 0.840 0.820 RG 0.5 w ${MARGIN_X} 42 m ${PAGE_W - MARGIN_X} 42 l S`,
      `BT /F1 8.5 Tf 0.45 0.46 0.48 rg 1 0 0 1 ${MARGIN_X} 28 Tm (${escapePdfLiteral(footer)}) Tj ET`,
    );
  }

  // Assemble PDF 1.4 objects & byte-accurate xref table
  const encoder = new TextEncoder();
  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold
  const pageObjStart = 5;
  const pageObjNums: number[] = [];
  for (let i = 0; i < totalPages; i++) {
    pageObjNums.push(pageObjStart + i * 2);
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>\nendobj\n`,
  );
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

  for (let i = 0; i < totalPages; i++) {
    const pageNum = pageObjStart + i * 2;
    const contentNum = pageNum + 1;
    const stream = pages[i]!.join('\n');
    const streamLen = encoder.encode(stream).byteLength;
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }

  const headerBytes = new Uint8Array([
    ...encoder.encode('%PDF-1.4\n'),
    0x25,
    0xe2,
    0xe3,
    0xcf,
    0xd3,
    0x0a,
  ]);
  const chunks: Uint8Array[] = [headerBytes];
  let offset = chunks[0]!.byteLength;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const bytes = encoder.encode(obj);
    chunks.push(bytes);
    offset += bytes.byteLength;
  }

  const xrefStart = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );
  chunks.push(encoder.encode(xrefLines.join('')));

  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const pdf = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    pdf.set(c, pos);
    pos += c.byteLength;
  }
  return pdf;
}
