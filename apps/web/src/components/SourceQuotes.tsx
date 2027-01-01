import React, { useState } from 'react';
import { CITATION_CONTEXT_CHARS } from '@counsel-os/contracts/process-coverage';
import { ChevronDown, ExternalLink, FileText } from 'lucide-react';
import type { ProofGapCitationView } from '../useProcessRunner';
import { claimLabel } from './processView';
import { Button, cx } from './ui/primitives';

/** Verbatim quotes. Each one opens to show the source text around it. */
export function SourceQuotes({
  citations,
  onOpenSource,
}: {
  citations: readonly ProofGapCitationView[];
  onOpenSource: (relPath: string) => void;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <ul className="process-quotes">
      {citations.map(c => {
        const key = `${c.factId}:${c.claim ?? ''}:${c.quote}`;
        const open = openKey === key;
        return (
          <li key={key} className="process-quote">
            <button
              type="button"
              className="process-quote-trigger"
              aria-expanded={open}
              onClick={() => setOpenKey(open ? null : key)}
            >
              <span className="process-quote-text">“{c.quote}”</span>
              <span className="process-quote-file">
                <FileText size={12} aria-hidden="true" />
                {c.label}
                <ChevronDown size={13} className={cx('process-quote-chevron', open && 'is-open')} aria-hidden="true" />
              </span>
            </button>
            {open && (
              <div className="process-quote-context" data-testid="quote-context">
                <p>
                  {c.before.length >= CITATION_CONTEXT_CHARS && '…'}
                  {c.before}
                  <mark>{c.quote}</mark>
                  {c.after}
                  {c.after.length >= CITATION_CONTEXT_CHARS && '…'}
                </p>
                <div className="process-decision-row">
                  {c.claim && <span className="muted">Supports: {claimLabel(c.claim)}</span>}
                  {c.location && <span className="muted">{c.location}</span>}
                  <Button size="sm" variant="ghost" onClick={() => onOpenSource(c.sourceUri)}>
                    <ExternalLink size={12} />
                    Open File
                  </Button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
