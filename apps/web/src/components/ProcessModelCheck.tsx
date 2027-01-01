import React from 'react';
import { AlertTriangle, Cloud, Laptop, RefreshCw } from 'lucide-react';
import type { ProcessPreflightView } from '../useProcessRunner';
import { describePreflight } from './processView';
import { Badge, Button, SelectField } from './ui/primitives';

const AUTO = '__auto__';

const LOCALITY_BADGE: Record<string, { label: string; tone: 'local' | 'enterprise' | 'neutral' }> = {
  local_only: { label: 'Local Only', tone: 'local' },
  enterprise_only: { label: 'Enterprise Cloud Only', tone: 'enterprise' },
  standard: { label: 'Any Model Permitted', tone: 'neutral' },
};

/** Shows which model will read the matter, and which models the privacy policy blocks, before a run. */
export function ProcessModelCheck({
  preflight,
  checking,
  error,
  providerId,
  onProviderChange,
  onCheckAgain,
  onOpenModelSettings,
}: {
  preflight: ProcessPreflightView | null;
  checking: boolean;
  error: string | null;
  providerId: string | null;
  onProviderChange: (providerId: string | null) => void;
  onCheckAgain: () => void;
  onOpenModelSettings: () => void;
}) {
  if (error) {
    return (
      <div className="process-model-check is-warning" role="status">
        <AlertTriangle size={15} aria-hidden="true" />
        <div className="process-grow">
          <strong>The model check failed</strong>
          <div className="muted">{error}</div>
        </div>
        <Button size="sm" onClick={onCheckAgain}>
          Check Again
        </Button>
      </div>
    );
  }
  if (!preflight) return <div className="process-model-check muted">Checking which model can read this matter…</div>;

  const notice = describePreflight(preflight);
  const blocked = preflight.providers.filter(p => !p.allowed);
  const policy = LOCALITY_BADGE[preflight.effectiveLocality] ?? LOCALITY_BADGE['standard']!;
  const Icon = notice.tone === 'warning' ? AlertTriangle : preflight.selected?.locality === 'local' ? Laptop : Cloud;
  return (
    <div
      className={`process-model-check ${notice.tone === 'warning' ? 'is-warning' : ''}`}
      data-testid="model-check"
      role="status"
    >
      <Icon size={15} aria-hidden="true" />
      <div className="process-grow">
        <div className="process-decision-row">
          <strong>{notice.title}</strong>
          <Badge tone={policy.tone}>{policy.label}</Badge>
        </div>
        <div className="muted">{notice.detail}</div>
        {blocked.length > 0 && (
          <div className="process-blocked-models" data-testid="blocked-models">
            <strong>Blocked for this matter:</strong> {blocked.map(p => p.id).join(', ')}. {blocked[0]!.blockedReason}
          </div>
        )}
      </div>
      <div className="process-model-actions">
        {preflight.providers.length > 0 && (
          <SelectField
            aria-label="Model that reads the documents"
            value={providerId ?? AUTO}
            onValueChange={v => onProviderChange(v === AUTO ? null : v)}
            options={[
              { value: AUTO, label: 'Automatic' },
              ...preflight.providers.map(p => ({
                value: p.id,
                label: `${p.id} (${p.locality === 'local' ? 'Local' : 'Cloud'}${p.allowed ? '' : ' · Blocked'})`,
                disabled: !p.allowed,
              })),
            ]}
          />
        )}
        {notice.needsSetup && (
          <Button size="sm" variant="primary" onClick={onOpenModelSettings}>
            Set Up a Model
          </Button>
        )}
        {notice.tone === 'warning' && (
          <Button size="sm" onClick={onCheckAgain} disabled={checking}>
            <RefreshCw size={13} className={checking ? 'spin' : undefined} />
            Check Again
          </Button>
        )}
      </div>
    </div>
  );
}
