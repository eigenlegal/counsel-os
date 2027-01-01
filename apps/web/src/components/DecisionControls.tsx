import React, { useState } from 'react';
import { CheckCircle2, Edit3, XCircle } from 'lucide-react';
import type { ProcessItemDecisionView } from '../useProcessRunner';
import { DISENGAGEMENT_CATEGORY_OPTIONS } from './disengagementCategories';
import { Badge, Button, SelectField } from './ui/primitives';

export interface ItemDecisionInput {
  decision: 'approve' | 'edit' | 'reject';
  value?: string;
  disengagementCategory?: string;
  rationale?: string;
}

const OUTCOME_BADGE: Record<string, { label: string; tone: 'local' | 'warning' | 'danger' }> = {
  accepted_as_is: { label: 'Approved', tone: 'local' },
  edited: { label: 'Edited', tone: 'warning' },
  rejected: { label: 'Rejected', tone: 'danger' },
};

const DEFAULT_CATEGORY = 'factual_error';

/**
 * Approve, Edit, and Reject for one finding or one Clock. Approve and Reject take one click.
 * "Change" opens the controls again, so a wrong click is not final.
 */
export function DecisionControls({
  subject,
  kind,
  decision,
  initialValue,
  approveBlockedReason,
  disabled,
  onDecide,
}: {
  subject: string;
  kind: 'finding' | 'clock';
  decision: ProcessItemDecisionView | null;
  initialValue: string;
  approveBlockedReason?: string;
  disabled: boolean;
  /** Resolves to null when the decision was recorded, or to the error text. */
  onDecide: (input: ItemDecisionInput) => Promise<string | null>;
}) {
  const [changing, setChanging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initialValue);
  const [category, setCategory] = useState(DEFAULT_CATEGORY);
  const [rationale, setRationale] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function decide(kindOfDecision: ItemDecisionInput['decision']) {
    const failure = await onDecide({
      decision: kindOfDecision,
      ...(kindOfDecision === 'edit' ? { value } : {}),
      ...(kindOfDecision !== 'approve' ? { disengagementCategory: category } : {}),
      ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
    });
    setError(failure);
    if (failure) return;
    setChanging(false);
    setEditing(false);
  }

  if (decision && !changing) {
    const badge = OUTCOME_BADGE[decision.outcome] ?? { label: decision.outcome, tone: 'warning' as const };
    const categoryLabel = DISENGAGEMENT_CATEGORY_OPTIONS.find(o => o.value === decision.disengagementCategory)?.label;
    return (
      <div className="process-decision" data-testid="item-decision">
        <div className="process-decision-row">
          <Badge tone={badge.tone}>{badge.label}</Badge>
          {categoryLabel && <span className="muted">{categoryLabel}</span>}
          {decision.rationale && <span className="muted">“{decision.rationale}”</span>}
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            aria-label={`Change decision: ${subject}`}
            onClick={() => {
              setCategory(decision.disengagementCategory ?? DEFAULT_CATEGORY);
              setRationale(decision.rationale ?? '');
              setValue(decision.editedSummary ?? initialValue);
              setChanging(true);
            }}
          >
            Change
          </Button>
        </div>
        {decision.editedSummary && <p className="process-decision-note">{decision.editedSummary}</p>}
      </div>
    );
  }

  const editLabel = kind === 'clock' ? 'Correct Date' : 'Edit';
  const showReason = editing || changing;
  return (
    <div className="process-decision">
      <div className="process-decision-row">
        <Button
          size="sm"
          variant="primary"
          disabled={disabled || Boolean(approveBlockedReason)}
          aria-label={`${kind === 'clock' ? 'Confirm date' : 'Approve'}: ${subject}`}
          onClick={() => void decide('approve')}
        >
          <CheckCircle2 size={13} />
          {kind === 'clock' ? 'Confirm Date' : 'Approve'}
        </Button>
        <Button
          size="sm"
          disabled={disabled}
          aria-expanded={editing}
          aria-label={`${editLabel}: ${subject}`}
          onClick={() => setEditing(e => !e)}
        >
          <Edit3 size={13} />
          {editing ? 'Cancel Edit' : editLabel}
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={disabled}
          aria-label={`Reject: ${subject}`}
          onClick={() => void decide('reject')}
        >
          <XCircle size={13} />
          Reject
        </Button>
        {changing && (
          <Button size="sm" variant="ghost" onClick={() => setChanging(false)}>
            Keep Decision
          </Button>
        )}
        {approveBlockedReason && <span className="muted process-decision-hint">{approveBlockedReason}</span>}
      </div>
      {error && (
        <div className="process-decision-error" role="alert">
          Not recorded. {error}
        </div>
      )}
      {editing &&
        (kind === 'clock' ? (
          <input
            type="date"
            className="ui-input process-date-input"
            aria-label={`Correct date: ${subject}`}
            value={value}
            onChange={e => setValue(e.target.value)}
          />
        ) : (
          <textarea
            className="ui-textarea"
            rows={4}
            maxLength={2000}
            aria-label={`Your assessment: ${subject}`}
            value={value}
            onChange={e => setValue(e.target.value)}
          />
        ))}
      {showReason && (
        <div className="process-gate-controls-row">
          <SelectField
            aria-label={`Disengagement category: ${subject}`}
            value={category}
            onValueChange={setCategory}
            options={DISENGAGEMENT_CATEGORY_OPTIONS}
          />
          <input
            className="ui-input process-grow"
            aria-label={`Reason: ${subject}`}
            placeholder="Optional reason for the Disengagement Ledger…"
            maxLength={4000}
            value={rationale}
            onChange={e => setRationale(e.target.value)}
          />
          {editing && (
            <Button
              size="sm"
              variant="primary"
              disabled={disabled || !value.trim() || value.trim() === initialValue.trim()}
              onClick={() => void decide('edit')}
            >
              Save Edit
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
