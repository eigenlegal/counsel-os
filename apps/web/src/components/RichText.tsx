import React from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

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
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer" className="ui-ext-link">
              {children}
            </a>
          ),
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
 * Renders extracted Word document text in Document Studio, visualizing native
 * tracked insertions (`{++...++}`), deletions (`{--...--}`), and margin comments
 * (`{>>...<<}`) with real editorial markup instead of raw brace syntax.
 */
export function RedlinePreview({ text }: { text: string }) {
  const segments = React.useMemo(() => parseRedlineSegments(text), [text]);
  return (
    <div className="doc-preview">
      {segments.map((seg, idx) => {
        if (seg.kind === 'ins') {
          return (
            <ins key={idx} className="redline-ins">
              {seg.value}
            </ins>
          );
        }
        if (seg.kind === 'del') {
          return (
            <del key={idx} className="redline-del">
              {seg.value}
            </del>
          );
        }
        if (seg.kind === 'comment') {
          return (
            <span key={idx} className="redline-comment">
              Comment: {seg.value}
            </span>
          );
        }
        return <React.Fragment key={idx}>{seg.value}</React.Fragment>;
      })}
    </div>
  );
}
