import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileText,
  FolderOpen,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ApprovalRequest,
  MatterLocality,
  PlaybookCandidatePosition,
  PlaybookEditableCandidate,
  PlaybookImportProgress,
  PlaybookImportSessionView,
  PlaybookLocalityResolution,
  PlaybookSide,
} from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { LineDiffPreview } from './DiffPreview';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  RadioCard,
  RadioCardGroup,
  SelectField,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from './ui/primitives';

export interface PlaybookProviderOption {
  id: string;
  vendor: string;
  locality: 'local' | 'cloud';
  auth?: string;
}

export interface WorkspaceDocxChoice {
  path: string;
  matterTitle: string;
  locality: MatterLocality;
}

interface PlaybookImportFlowProps {
  client: CounselClient;
  providers: PlaybookProviderOption[];
  defaultProviderId?: string | null;
  workspaceDocxChoices?: WorkspaceDocxChoice[];
  onClose?: () => void;
  onApproved?: () => void | Promise<void>;
  compact?: boolean;
}

interface EditableRow extends PlaybookEditableCandidate {
  selected: boolean;
  confidence: PlaybookCandidatePosition['confidence'];
  docCount: number;
  singleDealWarning: boolean;
  evidence: PlaybookCandidatePosition['evidence'];
  leakWarnings: string[];
}

const ENTERPRISE_AUTHS = new Set(['azure', 'sigv4', 'gcp']);

function providerAllowed(p: PlaybookProviderOption, locality: MatterLocality): boolean {
  if (locality === 'standard') return true;
  if (locality === 'local_only') return p.locality === 'local';
  return p.locality === 'local' || (p.auth ? ENTERPRISE_AUTHS.has(p.auth) : false);
}

function localityLabel(loc: MatterLocality): string {
  if (loc === 'local_only') return 'Local Only';
  if (loc === 'enterprise_only') return 'Enterprise Cloud Only';
  return 'Standard';
}

export function PlaybookImportFlow({
  client,
  providers,
  defaultProviderId,
  workspaceDocxChoices = [],
  onClose,
  onApproved,
  compact = false,
}: PlaybookImportFlowProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [session, setSession] = useState<PlaybookImportSessionView | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [busyUpload, setBusyUpload] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [selectedWorkspacePath, setSelectedWorkspacePath] = useState('');

  // Step 2 config state
  const [ourAuthors, setOurAuthors] = useState<string[]>([]);
  const [includeAllAuthors, setIncludeAllAuthors] = useState(false);
  const [side, setSide] = useState<PlaybookSide>('customer');
  const [agreementFocus, setAgreementFocus] = useState('SaaS / MSA & Commercial');
  const [keepLocalOnly, setKeepLocalOnly] = useState(false);
  const [providerId, setProviderId] = useState<string>(defaultProviderId ?? '');
  const [startError, setStartError] = useState<string | null>(null);

  // Step 3 progress state
  const [progress, setProgress] = useState<PlaybookImportProgress | null>(null);

  // Step 4 curation & Review Slip state
  const [rows, setRows] = useState<EditableRow[]>([]);
  const [filterTab, setFilterTab] = useState<'all' | 'high' | 'attention' | 'updates'>('all');
  const [localityResolution, setLocalityResolution] =
    useState<PlaybookLocalityResolution>('upgrade_practice_local_only');
  const [anonymizedAttested, setAnonymizedAttested] = useState(false);
  const [acknowledgeLeaks, setAcknowledgeLeaks] = useState(false);
  const [targetMode, setTargetMode] = useState<'practice' | 'library'>('practice');
  const [librarySlug, setLibrarySlug] = useState('commercial-playbook');
  const [includeDraftingVoiceNote, setIncludeDraftingVoiceNote] = useState(false);
  const [draftingVoiceNote, setDraftingVoiceNote] = useState('');
  const [saveToBenchmarks, setSaveToBenchmarks] = useState(true);
  const [creatingSlip, setCreatingSlip] = useState(false);
  const [slipError, setSlipError] = useState<string | null>(null);
  const [createdSlip, setCreatedSlip] = useState<{
    approval: ApprovalRequest;
    currentContent: string;
    benchmarksAdded: number;
  } | null>(null);
  const [decidingSlip, setDecidingSlip] = useState(false);
  const [slipOutcome, setSlipOutcome] = useState<string | null>(null);
  const [slipConflict, setSlipConflict] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  // Create staging session on mount
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const created = await client.call<PlaybookImportSessionView>('playbook.importCreate', {});
        if (!alive) return;
        sessionIdRef.current = created.sessionId;
        setSession(created);
        setKeepLocalOnly(created.config.keepLocalOnly);
      } catch (err) {
        if (alive) setInitError(err instanceof Error ? err.message : 'Could not start playbook import session.');
      }
    })();
    return () => {
      alive = false;
    };
  }, [client]);

  // Subscribe to WS extraction progress & completion
  useEffect(() => {
    const off = client.onNotification(notif => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (notif.event === 'playbook.import.progress') {
        const payload = notif.payload as PlaybookImportProgress;
        if (payload.sessionId === sid) {
          setProgress(payload);
        }
      } else if (notif.event === 'playbook.import.finished') {
        const payload = notif.payload as {
          sessionId: string;
          session?: PlaybookImportSessionView | null;
          error?: string;
        };
        if (payload.sessionId !== sid) return;
        if (payload.session) {
          setSession(payload.session);
          if (payload.session.status === 'ready') {
            setRows(
              payload.session.candidates.map(c => ({
                id: c.id,
                topic: c.topic,
                title: c.title,
                action: c.action,
                existingHeading: c.existingHeading,
                green: c.green,
                yellow: c.yellow,
                red: c.red,
                preferredClause: c.preferredClause,
                conflictNote: c.conflictNote,
                selected: c.selected,
                confidence: c.confidence,
                docCount: c.docCount,
                singleDealWarning: c.singleDealWarning,
                evidence: c.evidence,
                leakWarnings: c.leakWarnings,
              })),
            );
            setLocalityResolution(
              payload.session.requiresLocalityDecision ? 'upgrade_practice_local_only' : 'standard',
            );
            const voiceText = payload.session.draftingVoiceNote ?? '';
            const voiceHasLeaks = (payload.session.draftingVoiceLeakWarnings?.length ?? 0) > 0;
            setDraftingVoiceNote(voiceText);
            setIncludeDraftingVoiceNote(Boolean(voiceText.trim()) && !voiceHasLeaks);
            setStep(4);
            return;
          }
        }
        setStartError(payload.error ?? 'Extraction stopped before completing.');
        setStep(2);
      }
    });
    return off;
  }, [client]);

  // Compute effective locality preview in Step 2
  const effectiveLocality: MatterLocality = useMemo(() => {
    if (keepLocalOnly) return 'local_only';
    return session?.effectiveLocality ?? 'standard';
  }, [keepLocalOnly, session?.effectiveLocality]);

  const compatibleProviders = useMemo(
    () => providers.filter(p => providerAllowed(p, effectiveLocality)),
    [providers, effectiveLocality],
  );

  // Auto-select first compatible provider when current selection is ineligible
  useEffect(() => {
    if (compatibleProviders.length === 0) return;
    if (!providerId || !compatibleProviders.some(p => p.id === providerId)) {
      const def = compatibleProviders.find(p => p.id === defaultProviderId) ?? compatibleProviders[0]!;
      setProviderId(def.id);
    }
  }, [compatibleProviders, defaultProviderId, providerId]);

  const filesWithRedlinesCount = useMemo(
    () => (session?.files ?? []).filter(f => f.changedParagraphs > 0 || f.commentCount > 0).length,
    [session?.files],
  );

  async function handleUploadFiles(fileList: FileList | File[]) {
    if (!session) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setBusyUpload(true);
    setUploadNotice(null);
    const messages: string[] = [];
    let latest = session;
    for (const file of files) {
      try {
        const res = await client.uploadPlaybookDocx(session.sessionId, file);
        latest = res.session;
        if (res.duplicate) {
          messages.push(`Skipped duplicate "${file.name}" (already in batch).`);
        }
      } catch (err) {
        messages.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setSession(latest);
    if (messages.length > 0) setUploadNotice(messages.join(' '));
    setBusyUpload(false);
  }

  async function handleAddWorkspaceDocx() {
    if (!session || !selectedWorkspacePath) return;
    setBusyUpload(true);
    setUploadNotice(null);
    try {
      const res = await client.call<{
        session: PlaybookImportSessionView;
        duplicate: boolean;
      }>('playbook.importAddWorkspaceFile', {
        sessionId: session.sessionId,
        workspacePath: selectedWorkspacePath,
      });
      setSession(res.session);
      if (res.duplicate) setUploadNotice('That document is already in this batch.');
      setSelectedWorkspacePath('');
    } catch (err) {
      setUploadNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUpload(false);
    }
  }

  async function handleLoadSampleRedlines() {
    if (!session) return;
    setBusyUpload(true);
    setUploadNotice(null);
    try {
      const updated = await client.call<PlaybookImportSessionView>('playbook.importLoadSample', {
        sessionId: session.sessionId,
      });
      setSession(updated);
      setUploadNotice('Loaded 5 synthetic redlined contracts (3 SaaS MSAs, 1 Mutual NDA, 1 DPA).');
    } catch (err) {
      setUploadNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUpload(false);
    }
  }

  async function handleRemoveFile(fileId: string) {
    if (!session) return;
    try {
      const updated = await client.call<PlaybookImportSessionView>('playbook.importRemoveFile', {
        sessionId: session.sessionId,
        fileId,
      });
      setSession(updated);
    } catch (err) {
      setUploadNotice(err instanceof Error ? err.message : String(err));
    }
  }

  function advanceToStep2() {
    if (!session) return;
    // Pre-select the top author if none chosen yet (never auto-submits!)
    if (ourAuthors.length === 0 && session.authors.length > 0) {
      setOurAuthors([session.authors[0]!.name]);
    }
    setStartError(null);
    setStep(2);
  }

  async function handleStartExtraction() {
    if (!session) return;
    setStartError(null);
    setProgress({
      sessionId: session.sessionId,
      phase: 'observing',
      completedFiles: 0,
      totalFiles: filesWithRedlinesCount,
      message: 'Starting redline analysis…',
    });
    try {
      await client.call('playbook.importStart', {
        sessionId: session.sessionId,
        config: {
          ourAuthors,
          includeAllAuthors,
          side,
          agreementFocus,
          keepLocalOnly,
          providerId: providerId || undefined,
        },
      });
      setStep(3);
    } catch (err) {
      setStartError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancelExtraction() {
    if (!session) return;
    await client.call('playbook.importCancel', { sessionId: session.sessionId }).catch(() => {});
  }

  async function handleCreateSlip() {
    if (!session) return;
    const selectedRows = rows.filter(r => r.selected);
    if (selectedRows.length === 0) {
      setSlipError('Select at least one position to include in the Review Slip.');
      return;
    }
    if (
      session.requiresLocalityDecision &&
      localityResolution === 'confirm_anonymized' &&
      !anonymizedAttested
    ) {
      setSlipError('Please check the anonymization attestation box, or choose to mark Your Practice as Local Only.');
      return;
    }
    setCreatingSlip(true);
    setSlipError(null);
    setSlipConflict(false);
    setSlipOutcome(null);
    try {
      const res = await client.call<{
        approval: ApprovalRequest;
        session: PlaybookImportSessionView;
        benchmarksAdded: number;
        currentContent: string;
      }>('playbook.importCreateSlip', {
        sessionId: session.sessionId,
        candidates: selectedRows.map(r => ({
          id: r.id,
          topic: r.topic,
          title: r.title,
          action: r.action,
          existingHeading: r.existingHeading,
          green: r.green,
          yellow: r.yellow,
          red: r.red,
          preferredClause: r.preferredClause,
          conflictNote: r.conflictNote,
        })),
        localityResolution: session.requiresLocalityDecision ? localityResolution : 'standard',
        acknowledgeLeakWarnings: acknowledgeLeaks,
        targetMode,
        librarySlug: targetMode === 'library' ? librarySlug : undefined,
        saveToBenchmarks,
        includeDraftingVoiceNote:
          targetMode === 'practice' && includeDraftingVoiceNote && Boolean(draftingVoiceNote.trim()),
        draftingVoiceNote:
          targetMode === 'practice' && includeDraftingVoiceNote && draftingVoiceNote.trim()
            ? draftingVoiceNote.trim()
            : undefined,
      });
      setSession(res.session);
      setCreatedSlip({
        approval: res.approval,
        currentContent: res.currentContent,
        benchmarksAdded: res.benchmarksAdded,
      });
    } catch (err) {
      setSlipError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSlip(false);
    }
  }

  async function handleDecideSlip(decision: 'approve' | 'reject') {
    if (!createdSlip) return;
    setDecidingSlip(true);
    setSlipError(null);
    try {
      const res = await client.call<{ approval: ApprovalRequest; conflict?: boolean }>('approvals.decide', {
        id: createdSlip.approval.id,
        decision,
      });
      setCreatedSlip(prev => (prev ? { ...prev, approval: res.approval } : null));
      if (res.conflict || res.approval.status === 'conflict') {
        setSlipConflict(true);
        setSlipOutcome(
          'Your Practice changed on disk after this Review Slip was prepared. Click "Rebase onto Latest practice.md" to regenerate a fresh slip without losing your edits.',
        );
      } else if (decision === 'approve') {
        setSlipOutcome('Approved and saved to Your Practice. Temporary staged redlines have been wiped.');
        await onApproved?.();
      } else {
        setSlipOutcome('Review Slip rejected. You can adjust selections above or discard this session.');
      }
    } catch (err) {
      setSlipError(err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingSlip(false);
    }
  }

  async function handleDiscardAndClose() {
    if (session) {
      await client.call('playbook.importDiscard', { sessionId: session.sessionId }).catch(() => {});
    }
    onClose?.();
  }

  const filteredRows = useMemo(() => {
    if (filterTab === 'high') return rows.filter(r => r.confidence === 'high');
    if (filterTab === 'attention') {
      return rows.filter(r => r.singleDealWarning || Boolean(r.conflictNote) || r.leakWarnings.length > 0);
    }
    if (filterTab === 'updates') return rows.filter(r => r.action === 'update_existing');
    return rows;
  }, [rows, filterTab]);

  const selectedCount = rows.filter(r => r.selected).length;
  const voiceLeakWarnings = session?.draftingVoiceLeakWarnings ?? [];
  const selectedHaveLeaks =
    rows.some(r => r.selected && r.leakWarnings.length > 0) ||
    (targetMode === 'practice' && includeDraftingVoiceNote && voiceLeakWarnings.length > 0);
  const resolvedTargetPath =
    targetMode === 'library'
      ? `practice/library/${(librarySlug || agreementFocus || 'imported-playbook').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'imported-playbook'}.md`
      : 'practice/practice.md';

  if (initError) {
    return (
      <Card tone="danger" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontWeight: 600 }}>Could not start Playbook Import</div>
        <div style={{ fontSize: 13 }}>{initError}</div>
        {onClose && (
          <div>
            <Button size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        )}
      </Card>
    );
  }

  return (
    <div className="playbook-import-flow">
      <div className="playbook-import-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: compact ? 16 : 18 }}>Build Playbook from Past Redlines</h3>
            {session && (
              <Badge
                tone={
                  effectiveLocality === 'local_only'
                    ? 'local'
                    : effectiveLocality === 'enterprise_only'
                      ? 'enterprise'
                      : 'neutral'
                }
              >
                {effectiveLocality === 'local_only' && <Lock size={11} />}
                {localityLabel(effectiveLocality)}
              </Badge>
            )}
          </div>
          <div className="muted" style={{ marginTop: 4, fontSize: 13 }}>
            Drop 5–10 past redlined Word documents (`.docx`) to extract Green / Yellow / Red standards into a Review Slip for `practice/practice.md`.
          </div>
        </div>
        {onClose && (
          <Button variant="ghost" size="sm" onClick={() => void handleDiscardAndClose()}>
            <X size={14} /> Discard &amp; Close
          </Button>
        )}
      </div>

      {/* Stepper indicator */}
      <div className="playbook-stepper" role="list" aria-label="Playbook import steps">
        {[
          { n: 1 as const, label: '1. Drop & Scan' },
          { n: 2 as const, label: '2. Authors & Privacy' },
          { n: 3 as const, label: '3. Extract' },
          { n: 4 as const, label: '4. Curate & Review Slip' },
        ].map(item => (
          <div
            key={item.n}
            role="listitem"
            className={`playbook-step-pill ${step === item.n ? 'active' : step > item.n ? 'done' : ''}`}
          >
            {item.label}
          </div>
        ))}
      </div>

      {/* ── STEP 1: Drop & Deterministic Local Scan ──────────────────────── */}
      {step === 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div
            className={`playbook-dropzone ${dragOver ? 'drag-over' : ''}`}
            onDragOver={e => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={e => {
              e.preventDefault();
              setDragOver(false);
              if (e.dataTransfer.files?.length) void handleUploadFiles(e.dataTransfer.files);
            }}
          >
            <Upload size={22} className="muted" />
            <div style={{ fontWeight: 600, fontSize: 14 }}>
              Drop 1–10 past redlined `.docx` files here (recommended: 5–10 deals)
            </div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              Scanned locally first — zero AI calls until you confirm authors and model. Original files stay untouched.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 6 }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".docx"
                multiple
                style={{ display: 'none' }}
                onChange={e => {
                  if (e.target.files?.length) void handleUploadFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <Button
                variant="primary"
                size="sm"
                disabled={busyUpload || !session}
                onClick={() => fileInputRef.current?.click()}
              >
                <FolderOpen size={14} /> {busyUpload ? 'Scanning…' : 'Choose .docx Files'}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busyUpload || !session}
                onClick={() => void handleLoadSampleRedlines()}
              >
                <Sparkles size={14} /> Try 5 Synthetic Sample Redlines
              </Button>
            </div>
          </div>

          {workspaceDocxChoices.length > 0 && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <SelectField
                  aria-label="Add existing workspace .docx"
                  placeholder="Or pick an existing .docx from your workspace matters…"
                  value={selectedWorkspacePath}
                  onValueChange={setSelectedWorkspacePath}
                  options={workspaceDocxChoices.map(c => ({
                    value: c.path,
                    label: `${c.matterTitle} — ${c.path.split('/').pop()} (${localityLabel(c.locality)})`,
                  }))}
                />
              </div>
              <Button
                size="sm"
                disabled={!selectedWorkspacePath || busyUpload}
                onClick={() => void handleAddWorkspaceDocx()}
              >
                Add to Batch
              </Button>
            </div>
          )}

          {uploadNotice && (
            <Card tone="subtle" style={{ padding: '10px 12px', fontSize: 12.5 }}>
              {uploadNotice}
            </Card>
          )}

          {session && session.files.length > 0 && (
            <Card style={{ padding: 0, overflow: 'hidden' }}>
              <div className="playbook-file-list">
                {session.files.map(f => (
                  <div key={f.fileId} className="playbook-file-row">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <FileText size={14} />
                        <strong style={{ fontSize: 13 }}>{f.name}</strong>
                        <Badge tone={f.changedParagraphs > 0 || f.commentCount > 0 ? 'local' : 'warning'}>
                          {f.changedParagraphs} edits · {f.commentCount} comments
                        </Badge>
                        {f.matterLocality && f.matterLocality !== 'standard' && (
                          <Badge tone={f.matterLocality === 'local_only' ? 'local' : 'enterprise'}>
                            {localityLabel(f.matterLocality)}
                          </Badge>
                        )}
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        Authors: {f.authors.length > 0 ? f.authors.join(', ') : 'None detected'}
                      </div>
                      {f.warnings.map((w, idx) => (
                        <div key={idx} style={{ fontSize: 12, color: 'var(--brass)', display: 'flex', gap: 5, alignItems: 'center' }}>
                          <AlertTriangle size={12} /> {w}
                        </div>
                      ))}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${f.name}`}
                      onClick={() => void handleRemoveFile(f.fileId)}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                ))}
              </div>
            </Card>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {session ? `${session.files.length} / 10 files staged (${filesWithRedlinesCount} with redlines)` : 'Preparing…'}
            </span>
            <Button
              variant="primary"
              disabled={!session || filesWithRedlinesCount === 0}
              onClick={advanceToStep2}
            >
              Continue to Authors &amp; Privacy <ArrowRight size={14} />
            </Button>
          </div>
        </div>
      )}

      {/* ── STEP 2: Author Attribution, Privacy Gate & Model Consent ─────── */}
      {step === 2 && session && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>1. Confirm which Word author(s) represent your team</div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              Past redlines contain edits from both sides. Selecting your author name(s) ensures opposing counsel&apos;s pushback never enters your playbook as your own standard.
            </div>
            {session.authors.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {session.authors.map(a => {
                  const checked = ourAuthors.includes(a.name);
                  return (
                    <label
                      key={a.name}
                      className={`playbook-author-chip ${checked ? 'selected' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={includeAllAuthors}
                        onChange={e => {
                          setOurAuthors(prev =>
                            e.target.checked ? [...prev, a.name] : prev.filter(x => x !== a.name),
                          );
                        }}
                      />
                      <span>
                        <strong>{a.name}</strong> ({a.edits} edits, {a.comments} comments · {a.fileCount}{' '}
                        {a.fileCount === 1 ? 'doc' : 'docs'})
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="muted" style={{ fontSize: 12.5 }}>
                No Word author metadata detected in these files. Enable &ldquo;Include all authors&rdquo; below to proceed.
              </div>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, marginTop: 4 }}>
              <input
                type="checkbox"
                checked={includeAllAuthors}
                onChange={e => setIncludeAllAuthors(e.target.checked)}
              />
              <span>Include all authors (use only for anonymized/scrubbed documents)</span>
            </label>
            {includeAllAuthors && (
              <div style={{ fontSize: 12, color: 'var(--brass)', display: 'flex', gap: 6, alignItems: 'center' }}>
                <AlertTriangle size={13} /> Counterparty edits may be mixed in — review each extracted position carefully in Step 4.
              </div>
            )}
          </Card>

          <Card style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>2. Deal Context &amp; Privacy</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="ui-field">
                <label className="ui-label">Usual Side</label>
                <SelectField
                  aria-label="Usual side represented"
                  value={side}
                  onValueChange={v => setSide(v as PlaybookSide)}
                  options={[
                    { value: 'customer', label: 'Customer / Buyer' },
                    { value: 'vendor', label: 'Vendor / Seller' },
                    { value: 'both', label: 'Both sides (depends on deal)' },
                  ]}
                />
              </div>
              <div className="ui-field">
                <label className="ui-label" htmlFor="playbook-focus-input">
                  Agreement Focus
                </label>
                <input
                  id="playbook-focus-input"
                  className="ui-input"
                  value={agreementFocus}
                  onChange={e => setAgreementFocus(e.target.value)}
                  placeholder="e.g. SaaS / MSA, NDA, DPA, Vendor"
                />
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12,
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--surface-subtle)',
                border: '1px solid var(--border)',
              }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Lock size={13} /> Keep these past redlines strictly on my computer (Local Only)
                </div>
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                  Blocks all cloud AI providers before dispatch. Zero text leaves your machine.
                </div>
              </div>
              <Switch
                aria-label="Keep past redlines Local Only"
                checked={keepLocalOnly || session.effectiveLocality === 'local_only'}
                disabled={session.effectiveLocality === 'local_only' && !keepLocalOnly}
                onCheckedChange={setKeepLocalOnly}
              />
            </div>

            <div className="ui-field">
              <label className="ui-label">AI Model for Extraction</label>
              {compatibleProviders.length > 0 ? (
                <SelectField
                  aria-label="AI model for playbook extraction"
                  value={providerId}
                  onValueChange={setProviderId}
                  options={compatibleProviders.map(p => ({
                    value: p.id,
                    label: `${p.id} (${p.locality === 'local' ? 'On-Device Local' : 'Cloud'})`,
                  }))}
                />
              ) : (
                <Card tone="danger" style={{ padding: '10px 12px', fontSize: 12.5 }}>
                  <ShieldAlert size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  {effectiveLocality === 'local_only'
                    ? 'Local Only is active, and no local model (Ollama / LM Studio) is configured. Configure a local model in AI Models or switch off Local Only for non-confidential/synthetic files.'
                    : 'No AI model is configured yet. Connect a provider in AI Models first.'}
                </Card>
              )}
            </div>
          </Card>

          <Card tone="forest" style={{ padding: '10px 14px', fontSize: 12.5, display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <strong>Explicit Consent:</strong> Only extracted redlined paragraphs and margin comments (never untouched boilerplate) are sent to{' '}
              <strong>{providerId || 'the selected model'}</strong>. Nothing touches <code>practice/practice.md</code> until you curate and approve a Review Slip.
            </div>
          </Card>

          {startError && (
            <Card tone="danger" style={{ padding: '10px 12px', fontSize: 12.5 }} role="alert">
              {startError}
            </Card>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Button variant="ghost" onClick={() => setStep(1)}>
              <ArrowLeft size={14} /> Back to Files
            </Button>
            <Button
              variant="primary"
              disabled={
                compatibleProviders.length === 0 ||
                (!includeAllAuthors && ourAuthors.length === 0)
              }
              onClick={() => void handleStartExtraction()}
            >
              Extract Playbook Positions <ArrowRight size={14} />
            </Button>
          </div>
        </div>
      )}

      {/* ── STEP 3: Resumable / Cancellable Progress ─────────────────────── */}
      {step === 3 && (
        <Card style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: 20 }}>
          <div style={{ fontWeight: 600, fontSize: 14 }}>
            {progress?.message ?? 'Extracting positions from your past redlines…'}
          </div>
          <div className="playbook-progress-track">
            <div
              className="playbook-progress-fill"
              style={{
                width: `${
                  progress && progress.totalFiles > 0
                    ? Math.min(
                        100,
                        progress.phase === 'synthesizing'
                          ? 90
                          : Math.round(((progress.completedFiles + 0.3) / progress.totalFiles) * 85),
                      )
                    : 15
                }%`,
              }}
            />
          </div>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {progress?.phase === 'synthesizing'
              ? 'Phase 2 of 2: Grouping positions across deals, checking single-deal concessions, and verifying citations…'
              : `Phase 1 of 2: Document ${(progress?.completedFiles ?? 0) + 1} of ${progress?.totalFiles ?? filesWithRedlinesCount}`}
          </div>
          <div>
            <Button variant="secondary" size="sm" onClick={() => void handleCancelExtraction()}>
              Cancel Extraction
            </Button>
          </div>
        </Card>
      )}

      {/* ── STEP 4: Curate Positions & Native Review Slip ────────────────── */}
      {step === 4 && session && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {session.fileIssues.length > 0 && (
            <Card tone="warm" style={{ padding: '10px 12px', fontSize: 12.5 }}>
              <strong>Per-file notes:</strong>{' '}
              {session.fileIssues.map(fi => `${fi.fileName} (${fi.issue})`).join(' · ')}
            </Card>
          )}

          {!createdSlip ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Tabs value={filterTab} onValueChange={v => setFilterTab(v as typeof filterTab)}>
                  <TabsList>
                    <TabsTrigger value="all">All ({rows.length})</TabsTrigger>
                    <TabsTrigger value="high">
                      High Confidence ({rows.filter(r => r.confidence === 'high').length})
                    </TabsTrigger>
                    <TabsTrigger value="attention">
                      Conflicts &amp; Single-Deal (
                      {rows.filter(r => r.singleDealWarning || Boolean(r.conflictNote) || r.leakWarnings.length > 0).length})
                    </TabsTrigger>
                    <TabsTrigger value="updates">
                      Updates Existing ({rows.filter(r => r.action === 'update_existing').length})
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {selectedCount} of {rows.length} selected
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {filteredRows.map(row => (
                  <Card key={row.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                        <input
                          type="checkbox"
                          checked={row.selected}
                          onChange={e =>
                            setRows(prev =>
                              prev.map(r => (r.id === row.id ? { ...r, selected: e.target.checked } : r)),
                            )
                          }
                        />
                        <input
                          aria-label="Position title"
                          className="ui-input"
                          style={{ fontWeight: 600, flex: 1 }}
                          value={row.title}
                          onChange={e =>
                            setRows(prev =>
                              prev.map(r => (r.id === row.id ? { ...r, title: e.target.value } : r)),
                            )
                          }
                        />
                      </label>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <Badge
                          tone={
                            row.confidence === 'high'
                              ? 'local'
                              : row.confidence === 'moderate'
                                ? 'enterprise'
                                : 'warning'
                          }
                        >
                          {row.confidence === 'high'
                            ? 'High confidence'
                            : row.confidence === 'moderate'
                              ? 'Moderate'
                              : 'Low · Single deal'}
                        </Badge>
                        <Badge tone="neutral">
                          {row.docCount} {row.docCount === 1 ? 'doc' : 'docs'}
                        </Badge>
                        {row.action === 'update_existing' && <Badge tone="enterprise">Updates existing</Badge>}
                      </div>
                    </div>

                    {row.singleDealWarning && (
                      <div style={{ fontSize: 12, color: 'var(--brass)', display: 'flex', gap: 6, alignItems: 'center' }}>
                        <AlertTriangle size={13} /> Observed in only 1 deal (unchecked by default so one-off concessions do not become practice-wide standards).
                      </div>
                    )}

                    {row.conflictNote && (
                      <Card tone="warm" style={{ padding: '8px 10px', fontSize: 12.5 }}>
                        <strong>Cross-deal variation:</strong> {row.conflictNote}
                      </Card>
                    )}

                    {row.leakWarnings.length > 0 && (
                      <Card tone="danger" style={{ padding: '8px 10px', fontSize: 12.5 }}>
                        <strong>Identifier check:</strong> {row.leakWarnings.join(' ')}
                      </Card>
                    )}

                    <div className="playbook-gyr-grid">
                      <div className="ui-field">
                        <label className="ui-label" style={{ color: 'var(--forest)' }}>
                          Green — Standard Position
                        </label>
                        <textarea
                          className="ui-input"
                          rows={2}
                          value={row.green}
                          onChange={e =>
                            setRows(prev =>
                              prev.map(r => (r.id === row.id ? { ...r, green: e.target.value } : r)),
                            )
                          }
                        />
                      </div>
                      <div className="ui-field">
                        <label className="ui-label" style={{ color: 'var(--brass)' }}>
                          Yellow — Acceptable Fallback
                        </label>
                        <textarea
                          className="ui-input"
                          rows={2}
                          value={row.yellow}
                          onChange={e =>
                            setRows(prev =>
                              prev.map(r => (r.id === row.id ? { ...r, yellow: e.target.value } : r)),
                            )
                          }
                        />
                      </div>
                      <div className="ui-field">
                        <label className="ui-label" style={{ color: 'var(--danger)' }}>
                          Red — Deal-Breaker / Escalate
                        </label>
                        <textarea
                          className="ui-input"
                          rows={2}
                          value={row.red}
                          onChange={e =>
                            setRows(prev =>
                              prev.map(r => (r.id === row.id ? { ...r, red: e.target.value } : r)),
                            )
                          }
                        />
                      </div>
                    </div>

                    <Disclosure
                      title={`Supporting redlines (${row.evidence.length} across ${row.docCount} ${row.docCount === 1 ? 'doc' : 'docs'})`}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {row.evidence.map(ev => (
                          <div key={ev.refId} className="playbook-evidence-item">
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                              <strong>
                                {ev.fileName} · {ev.section}
                              </strong>
                              <span className="muted">{ev.authors.join(', ') || 'Unknown author'}</span>
                            </div>
                            {ev.original && (
                              <div className="playbook-ev-del">
                                <span>Original:</span> {ev.original}
                              </div>
                            )}
                            {ev.revised && (
                              <div className="playbook-ev-ins">
                                <span>Revised:</span> {ev.revised}
                              </div>
                            )}
                            {ev.commentText && (
                              <div className="muted" style={{ fontSize: 12 }}>
                                Comment: {ev.commentText}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </Disclosure>
                  </Card>
                ))}
              </div>

              {/* Extracted Drafting Voice note (F2: visible, editable, opt-in checkbox + leak warnings) */}
              {session.draftingVoiceNote && targetMode === 'practice' && (
                <Card style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={includeDraftingVoiceNote}
                      onChange={e => setIncludeDraftingVoiceNote(e.target.checked)}
                    />
                    <span>Include extracted Drafting Voice note in <code>practice/practice.md</code></span>
                  </label>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Added only if <code>practice/practice.md</code> does not already define a <code>## Drafting Voice</code> section.
                  </div>
                  {voiceLeakWarnings.length > 0 && (
                    <Card tone="danger" style={{ padding: '8px 10px', fontSize: 12.5 }}>
                      <strong>Identifier check (Drafting Voice):</strong> {voiceLeakWarnings.join(' ')}
                    </Card>
                  )}
                  <textarea
                    aria-label="Drafting Voice note"
                    className="ui-input"
                    rows={2}
                    disabled={!includeDraftingVoiceNote}
                    value={draftingVoiceNote}
                    onChange={e => setDraftingVoiceNote(e.target.value)}
                  />
                </Card>
              )}

              {/* Privacy downgrade gate when effectiveLocality > practiceLocality */}
              {session.requiresLocalityDecision && (
                <Card tone="warm" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Lock size={14} /> Privacy Guard: {localityLabel(session.effectiveLocality)} redlines →{' '}
                    {localityLabel(session.practiceLocality)} Your Practice
                  </div>
                  <div style={{ fontSize: 12.5 }}>
                    Choose how to protect confidentiality before creating a Review Slip for <code>{resolvedTargetPath}</code>:
                  </div>
                  <RadioCardGroup
                    value={localityResolution}
                    onValueChange={v => setLocalityResolution(v as PlaybookLocalityResolution)}
                    aria-label="Practice privacy resolution"
                    className="playbook-radio-stack"
                  >
                    <RadioCard value="upgrade_practice_local_only">
                      <strong>Mark <code>{resolvedTargetPath}</code> as Local Only (<code>stays_local: true</code>)</strong>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        Recommended. Updates <code>{resolvedTargetPath}</code> frontmatter so cloud chat turns, workspace tools, and cloud MCP clients never receive these Practice files (threads that load them stay Local Only; review redlines saved into Standard matters before using cloud models).
                      </div>
                    </RadioCard>
                    <RadioCard value="confirm_anonymized">
                      <strong>Keep {targetMode === 'library' ? 'Library File' : 'Your Practice'} as Standard (Generalized &amp; Anonymized Rules)</strong>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        Requires confirming that all selected positions (and any Drafting Voice note) contain zero client names or confidential matter facts.
                      </div>
                    </RadioCard>
                  </RadioCardGroup>

                  {localityResolution === 'confirm_anonymized' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                        <input
                          type="checkbox"
                          checked={anonymizedAttested}
                          onChange={e => setAnonymizedAttested(e.target.checked)}
                        />
                        <span>I confirm these curated positions are generalized and contain no privileged or client-identifying details.</span>
                      </label>
                      {selectedHaveLeaks && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--danger)' }}>
                          <input
                            type="checkbox"
                            checked={acknowledgeLeaks}
                            onChange={e => setAcknowledgeLeaks(e.target.checked)}
                          />
                          <span>I reviewed the identifier warnings above and explicitly allow them in standard Practice.</span>
                        </label>
                      )}
                    </div>
                  )}
                </Card>
              )}

              {/* Target destination & benchmark toggle */}
              <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                    <input
                      type="radio"
                      name="playbook-target-mode"
                      checked={targetMode === 'practice'}
                      onChange={() => setTargetMode('practice')}
                    />
                    Merge into <code>practice/practice.md</code>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                    <input
                      type="radio"
                      name="playbook-target-mode"
                      checked={targetMode === 'library'}
                      onChange={() => setTargetMode('library')}
                    />
                    Save to <code>practice/library/</code>
                  </label>
                  {targetMode === 'library' && (
                    <input
                      aria-label="Library file slug"
                      className="ui-input"
                      style={{ width: 200 }}
                      value={librarySlug}
                      onChange={e => setLibrarySlug(e.target.value)}
                      placeholder="commercial-playbook"
                    />
                  )}
                </div>

                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                  <input
                    type="checkbox"
                    checked={saveToBenchmarks}
                    onChange={e => setSaveToBenchmarks(e.target.checked)}
                  />
                  <span>Also save top curated positions as privacy-tagged Golden Benchmark cases</span>
                </label>
              </Card>

              {slipError && (
                <Card tone="danger" style={{ padding: '10px 12px', fontSize: 12.5 }} role="alert">
                  {slipError}
                </Card>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Button variant="ghost" onClick={() => setStep(2)}>
                  <ArrowLeft size={14} /> Re-run Settings
                </Button>
                <Button
                  variant="primary"
                  disabled={creatingSlip || selectedCount === 0}
                  onClick={() => void handleCreateSlip()}
                >
                  {creatingSlip ? 'Preparing Review Slip…' : `Create Review Slip (${selectedCount} positions)`}
                </Button>
              </div>
            </>
          ) : (
            /* ── Review Slip Inline Diff & Explicit Approval Gate ──────── */
            <Card style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>
                    Review Slip: <code>{createdSlip.approval.targetPath}</code>
                  </div>
                  <div className="muted" style={{ fontSize: 12.5, marginTop: 2 }}>
                    {createdSlip.approval.rationale}
                    {createdSlip.benchmarksAdded > 0
                      ? ` (${createdSlip.benchmarksAdded} Golden Benchmark cases added.)`
                      : ''}
                  </div>
                </div>
                <Badge
                  tone={
                    createdSlip.approval.status === 'approved'
                      ? 'local'
                      : createdSlip.approval.status === 'conflict'
                        ? 'danger'
                        : 'warning'
                  }
                >
                  {createdSlip.approval.status}
                </Badge>
              </div>

              <LineDiffPreview
                beforeText={createdSlip.currentContent}
                afterText={createdSlip.approval.proposedContent ?? ''}
              />

              {slipOutcome && (
                <Card
                  tone={
                    createdSlip.approval.status === 'approved'
                      ? 'forest'
                      : slipConflict
                        ? 'warm'
                        : 'subtle'
                  }
                  style={{ padding: '10px 12px', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}
                >
                  {createdSlip.approval.status === 'approved' && <CheckCircle2 size={15} />}
                  <span>{slipOutcome}</span>
                </Card>
              )}

              {slipError && (
                <Card tone="danger" style={{ padding: '10px 12px', fontSize: 12.5 }} role="alert">
                  {slipError}
                </Card>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {createdSlip.approval.status === 'pending' && (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setCreatedSlip(null)}
                    >
                      <ArrowLeft size={14} /> Edit Positions
                    </Button>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Button
                        variant="secondary"
                        disabled={decidingSlip}
                        onClick={() => void handleDecideSlip('reject')}
                      >
                        Reject
                      </Button>
                      <Button
                        variant="primary"
                        disabled={decidingSlip}
                        onClick={() => void handleDecideSlip('approve')}
                      >
                        {decidingSlip ? 'Applying…' : `Approve & Save to ${createdSlip.approval.targetPath}`}
                      </Button>
                    </div>
                  </>
                )}

                {slipConflict && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={creatingSlip}
                    onClick={() => {
                      setCreatedSlip(null);
                      void handleCreateSlip();
                    }}
                  >
                    Rebase onto Latest practice.md
                  </Button>
                )}

                {createdSlip.approval.status === 'approved' && onClose && (
                  <Button variant="primary" onClick={onClose}>
                    Done
                  </Button>
                )}

                {createdSlip.approval.status === 'rejected' && (
                  <Button variant="secondary" size="sm" onClick={() => setCreatedSlip(null)}>
                    Back to Curate Positions
                  </Button>
                )}
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
