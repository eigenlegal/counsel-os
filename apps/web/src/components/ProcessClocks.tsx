import React from 'react';
import { Clock as ClockIcon } from 'lucide-react';
import type { ProcessClockView, ProcessFindingView, ProcessItemDecisionView } from '../useProcessRunner';
import { DecisionControls, type ItemDecisionInput } from './DecisionControls';
import { citationsForClock, clockDateState, type ClockDateState } from './processView';
import { SourceQuotes } from './SourceQuotes';
import { Badge, Card } from './ui/primitives';

const STATE_BADGE: Record<ClockDateState, { label: string; tone: 'warning' | 'local' | 'danger' | 'neutral' }> = {
  unconfirmed: { label: 'Confirm this date', tone: 'warning' },
  confirmed: { label: 'Date confirmed', tone: 'local' },
  corrected: { label: 'Date corrected', tone: 'local' },
  rejected: { label: 'Date rejected', tone: 'danger' },
  replaced: { label: 'Replaced by a later run', tone: 'neutral' },
  computed: { label: 'Computed', tone: 'neutral' },
};

/** Live deadlines of a run. A date from document text stays unconfirmed until an Actor decides it. */
export function ProcessClocks({
  clocks,
  findings,
  decisions,
  disabled,
  onDecide,
  onOpenSource,
}: {
  clocks: readonly ProcessClockView[];
  findings: readonly ProcessFindingView[];
  decisions: readonly ProcessItemDecisionView[];
  disabled: boolean;
  onDecide: (clock: ProcessClockView, input: ItemDecisionInput) => Promise<string | null>;
  onOpenSource: (relPath: string) => void;
}) {
  const unconfirmed = clocks.filter(c => clockDateState(c) === 'unconfirmed').length;
  return (
    <Card className="process-matrix-card" data-testid="process-clocks">
      <div className="process-decision-row">
        <div className="process-section-kicker">Deadlines ({clocks.length})</div>
        <Badge tone={unconfirmed > 0 ? 'warning' : 'local'}>
          {unconfirmed > 0 ? `${unconfirmed} to confirm` : 'All dates decided'}
        </Badge>
      </div>
      <p className="process-finding-summary">
        The run computed these deadlines from dates in your documents. Compare each date with its source before you use
        it. Approval of the run does not confirm a date.
      </p>
      <div className="process-findings-list">
        {[...clocks]
          .sort((a, b) => a.computedDeadline.localeCompare(b.computedDeadline))
          .map(clock => {
            const state = clockDateState(clock);
            const extracted = clock.metadata?.['extractedDeadline'];
            const quotes = citationsForClock(clock, findings);
            return (
              <div key={clock.id} className="process-finding-card" data-testid="process-clock" data-state={state}>
                <div className="process-finding-title-group">
                  <ClockIcon size={14} aria-hidden="true" />
                  <strong className="process-clock-date">{clock.computedDeadline}</strong>
                  <Badge tone={STATE_BADGE[state].tone}>{STATE_BADGE[state].label}</Badge>
                  {state === 'unconfirmed' && clock.metadata?.['dateAmbiguous'] === true && (
                    <Badge tone="warning">Ambiguous date</Badge>
                  )}
                  <Badge tone={clock.consequenceSeverity === 'fatal' ? 'danger' : 'neutral'}>
                    {clock.consequenceSeverity.replaceAll('_', ' ')}
                  </Badge>
                  {state === 'corrected' && <span className="muted">Extracted as {String(extracted)}</span>}
                </div>
                <p className="process-finding-summary">{clock.triggerEvent}</p>
                {state === 'unconfirmed' &&
                  clock.metadata?.['dateAmbiguous'] === true &&
                  typeof clock.metadata?.['dateAmbiguityWarning'] === 'string' && (
                    <p className="process-finding-summary" role="alert">
                      {clock.metadata['dateAmbiguityWarning']}
                    </p>
                  )}
                {quotes.length > 0 && <SourceQuotes citations={quotes} onOpenSource={onOpenSource} />}
                {state !== 'replaced' && (
                  <DecisionControls
                    key={clock.computedDeadline}
                    kind="clock"
                    subject={`${clock.triggerEvent} (${clock.computedDeadline})`}
                    decision={decisions.find(d => d.targetKind === 'clock' && d.targetId === clock.id) ?? null}
                    initialValue={clock.computedDeadline}
                    disabled={disabled}
                    onDecide={input => onDecide(clock, input)}
                  />
                )}
              </div>
            );
          })}
      </div>
    </Card>
  );
}
