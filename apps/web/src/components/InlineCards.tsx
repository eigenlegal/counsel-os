import React, { useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Brackets,
  Briefcase,
  CalendarClock,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  FileCheck2,
  FileText,
  FolderOpen,
  GitCompareArrows,
  Layers,
  PhoneCall,
  Scale,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { InlineCardKind } from '@counsel-os/contracts';
import { Badge, Button, Disclosure, Tabs, TabsContent, TabsList, TabsTrigger } from './ui/primitives';

export interface InlineCardProps {
  cardKind: InlineCardKind;
  title: string;
  summary: string;
  data: Record<string, unknown>;
  onPreviewPath?: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onRevealInFolder?: (path: string) => void;
  onCopyText?: (text: string, html?: string) => Promise<void> | void;
  onOpenMatter?: (matterId: string) => void;
  onOpenDocket?: () => void;
  onExportBriefPdf?: (
    brief: Record<string, unknown>,
    matterId?: string | null,
  ) => Promise<{ path: string; fileName: string } | null>;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineBold(escaped: string): string {
  return escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

/**
 * Converts plain/light-markdown lawyer prose into clean, email- & Slack-safe HTML
 * (no raw tags, scripts, or external assets) for rich clipboard paste.
 */
export function plainTextToSafeHtml(text: string): string {
  const blocks = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const parts: string[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd());
    const bulletLines = lines.filter(l => /^[-•*]\s+/.test(l.trim()));
    if (bulletLines.length === lines.length && bulletLines.length > 0) {
      const items = lines
        .map(l => `<li>${formatInlineBold(escapeHtml(l.trim().replace(/^[-•*]\s+/, '')))}</li>`)
        .join('');
      parts.push(`<ul>${items}</ul>`);
    } else {
      const joined = lines.map(l => formatInlineBold(escapeHtml(l))).join('<br/>');
      parts.push(`<p>${joined}</p>`);
    }
  }
  return parts.join('\n');
}

function CopyButton({
  label,
  text,
  onCopyText,
  variant = 'secondary',
}: {
  label: string;
  text: string;
  onCopyText?: (text: string, html?: string) => Promise<void> | void;
  variant?: 'primary' | 'secondary' | 'ghost';
}) {
  const [copied, setCopied] = useState(false);

  async function handleClick() {
    try {
      const html = plainTextToSafeHtml(text);
      if (onCopyText) {
        await onCopyText(text, html);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard refusal */
    }
  }

  return (
    <Button size="sm" variant={variant} onClick={() => void handleClick()}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? 'Copied' : label}
    </Button>
  );
}

function ClientBriefCard({
  title,
  data,
  onCopyText,
  onExportBriefPdf,
  onPreviewPath,
  onOpenFile,
  onRevealInFolder,
}: {
  title: string;
  data: Record<string, unknown>;
  onCopyText?: (text: string, html?: string) => Promise<void> | void;
  onExportBriefPdf?: (
    brief: Record<string, unknown>,
    matterId?: string | null,
  ) => Promise<{ path: string; fileName: string } | null>;
  onPreviewPath?: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onRevealInFolder?: (path: string) => void;
}) {
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<{ path: string; fileName: string } | null>(null);
  const [exportErr, setExportErr] = useState<string | null>(null);

  const brief = (data['brief'] && typeof data['brief'] === 'object' ? data['brief'] : data) as Record<string, unknown>;
  const matterId = typeof data['matterId'] === 'string' ? data['matterId'] : null;
  const recommendation = asString(brief['recommendation'], 'Push back on key terms');
  const audience = asString(brief['audience'], 'Executive / Business Stakeholder');
  const counterparty = asString(brief['counterparty']);
  const dealSummary = asString(brief['dealSummary']);
  const nextStep = asString(brief['nextStep']);
  const keyTerms = (Array.isArray(brief['keyCommercialTerms']) ? brief['keyCommercialTerms'] : []) as Array<{
    label: string;
    value: string;
  }>;
  const decisions = (Array.isArray(brief['decisions']) ? brief['decisions'] : []) as Array<{
    topic: string;
    impact: string;
    plainEnglishRisk: string;
    ourRecommendation: string;
    fallbackOption?: string;
  }>;

  const recTone =
    recommendation === 'Sign as-is' || recommendation === 'Sign with minor edits'
      ? 'local'
      : recommendation === 'Escalate / Do not sign'
        ? 'danger'
        : 'warning';

  const copyText = [
    `**${title}**`,
    [counterparty ? `Counterparty: ${counterparty}` : '', `Audience: ${audience}`].filter(Boolean).join(' · '),
    '',
    `**Recommendation:** ${recommendation}`,
    dealSummary,
    ...(keyTerms.length > 0 ? ['', '**Key Commercial Terms**', ...keyTerms.map(t => `- **${t.label}:** ${t.value}`)] : []),
    ...(decisions.length > 0
      ? [
          '',
          '**Key Decisions**',
          ...decisions.map(
            (d, i) =>
              `- **${i + 1}. ${d.topic} (${(d.impact || 'medium').toUpperCase()}):** ${d.plainEnglishRisk} Recommendation: ${d.ourRecommendation}${d.fallbackOption ? ` Fallback: ${d.fallbackOption}` : ''}`,
          ),
        ]
      : []),
    ...(nextStep ? ['', `**Next Step:** ${nextStep}`] : []),
  ].join('\n');

  async function handleExportPdf() {
    if (!onExportBriefPdf || exporting) return;
    setExporting(true);
    setExportErr(null);
    try {
      const res = await onExportBriefPdf(brief, matterId);
      if (res) setExported(res);
    } catch (err) {
      setExportErr(err instanceof Error ? err.message : 'PDF export failed.');
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="action-card">
      <div className="action-card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <FileText size={15} />
          {title}
        </span>
        <Badge tone={recTone}>{recommendation}</Badge>
      </div>
      <div className="action-card-body">
        <div className="muted" style={{ fontSize: 12.5 }}>
          {[counterparty ? `Counterparty: ${counterparty}` : '', `Prepared for: ${audience}`].filter(Boolean).join(' · ')}
        </div>
        <div style={{ fontSize: 13.5, lineHeight: 1.55 }}>{dealSummary}</div>

        {keyTerms.length > 0 && (
          <div className="ledger-kv-grid">
            {keyTerms.map((t, idx) => (
              <div key={idx} className="ledger-kv-cell">
                <div className="muted" style={{ fontSize: 11.5 }}>{t.label}</div>
                <div style={{ fontSize: 13, fontWeight: 500, marginTop: 2 }}>{t.value}</div>
              </div>
            ))}
          </div>
        )}

        {decisions.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="muted" style={{ fontWeight: 600, fontSize: 12.5 }}>
              Key Decisions ({decisions.length})
            </div>
            {decisions.map((d, idx) => (
              <div key={idx} className="brief-decision-item">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: 13.5 }}>
                    {idx + 1}. {d.topic}
                  </strong>
                  <Badge tone={d.impact === 'high' ? 'danger' : d.impact === 'low' ? 'local' : 'warning'}>
                    {d.impact || 'medium'} impact
                  </Badge>
                </div>
                <div style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--ink-secondary)' }}>
                  <strong>Risk:</strong> {d.plainEnglishRisk}
                </div>
                <div style={{ fontSize: 13, lineHeight: 1.5 }}>
                  <strong>Recommendation:</strong> {d.ourRecommendation}
                </div>
                {d.fallbackOption && (
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    <strong>Fallback:</strong> {d.fallbackOption}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {nextStep && (
          <div style={{ fontSize: 13, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
            <strong>Next Step:</strong> {nextStep}
          </div>
        )}

        {exportErr && (
          <div className="muted" style={{ color: 'var(--danger)', fontSize: 12.5 }}>
            {exportErr}
          </div>
        )}

        {exported && (
          <div className="exec-file-row">
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{exported.fileName}</div>
              <div className="muted" style={{ fontSize: 12 }}>Saved to matter folder</div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {onPreviewPath && (
                <Button size="sm" variant="ghost" onClick={() => onPreviewPath(exported.path)}>
                  Preview
                </Button>
              )}
              {onOpenFile && (
                <Button size="sm" variant="secondary" onClick={() => onOpenFile(exported.path)}>
                  Open PDF
                </Button>
              )}
              {onRevealInFolder && (
                <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(exported.path)}>
                  <FolderOpen size={12} /> Reveal
                </Button>
              )}
            </div>
          </div>
        )}

        <div className="slip-actions">
          <CopyButton label="Copy Client Brief" text={copyText} onCopyText={onCopyText} variant="primary" />
          {onExportBriefPdf && (
            <Button
              size="sm"
              variant="secondary"
              disabled={exporting || !matterId}
              title={!matterId ? 'Open a matter to save an exported PDF brief into its folder' : 'Save a formatted PDF brief into this matter folder'}
              onClick={() => void handleExportPdf()}
            >
              <Download size={12} /> {exporting ? 'Exporting PDF…' : exported ? 'Export New PDF Copy' : 'Export PDF Brief'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Calm, full-perimeter editorial cards rendered inline inside the chat stream
 * when Counsel OS's deterministic analyzers and communication generators run.
 * Deliberately avoids colored left borders.
 */
export function InlineLegalCard({
  cardKind,
  title,
  summary,
  data,
  onPreviewPath,
  onOpenFile,
  onRevealInFolder,
  onCopyText,
  onOpenMatter,
  onOpenDocket,
  onExportBriefPdf,
}: InlineCardProps) {
  if (cardKind === 'dealset_crosscheck') {
    const status = asString(data['status'], 'aligned');
    const documentCount = asNumber(data['documentCount']);
    const conflictCount = asNumber(data['conflictCount']);
    const warningCount = asNumber(data['warningCount']);
    const alignedCount = asNumber(data['alignedCount']);
    const docs = (Array.isArray(data['docs']) ? data['docs'] : []) as Array<{
      path: string;
      name: string;
      displayName?: string;
      roleGuess: string;
      openBracketsCount: number;
      extractionStatus?: 'ready' | 'partial' | 'unavailable';
    }>;
    const findings = (Array.isArray(data['findings']) ? data['findings'] : []) as Array<{
      id: string;
      severity: 'conflict' | 'warning' | 'aligned';
      title: string;
      detail: string;
      docs: Array<{ name: string; value: string }>;
    }>;
    const statusTone =
      status === 'conflicts_found'
        ? 'danger'
        : status === 'needs_review' || status === 'incomplete'
          ? 'warning'
          : 'local';
    const statusLabel =
      status === 'conflicts_found'
        ? 'Conflicts Found'
        : status === 'incomplete'
          ? 'Incomplete'
          : status === 'needs_review'
            ? 'Needs Review'
            : 'Aligned';

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Layers size={15} />
            {title}
          </span>
          <Badge tone={statusTone}>{statusLabel}</Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>

          <div className="inline-stat-row">
            <span className="inline-stat"><strong>{documentCount}</strong> documents</span>
            <span className="inline-stat"><strong>{conflictCount}</strong> conflicts</span>
            <span className="inline-stat"><strong>{warningCount}</strong> warnings</span>
            <span className="inline-stat"><strong>{alignedCount}</strong> aligned</span>
          </div>

          {docs.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {docs.map(d => (
                <Button
                  key={d.path}
                  size="sm"
                  variant="ghost"
                  onClick={() => onPreviewPath?.(d.path)}
                >
                  {d.displayName ?? d.name}{' '}
                  <Badge tone={d.extractionStatus && d.extractionStatus !== 'ready' ? 'warning' : 'neutral'}>
                    {d.extractionStatus && d.extractionStatus !== 'ready' ? d.extractionStatus : d.roleGuess}
                  </Badge>
                </Button>
              ))}
            </div>
          )}

          {findings.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {findings.map(f => (
                <div key={f.id} className="brief-decision-item">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>{f.title}</strong>
                    <Badge tone={f.severity === 'conflict' ? 'danger' : f.severity === 'warning' ? 'warning' : 'local'}>
                      {f.severity}
                    </Badge>
                  </div>
                  <div className="muted" style={{ fontSize: 12.5, lineHeight: 1.45 }}>{f.detail}</div>
                  {f.docs.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                      {f.docs.map((item, idx) => (
                        <span key={idx} className="inline-stat" style={{ fontSize: 12 }}>
                          <strong>{item.name}:</strong> {item.value}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'provenance_receipt') {
    const receipts = (Array.isArray(data['receipts']) ? data['receipts'] : []) as Array<{
      receipt: {
        id: string;
        createdAt: string;
        artifactPath: string;
        artifactKind: string;
        artifactSha256: string;
        tool: string;
        providerId?: string;
        matterLocality?: string;
        sourceInputs?: Array<{ path: string; sha256: string }>;
        gates?: {
          appliedEdits?: number;
          skippedEdits?: number;
          openBrackets?: number;
          qaErrors?: number;
          cleanCommentsStripped?: boolean;
          readyToSign?: boolean;
        };
      };
      artifactIntegrity: 'verified' | 'modified_after_generation' | 'missing';
      receiptTampered: boolean;
      tamperReason?: string;
    }>;
    const totalReceipts = asNumber(data['totalReceipts'], receipts.length);
    const parseError = asString(data['parseError']);

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <ShieldCheck size={15} />
            {title}
          </span>
          <Badge tone={parseError ? 'danger' : 'neutral'}>
            {parseError ? 'Corrupt Log' : `${totalReceipts} ${totalReceipts === 1 ? 'receipt' : 'receipts'}`}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5, color: parseError ? 'var(--danger)' : undefined }}>{summary}</div>

          {receipts.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {receipts.map(item => {
                const r = item.receipt;
                const intact = item.artifactIntegrity === 'verified' && !item.receiptTampered;
                const badgeLabel = item.receiptTampered
                  ? 'Receipt Tampered'
                  : item.artifactIntegrity === 'verified'
                    ? 'Verified Intact'
                    : item.artifactIntegrity === 'modified_after_generation'
                      ? 'Edited Since Generation'
                      : 'File Missing';
                return (
                  <div key={r.id} className="brief-decision-item">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{r.artifactPath.split('/').pop()}</strong>
                      <Badge tone={intact ? 'local' : item.receiptTampered ? 'danger' : 'warning'}>{badgeLabel}</Badge>
                    </div>
                    {item.tamperReason && (
                      <div style={{ fontSize: 12, color: 'var(--danger)' }}>{item.tamperReason}</div>
                    )}
                    <div className="muted" style={{ fontSize: 12, fontFamily: 'var(--font-mono)' }}>
                      SHA-256: {r.artifactSha256.slice(0, 16)}… · {r.tool}
                      {r.matterLocality ? ` · ${r.matterLocality}` : ''}
                    </div>
                    {r.sourceInputs && r.sourceInputs.length > 0 && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        Base: {r.sourceInputs.map(s => `${s.path.split('/').pop()} (${s.sha256.slice(0, 8)}…)`).join(', ')}
                      </div>
                    )}
                    {/* M5: Only show positive gate badges when intact; always surface failures (skipped/QA/not-ready)! */}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                      {intact && r.gates?.cleanCommentsStripped && <Badge tone="local">0 Clean Comments</Badge>}
                      {intact && r.gates?.openBrackets === 0 && <Badge tone="local">0 Brackets</Badge>}
                      {r.gates?.readyToSign === false && <Badge tone="warning">Not Ready to Send</Badge>}
                      {(r.gates?.skippedEdits ?? 0) > 0 && (
                        <Badge tone="danger">{r.gates!.skippedEdits} Skipped Edits</Badge>
                      )}
                      {(r.gates?.qaErrors ?? 0) > 0 && (
                        <Badge tone="danger">{r.gates!.qaErrors} QA Errors</Badge>
                      )}
                      {onOpenFile && item.artifactIntegrity !== 'missing' && (
                        <Button size="sm" variant="ghost" onClick={() => onOpenFile(r.artifactPath)}>
                          Open
                        </Button>
                      )}
                      {onRevealInFolder && item.artifactIntegrity !== 'missing' && (
                        <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(r.artifactPath)}>
                          <FolderOpen size={12} /> Reveal
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
              {totalReceipts > receipts.length && (
                <div className="muted" style={{ fontSize: 12 }}>
                  Showing latest {receipts.length} of {totalReceipts} receipts.
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'intake_verdict') {
    const verdict = asString(data['verdict'], 'YELLOW');
    const disposition = asString(data['disposition'], 'Counsel Review Recommended');
    const checksEvaluated = asNumber(data['checksEvaluated']);
    const stakeholderHandoff = asString(data['stakeholderHandoff']);
    const limitations = asStringArray(data['assessmentLimitations']);
    const redTriggers = (Array.isArray(data['redTriggers']) ? data['redTriggers'] : []) as Array<{
      id: string;
      rule: string;
      plainEnglishExplanation: string;
      recommendedAction: string;
      evidence?: string;
    }>;
    const yellowTriggers = (Array.isArray(data['yellowTriggers']) ? data['yellowTriggers'] : []) as Array<{
      id: string;
      rule: string;
      plainEnglishExplanation: string;
      recommendedAction: string;
      evidence?: string;
    }>;
    const tone =
      verdict === 'GREEN'
        ? 'local'
        : verdict === 'RED'
          ? 'danger'
          : 'warning';

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <ClipboardCheck size={15} />
            {title}
          </span>
          <Badge tone={tone}>
            {verdict === 'UNABLE_TO_ASSESS' ? 'Unable to Assess' : `${verdict} · ${disposition}`}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>
          {limitations.length > 0 && (
            <ul className="inline-detail-list">
              {limitations.map((lim, idx) => (
                <li key={idx}>
                  <AlertCircle size={13} style={{ color: 'var(--brass)', flexShrink: 0, marginTop: 2 }} />
                  <span>{lim}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="inline-stat-row">
            <span className="inline-stat"><strong>{checksEvaluated}</strong> guardrails checked</span>
            <span className="inline-stat"><strong>{redTriggers.length}</strong> mandatory escalations</span>
            <span className="inline-stat"><strong>{yellowTriggers.length}</strong> review items</span>
          </div>

          {redTriggers.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--danger)' }}>
                Mandatory Legal Escalations
              </div>
              {redTriggers.map(r => (
                <div key={r.id} className="brief-decision-item">
                  <strong style={{ fontSize: 13 }}>{r.rule}</strong>
                  <div className="muted" style={{ fontSize: 12.5 }}>{r.plainEnglishExplanation}</div>
                  {r.evidence && (
                    <div className="muted" style={{ fontSize: 12, fontStyle: 'italic' }}>
                      “{r.evidence}”
                    </div>
                  )}
                  <div style={{ fontSize: 12.5 }}><strong>Action:</strong> {r.recommendedAction}</div>
                </div>
              ))}
            </div>
          )}

          {yellowTriggers.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--brass)' }}>
                Recommended Counsel Adjustments
              </div>
              {yellowTriggers.map(y => (
                <div key={y.id} className="brief-decision-item">
                  <strong style={{ fontSize: 13 }}>{y.rule}</strong>
                  <div className="muted" style={{ fontSize: 12.5 }}>{y.plainEnglishExplanation}</div>
                  {y.evidence && (
                    <div className="muted" style={{ fontSize: 12, fontStyle: 'italic' }}>
                      “{y.evidence}”
                    </div>
                  )}
                  <div style={{ fontSize: 12.5 }}><strong>Action:</strong> {y.recommendedAction}</div>
                </div>
              ))}
            </div>
          )}

          {stakeholderHandoff && (
            <div className="slip-actions">
              <CopyButton label="Copy Stakeholder Handoff" text={stakeholderHandoff} onCopyText={onCopyText} variant="primary" />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'client_brief') {
    return (
      <ClientBriefCard
        title={title}
        data={data}
        onCopyText={onCopyText}
        onExportBriefPdf={onExportBriefPdf}
        onPreviewPath={onPreviewPath}
        onOpenFile={onOpenFile}
        onRevealInFolder={onRevealInFolder}
      />
    );
  }

  if (cardKind === 'obligation_ledger') {
    const contract = (data['contract'] && typeof data['contract'] === 'object' ? data['contract'] : {}) as {
      title?: string;
      counterparty?: string;
      documentType?: string;
      executedPath?: string;
      effectiveDate?: string;
      expirationDate?: string;
      autoRenew?: boolean;
      renewalNoticeDays?: number;
      renewalNoticeDeadline?: string;
      liabilityCap?: string;
      governingLaw?: string;
      paymentTerms?: string;
      specialCommitments?: string[];
      obligations?: Array<{
        id: string;
        description: string;
        dueDate?: string;
        owner: string;
        category: string;
        status: string;
      }>;
    };
    const obligations = Array.isArray(contract.obligations) ? contract.obligations : [];
    const commitments = asStringArray(contract.specialCommitments);

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Briefcase size={15} />
            {title}
          </span>
          <Badge tone="local">{contract.documentType || 'Executed'}</Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>

          <div className="ledger-kv-grid">
            {contract.counterparty && (
              <div className="ledger-kv-cell">
                <div className="muted" style={{ fontSize: 11.5 }}>Counterparty</div>
                <div style={{ fontSize: 13, fontWeight: 500, marginTop: 2 }}>{contract.counterparty}</div>
              </div>
            )}
            {contract.liabilityCap && (
              <div className="ledger-kv-cell">
                <div className="muted" style={{ fontSize: 11.5 }}>Liability Cap</div>
                <div style={{ fontSize: 13, fontWeight: 500, marginTop: 2 }}>{contract.liabilityCap}</div>
              </div>
            )}
            {contract.governingLaw && (
              <div className="ledger-kv-cell">
                <div className="muted" style={{ fontSize: 11.5 }}>Governing Law</div>
                <div style={{ fontSize: 13, fontWeight: 500, marginTop: 2 }}>{contract.governingLaw}</div>
              </div>
            )}
            {(contract.autoRenew || contract.renewalNoticeDeadline || contract.expirationDate) && (
              <div className="ledger-kv-cell">
                <div className="muted" style={{ fontSize: 11.5 }}>Term &amp; Renewal</div>
                <div style={{ fontSize: 13, fontWeight: 500, marginTop: 2 }}>
                  {contract.autoRenew
                    ? `Auto-renews${contract.renewalNoticeDeadline ? ` (notice by ${contract.renewalNoticeDeadline})` : ''}`
                    : contract.expirationDate
                      ? `Expires ${contract.expirationDate}`
                      : 'Fixed term'}
                </div>
              </div>
            )}
          </div>

          {commitments.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {commitments.map((c, idx) => (
                <Badge key={idx} tone="neutral">{c}</Badge>
              ))}
            </div>
          )}

          {obligations.length > 0 && (
            <div>
              <div className="muted" style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>
                Tracked Obligations ({obligations.length})
              </div>
              <ul className="inline-detail-list">
                {obligations.slice(0, 8).map(ob => (
                  <li key={ob.id}>
                    <CalendarClock size={13} style={{ color: 'var(--forest)', flexShrink: 0, marginTop: 2 }} />
                    <span>
                      {ob.dueDate ? <strong>{ob.dueDate} — </strong> : null}
                      {ob.description}{' '}
                      <span className="muted">({ob.owner} · {ob.category})</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="slip-actions">
            {onOpenDocket && (
              <Button size="sm" variant="secondary" onClick={onOpenDocket}>
                <CalendarClock size={12} /> View in Deadlines &amp; Docket
              </Button>
            )}
            {contract.executedPath && onOpenFile && (
              <Button size="sm" variant="ghost" onClick={() => onOpenFile(contract.executedPath!)}>
                Open Executed Copy
              </Button>
            )}
            {contract.executedPath && onRevealInFolder && (
              <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(contract.executedPath!)}>
                <FolderOpen size={12} /> Reveal
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (cardKind === 'portfolio_summary') {
    const contracts = (Array.isArray(data['contracts']) ? data['contracts'] : []) as Array<{
      id: string;
      matterId: string;
      title: string;
      counterparty: string;
      documentType: string;
      autoRenew?: boolean;
      renewalNoticeDeadline?: string;
      liabilityCap?: string;
      governingLaw?: string;
    }>;
    const totalMatchedContracts = asNumber(data['totalMatchedContracts'], contracts.length);
    const matchingObligations = (Array.isArray(data['matchingObligations']) ? data['matchingObligations'] : []) as Array<{
      matterId: string;
      contractTitle: string;
      counterparty: string;
      daysUntil?: number;
      obligation: { id: string; description: string; dueDate?: string; category: string; status: string };
    }>;
    const totalMatchedObligations = asNumber(data['totalMatchedObligations'], matchingObligations.length);
    const malformedLedgers = (Array.isArray(data['malformedLedgers']) ? data['malformedLedgers'] : []) as Array<{
      matterId: string;
      path: string;
      error: string;
    }>;
    const excludedCount = asNumber(data['excludedMattersCount']);

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <BookOpen size={15} />
            {title}
          </span>
          <Badge tone="neutral">
            {totalMatchedContracts} {totalMatchedContracts === 1 ? 'contract' : 'contracts'}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>

          {excludedCount > 0 && (
            <div className="muted" style={{ fontSize: 12.5 }}>
              Privacy notice: {excludedCount} stricter-privacy {excludedCount === 1 ? 'matter was' : 'matters were'} excluded by the active matter/model privacy policy.
            </div>
          )}

          {malformedLedgers.length > 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--danger)' }}>
              Warning: {malformedLedgers.length} unreadable ledger {malformedLedgers.length === 1 ? 'file' : 'files'} ({malformedLedgers.map(m => m.matterId).join(', ')}) — inspect in Deadlines &amp; Portfolio.
            </div>
          )}

          {contracts.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="portfolio-table">
                <thead>
                  <tr>
                    <th>Agreement</th>
                    <th>Counterparty</th>
                    <th>Type</th>
                    <th>Liability Cap</th>
                    <th>Renewal</th>
                    <th>Law</th>
                  </tr>
                </thead>
                <tbody>
                  {contracts.map(c => (
                    <tr key={`${c.matterId}-${c.id}`}>
                      <td>
                        {onOpenMatter ? (
                          <button type="button" className="link-btn" onClick={() => onOpenMatter(c.matterId)}>
                            {c.title}
                          </button>
                        ) : (
                          c.title
                        )}
                      </td>
                      <td>{c.counterparty}</td>
                      <td>{c.documentType}</td>
                      <td>{c.liabilityCap || '—'}</td>
                      <td>{c.autoRenew ? c.renewalNoticeDeadline || 'Auto-renew' : 'No'}</td>
                      <td>{c.governingLaw || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {totalMatchedContracts > contracts.length && (
                <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                  Showing first {contracts.length} of {totalMatchedContracts} matching contracts.
                </div>
              )}
            </div>
          )}

          {matchingObligations.length > 0 && (
            <div style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
              <div className="muted" style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 6 }}>
                Matching Obligations &amp; Deadlines ({totalMatchedObligations})
              </div>
              <ul className="inline-detail-list">
                {matchingObligations.slice(0, 12).map((m, idx) => (
                  <li key={`${m.matterId}-${m.obligation.id}-${idx}`}>
                    <CalendarClock size={13} style={{ color: 'var(--forest)', flexShrink: 0, marginTop: 2 }} />
                    <span>
                      {m.obligation.dueDate ? <strong>{m.obligation.dueDate} — </strong> : null}
                      <strong>{m.contractTitle}:</strong> {m.obligation.description}{' '}
                      <span className="muted">({m.counterparty} · {m.obligation.status})</span>
                    </span>
                  </li>
                ))}
              </ul>
              {totalMatchedObligations > Math.min(12, matchingObligations.length) && (
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Showing first {Math.min(12, matchingObligations.length)} of {totalMatchedObligations} matching obligations.
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }
  if (cardKind === 'outbound_kit') {
    const slackClient = asString(data['slackClient']).trim();
    const emailClient =
      data['emailClient'] && typeof data['emailClient'] === 'object'
        ? (data['emailClient'] as { subject?: unknown; body?: unknown })
        : null;
    const emailSubject = emailClient ? asString(emailClient.subject).trim() : '';
    const emailBody = emailClient ? asString(emailClient.body).trim() : '';

    const forwardCounterparty =
      data['forwardCounterparty'] && typeof data['forwardCounterparty'] === 'object'
        ? (data['forwardCounterparty'] as { subject?: unknown; body?: unknown })
        : null;
    const cpSubject = forwardCounterparty ? asString(forwardCounterparty.subject).trim() : '';
    const cpBody = forwardCounterparty ? asString(forwardCounterparty.body).trim() : '';

    const attachments = (Array.isArray(data['attachments']) ? data['attachments'] : []) as Array<{
      path?: string;
      name?: string;
    }>;
    const validAttachments = attachments.filter(
      (a): a is { path: string; name: string } => typeof a?.path === 'string' && a.path.length > 0,
    );
    const openQuestions = asStringArray(data['openQuestions']);

    const tabs: Array<{ id: string; label: string }> = [];
    if (slackClient) tabs.push({ id: 'slack', label: 'Slack to Client' });
    if (emailBody) tabs.push({ id: 'email', label: 'Email to Client' });
    if (cpBody) tabs.push({ id: 'counterparty', label: 'Forward to Counterparty' });
    const defaultTab = tabs[0]?.id ?? 'slack';

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Send size={15} />
            {title}
          </span>
          <Badge tone="local">
            {tabs.length} {tabs.length === 1 ? 'draft' : 'drafts'} ready
          </Badge>
        </div>
        <div className="action-card-body">
          {tabs.length > 0 && (
            <Tabs defaultValue={defaultTab}>
              <TabsList>
                {tabs.map(t => (
                  <TabsTrigger key={t.id} value={t.id}>
                    {t.label}
                  </TabsTrigger>
                ))}
              </TabsList>

              {slackClient && (
                <TabsContent value="slack" style={{ marginTop: 10 }}>
                  <div className="outbound-body">{slackClient}</div>
                  <div className="slip-actions" style={{ marginTop: 8 }}>
                    <CopyButton label="Copy Slack Message" text={slackClient} onCopyText={onCopyText} variant="primary" />
                  </div>
                </TabsContent>
              )}

              {emailBody && (
                <TabsContent value="email" style={{ marginTop: 10 }}>
                  {emailSubject && (
                    <div className="outbound-subject">
                      <span>
                        <span className="muted">Subject: </span>
                        <strong>{emailSubject}</strong>
                      </span>
                      <CopyButton label="Copy Subject" text={emailSubject} onCopyText={onCopyText} variant="ghost" />
                    </div>
                  )}
                  <div className="outbound-body">{emailBody}</div>
                  <div className="slip-actions" style={{ marginTop: 8 }}>
                    <CopyButton label="Copy Email Body" text={emailBody} onCopyText={onCopyText} variant="primary" />
                    {emailSubject && (
                      <CopyButton
                        label="Copy Subject + Body"
                        text={`Subject: ${emailSubject}\n\n${emailBody}`}
                        onCopyText={onCopyText}
                      />
                    )}
                  </div>
                </TabsContent>
              )}

              {cpBody && (
                <TabsContent value="counterparty" style={{ marginTop: 10 }}>
                  {cpSubject && (
                    <div className="outbound-subject">
                      <span>
                        <span className="muted">Subject: </span>
                        <strong>{cpSubject}</strong>
                      </span>
                      <CopyButton label="Copy Subject" text={cpSubject} onCopyText={onCopyText} variant="ghost" />
                    </div>
                  )}
                  <div className="outbound-body">{cpBody}</div>
                  <div className="slip-actions" style={{ marginTop: 8 }}>
                    <CopyButton label="Copy Forward Note" text={cpBody} onCopyText={onCopyText} variant="primary" />
                    {cpSubject && (
                      <CopyButton
                        label="Copy Subject + Body"
                        text={`Subject: ${cpSubject}\n\n${cpBody}`}
                        onCopyText={onCopyText}
                      />
                    )}
                  </div>
                </TabsContent>
              )}
            </Tabs>
          )}

          {openQuestions.length > 0 && (
            <div className="outbound-checklist">
              <div className="muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                Confirm with client before sending
              </div>
              <ul className="inline-detail-list">
                {openQuestions.map((q, idx) => (
                  <li key={idx}>
                    <AlertCircle size={13} style={{ color: 'var(--brass)', flexShrink: 0, marginTop: 2 }} />
                    <span>{q}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {validAttachments.length > 0 && (
            <div className="outbound-attachments">
              <div className="muted" style={{ fontWeight: 600, marginBottom: 6 }}>
                Attachments ({validAttachments.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {validAttachments.map(att => (
                  <div key={att.path} className="exec-file-row">
                    <span style={{ fontSize: 13, fontWeight: 500, wordBreak: 'break-word' }}>
                      {att.name || att.path.split('/').pop()}
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {onPreviewPath && (
                        <Button size="sm" variant="ghost" onClick={() => onPreviewPath(att.path)}>
                          Preview
                        </Button>
                      )}
                      {onOpenFile && (
                        <Button size="sm" variant="secondary" onClick={() => onOpenFile(att.path)}>
                          Open
                        </Button>
                      )}
                      {onRevealInFolder && (
                        <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(att.path)}>
                          <FolderOpen size={12} /> Reveal
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (cardKind === 'precall_brief') {
    const bottomLine = asString(data['bottomLine'], summary);
    const whatChanged = asStringArray(data['whatChanged']);
    const openDecisions = asStringArray(data['openDecisions']);
    const talkingPoints = asStringArray(data['talkingPoints']);

    const fullBriefText = [
      title,
      '',
      `Bottom Line: ${bottomLine}`,
      ...(whatChanged.length > 0 ? ['', 'What Changed:', ...whatChanged.map(x => `- ${x}`)] : []),
      ...(openDecisions.length > 0 ? ['', 'Open Decisions:', ...openDecisions.map(x => `- ${x}`)] : []),
      ...(talkingPoints.length > 0 ? ['', 'Talking Points:', ...talkingPoints.map(x => `- ${x}`)] : []),
    ].join('\n');

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <PhoneCall size={15} />
            {title}
          </span>
          <Badge tone="neutral">60-Sec Brief</Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 14, fontWeight: 500, lineHeight: 1.5 }}>{bottomLine}</div>

          {whatChanged.length > 0 && (
            <div>
              <div className="muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                What Changed
              </div>
              <ul className="inline-detail-list">
                {whatChanged.map((item, idx) => (
                  <li key={idx}>
                    <CheckCircle2 size={13} style={{ color: 'var(--forest)', flexShrink: 0, marginTop: 2 }} />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {openDecisions.length > 0 && (
            <div>
              <div className="muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                Open Client Decisions
              </div>
              <ul className="inline-detail-list">
                {openDecisions.map((item, idx) => (
                  <li key={idx}>
                    <AlertCircle size={13} style={{ color: 'var(--brass)', flexShrink: 0, marginTop: 2 }} />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {talkingPoints.length > 0 && (
            <div>
              <div className="muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                Talking Points
              </div>
              <ul className="inline-detail-list">
                {talkingPoints.map((item, idx) => (
                  <li key={idx}>
                    <span className="inline-point-num">{idx + 1}.</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="slip-actions">
            <CopyButton label="Copy Pre-Call Brief" text={fullBriefText} onCopyText={onCopyText} />
          </div>
        </div>
      </div>
    );
  }

  if (cardKind === 'execution_package') {
    const redlinePath = asString(data['redlinePath']);
    const cleanPath = asString(data['cleanPath']);
    const redlineName = asString(data['redlineName'], redlinePath.split('/').pop() ?? 'Redline.docx');
    const cleanName = asString(data['cleanName'], cleanPath.split('/').pop() ?? 'Clean.docx');
    const applied = asNumber(data['applied']);
    const skippedCount = asNumber(data['skippedCount']);
    const skipped = (Array.isArray(data['skipped']) ? data['skipped'] : []) as Array<{
      index?: number;
      reason?: string;
      current?: string;
    }>;
    const redlineCommentsCount = asNumber(data['redlineCommentsCount']);
    const cleanCommentsCount = asNumber(data['cleanCommentsCount']);
    const readyToSign = Boolean(data['readyToSign']) && skippedCount === 0 && cleanCommentsCount === 0;
    const openBracketsCount = asNumber(data['openBracketsCount']);
    const qaErrorsCount = asNumber(data['qaErrorsCount']);
    const baseWarning = asString(data['baseWarning']);
    const openBrackets = (Array.isArray(data['openBrackets']) ? data['openBrackets'] : []) as Array<{
      text: string;
      section?: string;
      context?: string;
    }>;

    return (
      <div className="action-card">
        <div className="action-card-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <FileCheck2 size={15} />
            {title}
          </span>
          <Badge tone={readyToSign ? 'local' : 'warning'}>
            {readyToSign ? 'Pre-Send Gate Clear' : 'Review Before Sending'}
          </Badge>
        </div>
        <div className="action-card-body">
          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{summary}</div>

          {baseWarning && (
            <div className="muted" style={{ color: 'var(--brass)', fontSize: 12.5 }}>
              {baseWarning}
            </div>
          )}

          <div className="inline-stat-row">
            <span className="inline-stat">
              <strong>{applied}</strong> {applied === 1 ? 'edit' : 'edits'} applied
            </span>
            {skippedCount > 0 && (
              <span className="inline-stat" style={{ color: 'var(--danger)', borderColor: 'var(--danger-border)', background: 'var(--danger-soft)' }}>
                <strong>{skippedCount}</strong> skipped
              </span>
            )}
            <span className="inline-stat">
              <strong>{openBracketsCount}</strong> open [brackets]
            </span>
            <span className="inline-stat">
              <strong>{qaErrorsCount}</strong> QA {qaErrorsCount === 1 ? 'error' : 'errors'}
            </span>
            <span className="inline-stat">
              <strong>{cleanCommentsCount}</strong> comments in clean copy
            </span>
          </div>

          {redlineCommentsCount > 0 && (
            <div className="muted" style={{ fontSize: 12.5 }}>
              The Redline includes {redlineCommentsCount} margin {redlineCommentsCount === 1 ? 'comment' : 'comments'} — review before sending externally. All margin comments were stripped from the Clean Execution copy.
            </div>
          )}

          {skipped.length > 0 && (
            <div className="outbound-checklist">
              <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--danger)', marginBottom: 4 }}>
                {skippedCount} {skippedCount === 1 ? 'edit was' : 'edits were'} NOT applied — review before sending
              </div>
              <ul className="inline-detail-list">
                {skipped.map((s, idx) => (
                  <li key={idx}>
                    <AlertCircle size={13} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: 2 }} />
                    <span>
                      <strong>{s.reason ?? 'unmatched'}:</strong>{' '}
                      {s.current ? `“${s.current.slice(0, 120)}”` : `Edit #${(s.index ?? idx) + 1}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {redlinePath && (
              <div className="exec-file-row">
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{redlineName}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Tracked-changes redline{redlineCommentsCount > 0 ? ` (${redlineCommentsCount} margin ${redlineCommentsCount === 1 ? 'comment' : 'comments'})` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {onPreviewPath && (
                    <Button size="sm" variant="ghost" onClick={() => onPreviewPath(redlinePath)}>
                      Preview
                    </Button>
                  )}
                  {onOpenFile && (
                    <Button size="sm" variant="secondary" onClick={() => onOpenFile(redlinePath)}>
                      Open Redline
                    </Button>
                  )}
                  {onRevealInFolder && (
                    <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(redlinePath)}>
                      <FolderOpen size={12} /> Reveal
                    </Button>
                  )}
                </div>
              </div>
            )}

            {cleanPath && (
              <div className="exec-file-row">
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{cleanName}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Clean execution copy (0 tracked revisions · 0 margin comments)
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {onPreviewPath && (
                    <Button size="sm" variant="ghost" onClick={() => onPreviewPath(cleanPath)}>
                      Preview
                    </Button>
                  )}
                  {onOpenFile && (
                    <Button size="sm" variant="primary" onClick={() => onOpenFile(cleanPath)}>
                      Open Clean Copy
                    </Button>
                  )}
                  {onRevealInFolder && (
                    <Button size="sm" variant="ghost" onClick={() => onRevealInFolder(cleanPath)}>
                      <FolderOpen size={12} /> Reveal
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>

          {openBrackets.length > 0 && (
            <Disclosure title={`Inspect ${openBracketsCount} open [brackets] before signing`}>
              <ul className="inline-detail-list">
                {openBrackets.map((b, idx) => (
                  <li key={idx}>
                    <code className="inline-bracket-chip">{b.text}</code>
                    <span className="muted">
                      {b.section ? `${b.section} — ` : ''}
                      {b.context ?? ''}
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
