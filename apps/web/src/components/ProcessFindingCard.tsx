import React, { useState } from 'react';
import type { ProcessFindingView, ProcessItemDecisionView } from '../useProcessRunner';
import { DecisionControls, type ItemDecisionInput } from './DecisionControls';
import { didNotRun, findingStatusBadges } from './processView';
import { SourceQuotes } from './SourceQuotes';
import { Badge, Button } from './ui/primitives';

const MAX_SOURCE_CHIPS = 6;
const EXCERPT_CHARS = 600;

function severityTone(severity: string): 'danger' | 'warning' | 'neutral' {
  if (severity === 'critical' || severity === 'high') return 'danger';
  return severity === 'medium' ? 'warning' : 'neutral';
}

export function ProcessFindingCard({
  finding,
  decision,
  disabled,
  onDecide,
  onOpenSource,
}: {
  finding: ProcessFindingView;
  decision: ProcessItemDecisionView | null;
  disabled: boolean;
  onDecide: (input: ItemDecisionInput) => Promise<string | null>;
  onOpenSource: (relPath: string) => void;
}) {
  const [openFactId, setOpenFactId] = useState<string | null>(null);
  const citations = finding.citations ?? [];
  // One file can give more than one Fact, for example its text and its Word revisions.
  const sources = (finding.facts ?? []).filter(
    (f, i, all) => f.sourceUri.startsWith('matters/') && all.findIndex(o => o.sourceUri === f.sourceUri) === i,
  );
  const openFact = sources.find(f => f.id === openFactId);
  const norms = finding.norms ?? [];

  return (
    <div className="process-finding-card" data-testid="process-finding" data-verifier={finding.verifierId}>
      <div className="process-finding-top">
        <div className="process-finding-title-group">
          {findingStatusBadges(finding).map(b => (
            <Badge key={b.label} tone={b.tone}>
              {b.label}
            </Badge>
          ))}
          <Badge tone={severityTone(finding.severity)}>{finding.severity}</Badge>
          {finding.blocking && finding.status === 'fail' && <Badge tone="danger">Blocking</Badge>}
          <strong style={{ fontSize: 14 }}>{finding.title}</strong>
        </div>
        <span className="muted" style={{ fontSize: 11.5 }}>
          Receipt <code>{finding.provenanceReceiptHash.slice(0, 10)}</code>
        </span>
      </div>

      <p className="process-finding-summary">{finding.summary}</p>

      {citations.length > 0 && (
        <div>
          <div className="process-cite-label">Verbatim quotes ({citations.length})</div>
          <SourceQuotes citations={citations} onOpenSource={onOpenSource} />
        </div>
      )}

      <div className="process-citations-grid">
        <div>
          <div className="process-cite-label">Governing norms</div>
          <div className="process-cite-chips">
            {norms.length > 0
              ? norms.map(n => (
                  <Badge key={n.id} tone="enterprise" title={n.title ?? n.citation}>
                    {n.citation} · {n.jurisdiction}
                  </Badge>
                ))
              : finding.normIds.map(id => <Badge key={id}>{id}</Badge>)}
            {finding.normIds.length === 0 && <span className="muted">None</span>}
          </div>
        </div>
        {citations.length === 0 && sources.length > 0 && (
          <div>
            <div className="process-cite-label">Files checked (no quote)</div>
            <div className="process-cite-chips">
              {sources.slice(0, MAX_SOURCE_CHIPS).map(f => (
                <Button
                  key={f.id}
                  size="sm"
                  variant="ghost"
                  aria-expanded={openFactId === f.id}
                  onClick={() => setOpenFactId(openFactId === f.id ? null : f.id)}
                >
                  {f.sourceUri.split('/').pop()}
                </Button>
              ))}
              {sources.length > MAX_SOURCE_CHIPS && (
                <span className="muted">+{sources.length - MAX_SOURCE_CHIPS} more</span>
              )}
            </div>
          </div>
        )}
        {finding.remediationActs.length > 0 && (
          <div>
            <div className="process-cite-label">Remediation acts</div>
            <div className="process-cite-chips">
              {finding.remediationActs.map(act => (
                <Badge
                  key={act.actId}
                  tone={act.status === 'executed' ? 'local' : act.status === 'rejected' ? 'danger' : 'warning'}
                >
                  {act.title ?? act.kind} ({act.status.replaceAll('_', ' ')})
                </Badge>
              ))}
            </div>
          </div>
        )}
      </div>

      {openFact && (
        <div className="process-quote-context">
          <p>
            {openFact.content.slice(0, EXCERPT_CHARS)}
            {openFact.content.length > EXCERPT_CHARS ? '…' : ''}
          </p>
          <div className="process-decision-row">
            <span className="muted">Start of the file. This is not a citation for the finding.</span>
            <Button size="sm" variant="ghost" onClick={() => onOpenSource(openFact.sourceUri)}>
              Open File
            </Button>
          </div>
        </div>
      )}

      <DecisionControls
        kind="finding"
        subject={finding.title}
        decision={decision}
        initialValue={finding.summary}
        approveBlockedReason={
          didNotRun(finding)
            ? 'There is no result to approve. Use Edit to record your own assessment, or run again.'
            : undefined
        }
        disabled={disabled}
        onDecide={onDecide}
      />
    </div>
  );
}
