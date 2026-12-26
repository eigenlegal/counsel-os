import React from 'react';
import {
  AlertCircle,
  Brackets,
  CheckCircle2,
  GitCompareArrows,
  Scale,
  Sparkles,
} from 'lucide-react';
import type { InlineCardKind } from '@counsel-os/contracts';
import { Badge, Button, Disclosure } from './ui/primitives';

export interface InlineCardProps {
  cardKind: InlineCardKind;
  title: string;
  summary: string;
  data: Record<string, unknown>;
  onPreviewPath?: (path: string) => void;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Calm, full-perimeter editorial cards rendered inline inside the chat stream
 * when Counsel OS's deterministic analyzers run (round convergence, bracket scan,
 * markup restraint, closed-loop learning). Deliberately avoids colored left borders.
 */
export function InlineLegalCard({ cardKind, title, summary, data, onPreviewPath }: InlineCardProps) {
  if (cardKind === 'round_convergence') {
    const conv = data['convergence'] as
      | {
          status?: string;
          accepted?: number;
          reverted?: number;
          modified?: number;
          newInserts?: number;
          findings?: Array<{ classification: string; section: string; detail: string }>;
        }
      | null
      | undefined;
    const docs = (Array.isArray(data['docs']) ? data['docs'] : []) as Array<{
      path: string;
      name: string;
      role: string;
      bracketCount: number;
      editedInWord: boolean;
    }>;
    const lockedBase = asString(data['recommendedBasePath']);
    const status = conv?.status ?? 'initial';
    const badgeTone =
      status === 'converging' ? 'local' : status === 'diverging' ? 'danger' : status === 'mixed' ? 'warning' : 'neutral';

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <GitCompareArrows size={15} />
            {title}
          </span>
          <Badge tone={badgeTone}>
            {status === 'initial' ? `${docs.length} ${docs.length === 1 ? 'file' : 'files'}` : status}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>

          {conv && (
            <div className="inline-stat-row">
              <span className="inline-stat">
                <strong>{asNumber(conv.accepted)}</strong> accepted
              </span>
              <span className="inline-stat">
                <strong>{asNumber(conv.modified)}</strong> modified
              </span>
              <span className="inline-stat">
                <strong>{asNumber(conv.reverted)}</strong> reverted
              </span>
              <span className="inline-stat">
                <strong>{asNumber(conv.newInserts)}</strong> new
              </span>
            </div>
          )}

          {lockedBase && (
            <div className="muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span>
                Locked redline base: <strong>{lockedBase.split('/').pop()}</strong>
              </span>
              {onPreviewPath && (
                <Button size="sm" variant="ghost" onClick={() => onPreviewPath(lockedBase)}>
                  Preview Base
                </Button>
              )}
            </div>
          )}

          {conv?.findings && conv.findings.length > 0 && (
            <Disclosure title={`Inspect ${conv.findings.length} round-over-round changes`}>
              <ul className="inline-detail-list">
                {conv.findings.slice(0, 12).map((f, idx) => (
                  <li key={idx}>
                    <Badge
                      tone={
                        f.classification === 'ACCEPTED'
                          ? 'local'
                          : f.classification === 'REVERTED' || f.classification === 'NEW'
                            ? 'danger'
                            : 'warning'
                      }
                    >
                      {f.classification.toLowerCase()}
                    </Badge>
                    <span>
                      {f.section ? <strong>{f.section}: </strong> : null}
                      {f.detail}
                    </span>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'brackets') {
    const count = asNumber(data['count']);
    const path = asString(data['path']);
    const items = (Array.isArray(data['items']) ? data['items'] : []) as Array<{
      text: string;
      section: string;
      context: string;
    }>;

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Brackets size={15} />
            {title}
          </span>
          <Badge tone={count === 0 ? 'local' : 'warning'}>
            {count === 0 ? 'Clear' : `${count} open`}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>
          {items.length > 0 && (
            <ul className="inline-detail-list">
              {items.slice(0, 8).map((item, idx) => (
                <li key={idx}>
                  <code className="inline-bracket-chip">{item.text}</code>
                  <span className="muted">
                    {item.section ? `${item.section} — ` : ''}
                    {item.context}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {path && onPreviewPath && (
            <div>
              <Button size="sm" variant="secondary" onClick={() => onPreviewPath(path)}>
                Preview in Studio
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'restraint_check') {
    const posture = asString(data['posture'], 'clean');
    const cosmetics = (Array.isArray(data['cosmeticCandidates']) ? data['cosmeticCandidates'] : []) as Array<{
      section: string;
      reason: string;
      original: string;
      revised: string;
    }>;
    const tone = posture === 'surgical' || posture === 'clean' ? 'local' : posture === 'heavy' ? 'danger' : 'warning';

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Scale size={15} />
            {title}
          </span>
          <Badge tone={tone}>{posture}</Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>
          {cosmetics.length > 0 && (
            <Disclosure title={`Review ${cosmetics.length} potentially cosmetic edits`}>
              <ul className="inline-detail-list">
                {cosmetics.map((c, idx) => (
                  <li key={idx}>
                    <AlertCircle size={13} style={{ color: 'var(--brass)', flexShrink: 0, marginTop: 2 }} />
                    <span>
                      {c.section ? <strong>{c.section}: </strong> : null}
                      {c.reason}
                    </span>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
        </div>
      </div>
    );
  }

  // learned_override
  const overrides = (Array.isArray(data['overrides']) ? data['overrides'] : []) as Array<{
    classification: string;
    section: string;
    lawyerFinal: string;
  }>;
  const benchmarkSaved = Boolean(data['benchmarkSaved']);
  const locality = asString(data['locality'], 'standard');

  return (
    <div className="action-card">
      <div className="action-card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <Sparkles size={15} />
          {title}
        </span>
        <div style={{ display: 'flex', gap: 6 }}>
          {benchmarkSaved && <Badge tone="local">Added to Benchmarks</Badge>}
          {locality !== 'standard' && (
            <Badge tone={locality === 'local_only' ? 'local' : 'enterprise'}>
              {locality === 'local_only' ? 'Local Only' : 'Enterprise'}
            </Badge>
          )}
        </div>
      </div>
      <div className="action-card-body">
        <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>
        {overrides.length > 0 && (
          <ul className="inline-detail-list">
            {overrides.slice(0, 5).map((o, idx) => (
              <li key={idx}>
                <CheckCircle2 size={13} style={{ color: 'var(--forest)', flexShrink: 0, marginTop: 2 }} />
                <span>
                  <strong>{o.section}:</strong> {o.lawyerFinal}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
