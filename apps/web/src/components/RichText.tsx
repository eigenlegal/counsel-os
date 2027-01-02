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
  | { kind: 'text'; value: string }
  | { kind: 'ins'; value: string }
  | { kind: 'del'; value: string }
  | { kind: 'comment'; value: string };

const REDLINE_TOKEN_RE = /(\{\+\+[\s\S]*?\+\+\}|\{--[\s\S]*?--\}|\{>>[\s\S]*?<<\})/g;

export function parseRedlineSegments(raw: string): RedlineSegment[] {
  const out: RedlineSegment[] = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(REDLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out.push({ kind: 'text', value: raw.slice(lastIndex, idx) });
    }
    const token = match[0]!;
    if (token.startsWith('{++')) {
      out.push({ kind: 'ins', value: token.slice(3, -3) });
    } else if (token.startsWith('{--')) {
      out.push({ kind: 'del', value: token.slice(3, -3) });
    } else if (token.startsWith('{>>')) {
      out.push({ kind: 'comment', value: token.slice(3, -3) });
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < raw.length) {
    out.push({ kind: 'text', value: raw.slice(lastIndex) });
  }
  return out;
}

/**
 * Finds the character range `[start, end)` of `quote` inside `text`, trying exact match first
 * and falling back to whitespace-normalized match so line-wrapped PDF/DOCX quotes still highlight.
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

  // Whitespace-normalized fallback with index map back into `text`
  const normChars: string[] = [];
  const normMap: number[] = [];
  let inWs = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (!inWs) {
        normChars.push(' ');
        normMap.push(i);
        inWs = true;
      }
    } else {
      normChars.push(ch);
      normMap.push(i);
      inWs = false;
    }
  }
  if (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
    normChars.pop();
    normMap.pop();
  }
  const normText = normChars.join('');
  const normQuote = trimmed.replace(/\s+/g, ' ').trim();
  const normIdx = normText.indexOf(normQuote);
  if (normIdx === -1) return null;
  const start = normMap[normIdx] ?? 0;
  const endCharIdx = normMap[normIdx + normQuote.length - 1];
  const end = endCharIdx !== undefined ? endCharIdx + 1 : start + normQuote.length;
  return { start, end: Math.min(text.length, end) };
}

function renderSegments(segments: RedlineSegment[], keyPrefix: string): React.ReactNode {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (seg.kind === 'ins') {
      return (
        <ins key={key} className="redline-ins">
          {seg.value}
        </ins>
      );
    }
    if (seg.kind === 'del') {
      return (
        <del key={key} className="redline-del">
          {seg.value}
        </del>
      );
    }
    if (seg.kind === 'comment') {
      return (
        <span key={key} className="redline-comment">
          Comment: {seg.value}
        </span>
      );
    }
    return <React.Fragment key={key}>{seg.value}</React.Fragment>;
  });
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

  const segments = React.useMemo(() => {
    if (!range) {
      return {
        before: parseRedlineSegments(text),
        match: null as RedlineSegment[] | null,
        after: null as RedlineSegment[] | null,
      };
    }
    return {
      before: parseRedlineSegments(text.slice(0, range.start)),
      match: parseRedlineSegments(text.slice(range.start, range.end)),
      after: parseRedlineSegments(text.slice(range.end)),
    };
  }, [text, range]);

  return (
    <div className="doc-preview">
      {renderSegments(segments.before, 'b')}
      {segments.match && (
        <mark ref={highlightRef} className="studio-quote-highlight">
          {renderSegments(segments.match, 'm')}
        </mark>
      )}
      {segments.after && renderSegments(segments.after, 'a')}
    </div>
  );
}
