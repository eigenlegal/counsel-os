import React, { useEffect, useRef } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ExternalLink } from './ExternalLink';

/**
 * Renders safe, sanitized GFM Markdown (headings, lists, tables, blockquotes, links)
 * without allowing raw HTML, so legal summaries and clause comparison tables read
 * cleanly like a memorandum instead of raw `**` and `|---|` syntax (H7).
 */
export function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="md-prose">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => <ExternalLink href={href}>{children}</ExternalLink>,
        }}
      >
        {content}
      </Markdown>
    </div>
  );
}

type RedlineSegment =
  | { kind: 'text'; value: string; rawStart: number; rawEnd: number; contentStart: number; contentEnd: number }
  | { kind: 'ins'; value: string; rawStart: number; rawEnd: number; contentStart: number; contentEnd: number }
  | { kind: 'del'; value: string; rawStart: number; rawEnd: number; contentStart: number; contentEnd: number }
  | { kind: 'comment'; value: string; rawStart: number; rawEnd: number; contentStart: number; contentEnd: number };

const REDLINE_TOKEN_RE = /(\{\+\+[\s\S]*?\+\+\}|\{--[\s\S]*?--\}|\{>>[\s\S]*?<<\})/g;

export function parseRedlineSegments(raw: string): RedlineSegment[] {
  const out: RedlineSegment[] = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(REDLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out.push({
        kind: 'text',
        value: raw.slice(lastIndex, idx),
        rawStart: lastIndex,
        rawEnd: idx,
        contentStart: lastIndex,
        contentEnd: idx,
      });
    }
    const token = match[0]!;
    const rawEnd = idx + token.length;
    if (token.startsWith('{++')) {
      out.push({
        kind: 'ins',
        value: token.slice(3, -3),
        rawStart: idx,
        rawEnd,
        contentStart: idx + 3,
        contentEnd: rawEnd - 3,
      });
    } else if (token.startsWith('{--')) {
      out.push({
        kind: 'del',
        value: token.slice(3, -3),
        rawStart: idx,
        rawEnd,
        contentStart: idx + 3,
        contentEnd: rawEnd - 3,
      });
    } else if (token.startsWith('{>>')) {
      out.push({
        kind: 'comment',
        value: token.slice(3, -3),
        rawStart: idx,
        rawEnd,
        contentStart: idx + 3,
        contentEnd: rawEnd - 3,
      });
    }
    lastIndex = rawEnd;
  }
  if (lastIndex < raw.length) {
    out.push({
      kind: 'text',
      value: raw.slice(lastIndex),
      rawStart: lastIndex,
      rawEnd: raw.length,
      contentStart: lastIndex,
      contentEnd: raw.length,
    });
  }
  return out;
}

function searchNormalizedWithMap(
  chars: readonly string[],
  rawIdxMap: readonly number[],
  normQuote: string,
  textLen: number,
): { start: number; end: number } | null {
  const normChars: string[] = [];
  const normMap: number[] = [];
  let inWs = true;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (/\s/.test(ch)) {
      if (!inWs) {
        normChars.push(' ');
        normMap.push(rawIdxMap[i]!);
        inWs = true;
      }
    } else {
      normChars.push(ch);
      normMap.push(rawIdxMap[i]!);
      inWs = false;
    }
  }
  if (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
    normChars.pop();
    normMap.pop();
  }
  const normText = normChars.join('');
  const normIdx = normText.indexOf(normQuote);
  if (normIdx === -1) return null;
  const start = normMap[normIdx] ?? 0;
  const endCharIdx = normMap[normIdx + normQuote.length - 1];
  const end = endCharIdx !== undefined ? endCharIdx + 1 : start + normQuote.length;
  return { start, end: Math.min(textLen, end) };
}

/**
 * Finds the character range `[start, end)` of `quote` inside `text`, trying:
 * 1. Exact substring match,
 * 2. Whitespace-normalized match (handles line-wrapped PDF/DOCX quotes),
 * 3. Accept-all tracked-change projection (`{++...++}` kept, `{--...--}` and `{>>...<<}` omitted)
 *    so quotes verified against accept-all DOCX text still highlight across tracked changes in Studio.
 */
export function findQuoteRangeInPreview(
  text: string,
  quote: string | null | undefined,
): { start: number; end: number } | null {
  const trimmed = quote?.trim();
  if (!trimmed || trimmed.length < 3 || !text) return null;

  const exactIdx = text.indexOf(trimmed);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + trimmed.length };
  }

  const normQuote = trimmed.replace(/\s+/g, ' ').trim();

  // Pass 2: whitespace-normalized fallback over raw preview text
  const rawChars: string[] = [];
  const rawMap: number[] = [];
  for (let i = 0; i < text.length; i++) {
    rawChars.push(text[i]!);
    rawMap.push(i);
  }
  const rawMatch = searchNormalizedWithMap(rawChars, rawMap, normQuote, text.length);
  if (rawMatch) return rawMatch;

  // Pass 3: accept-all tracked-change projection (maps back to raw preview indices)
  const segments = parseRedlineSegments(text);
  const hasRedlineMarkup = segments.some(s => s.kind !== 'text');
  if (!hasRedlineMarkup) return null;

  const acceptedChars: string[] = [];
  const acceptedMap: number[] = [];
  for (const seg of segments) {
    if (seg.kind === 'del' || seg.kind === 'comment') continue;
    for (let i = 0; i < seg.value.length; i++) {
      acceptedChars.push(seg.value[i]!);
      acceptedMap.push(seg.contentStart + i);
    }
  }
  return searchNormalizedWithMap(acceptedChars, acceptedMap, normQuote, text.length);
}

function renderSegmentNode(
  kind: RedlineSegment['kind'],
  value: string,
  key: string,
): React.ReactNode {
  if (!value) return null;
  if (kind === 'ins') {
    return (
      <ins key={key} className="redline-ins">
        {value}
      </ins>
    );
  }
  if (kind === 'del') {
    return (
      <del key={key} className="redline-del">
        {value}
      </del>
    );
  }
  if (kind === 'comment') {
    return (
      <span key={key} className="redline-comment">
        Comment: {value}
      </span>
    );
  }
  return <React.Fragment key={key}>{value}</React.Fragment>;
}

/**
 * Renders extracted Word/PDF/text document content in Document Studio, visualizing native
 * tracked insertions (`{++...++}`), deletions (`{--...--}`), margin comments (`{>>...<<}`),
 * and optional highlighted verbatim source quotes jumped from Tabular Review cells.
 */
export function RedlinePreview({
  text,
  highlightQuote,
  highlightNonce = 0,
}: {
  text: string;
  highlightQuote?: string | null;
  highlightNonce?: number;
}) {
  const highlightRef = useRef<HTMLElement | null>(null);
  const range = React.useMemo(
    () => findQuoteRangeInPreview(text, highlightQuote),
    [text, highlightQuote],
  );

  useEffect(() => {
    if (range && highlightRef.current) {
      highlightRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [range, highlightNonce]);

  const partitioned = React.useMemo(() => {
    const segs = parseRedlineSegments(text);
    if (!range) {
      return { before: segs.map(s => ({ kind: s.kind, value: s.value })), match: null, after: null };
    }
    const before: Array<{ kind: RedlineSegment['kind']; value: string }> = [];
    const match: Array<{ kind: RedlineSegment['kind']; value: string }> = [];
    const after: Array<{ kind: RedlineSegment['kind']; value: string }> = [];

    for (const seg of segs) {
      if (seg.rawEnd <= range.start) {
        before.push({ kind: seg.kind, value: seg.value });
      } else if (seg.rawStart >= range.end) {
        after.push({ kind: seg.kind, value: seg.value });
      } else if (seg.kind === 'del' || seg.kind === 'comment') {
        match.push({ kind: seg.kind, value: seg.value });
      } else {
        // Segment is 'text' or 'ins' and overlaps [range.start, range.end)
        const overlapStart = Math.max(seg.contentStart, range.start);
        const overlapEnd = Math.min(seg.contentEnd, range.end);
        if (overlapStart > seg.contentStart) {
          before.push({ kind: seg.kind, value: seg.value.slice(0, overlapStart - seg.contentStart) });
        }
        if (overlapEnd > overlapStart) {
          match.push({
            kind: seg.kind,
            value: seg.value.slice(overlapStart - seg.contentStart, overlapEnd - seg.contentStart),
          });
        }
        if (overlapEnd < seg.contentEnd) {
          after.push({ kind: seg.kind, value: seg.value.slice(overlapEnd - seg.contentStart) });
        }
      }
    }
    return { before, match, after };
  }, [text, range]);

  return (
    <div className="doc-preview">
      {partitioned.before.map((s, idx) => renderSegmentNode(s.kind, s.value, `b-${idx}`))}
      {partitioned.match && partitioned.match.length > 0 && (
        <mark ref={highlightRef} className="studio-quote-highlight">
          {partitioned.match.map((s, idx) => renderSegmentNode(s.kind, s.value, `m-${idx}`))}
        </mark>
      )}
      {partitioned.after?.map((s, idx) => renderSegmentNode(s.kind, s.value, `a-${idx}`))}
    </div>
  );
}
