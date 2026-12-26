import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalRequest,
  ConnectorStatus,
  InteractionMode,
  MatterLocality,
  ProviderCapabilityReport,
} from '@counsel-os/contracts';
import { CounselClient } from './client';

interface MatterSummary {
  id: string;
  title: string;
  stage: 'intake' | 'working' | 'closed';
  locality: MatterLocality;
  interactionMode: InteractionMode;
  counterparty: string | null;
  updatedAt: string;
}

interface ThreadSummary {
  id: string;
  matterId: string | null;
  title: string;
}

interface WorkspaceFile {
  path: string;
  kind: 'file' | 'dir';
  size: number;
}

interface ChatItem {
  id: string;
  role: 'user' | 'assistant' | 'error' | 'artifact' | 'citation';
  text: string;
  meta?: Record<string, unknown>;
}

interface DocketReport {
  asOf: string;
  windowDays: number;
  overdue: Array<{ matterId: string; date: string; action: string }>;
  dueSoon: Array<{ matterId: string; date: string; action: string }>;
  upcoming: Array<{ matterId: string; date: string; action: string }>;
  malformed: Array<{ matterId: string; date: string; action: string }>;
}

type ActiveSurface = 'matter' | 'practice' | 'docket' | 'approvals' | 'models' | 'connectors';

export function App({ client }: { client: CounselClient }) {
  const [connected, setConnected] = useState(false);
  const [surface, setSurface] = useState<ActiveSurface>('matter');
  const [matters, setMatters] = useState<MatterSummary[]>([]);
  const [activeMatterId, setActiveMatterId] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [matterFiles, setMatterFiles] = useState<WorkspaceFile[]>([]);
  const [selectedDocPath, setSelectedDocPath] = useState<string | null>(null);
  const [docPreview, setDocPreview] = useState<string>('');
  const [qaSummary, setQaSummary] = useState<string>('');
  const [chatItems, setChatItems] = useState<ChatItem[]>([]);
  const [draft, setDraft] = useState('');
  const [runningRunId, setRunningRunId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [connectors, setConnectors] = useState<ConnectorStatus[]>([]);
  const [providers, setProviders] = useState<Array<{ id: string; vendor: string; locality: string }>>([]);
  const [selectedProvider, setSelectedProvider] = useState<string>('');
  const [probeReports, setProbeReports] = useState<ProviderCapabilityReport[]>([]);
  const [docket, setDocket] = useState<DocketReport | null>(null);

  const [practiceText, setPracticeText] = useState('');
  const [practiceVersion, setPracticeVersion] = useState<string | null>(null);
  const [practiceStatus, setPracticeStatus] = useState('');

  // Quick modals/forms
  const [newMatterTitle, setNewMatterTitle] = useState('');
  const [newMatterCounterparty, setNewMatterCounterparty] = useState('');
  const [newMatterLocal, setNewMatterLocal] = useState(false);
  const [showNewMatter, setShowNewMatter] = useState(false);

  // Provider setup form
  const [cfgProviderId, setCfgProviderId] = useState('openai/gpt-5');
  const [cfgApiKey, setCfgApiKey] = useState('');
  const [cfgBaseUrl, setCfgBaseUrl] = useState('');
  const [cfgMessage, setCfgMessage] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeMatter = useMemo(
    () => matters.find(m => m.id === activeMatterId) ?? null,
    [matters, activeMatterId],
  );
  const pendingApprovals = useMemo(
    () => approvals.filter(a => a.status === 'pending'),
    [approvals],
  );

  async function refreshAll() {
    const [info, mList, aList, cList] = await Promise.all([
      client.call<{ providers: Array<{ id: string; vendor: string; locality: string }> }>('workspace.info'),
      client.call<MatterSummary[]>('matters.list'),
      client.call<ApprovalRequest[]>('approvals.list'),
      client.call<ConnectorStatus[]>('connectors.list'),
    ]);
    setProviders(info.providers);
    if (!selectedProvider && info.providers[0]) setSelectedProvider(info.providers[0].id);
    setMatters(mList);
    setApprovals(aList);
    setConnectors(cList);
    if (!activeMatterId && mList[0]) {
      setActiveMatterId(mList[0].id);
    }
  }

  async function loadMatterDetail(matterId: string) {
    const detail = await client.call<{
      matter: MatterSummary;
      files: WorkspaceFile[];
      threads: ThreadSummary[];
    }>('matters.get', { id: matterId });
    setMatterFiles(detail.files);
    setThreads(detail.threads);
    const nextThread = detail.threads[0]?.id ?? null;
    setActiveThreadId(nextThread);
    if (nextThread) await loadThreadEvents(nextThread);
    else setChatItems([]);
  }

  async function loadThreadEvents(threadId: string) {
    const res = await client.call<{
      events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
    }>('threads.get', { id: threadId });
    const items: ChatItem[] = [];
    for (const ev of res.events) {
      if (ev.type === 'user') {
        items.push({ id: `u-${ev.seq}`, role: 'user', text: String(ev.payload['content'] ?? '') });
      } else if (ev.type === 'assistant') {
        items.push({ id: `a-${ev.seq}`, role: 'assistant', text: String(ev.payload['content'] ?? '') });
      } else if (ev.type === 'error') {
        items.push({ id: `e-${ev.seq}`, role: 'error', text: String(ev.payload['message'] ?? 'Error') });
      } else if (ev.type === 'artifact') {
        items.push({
          id: `art-${ev.seq}`,
          role: 'artifact',
          text: String(ev.payload['path'] ?? ''),
          meta: ev.payload,
        });
      } else if (ev.type === 'citation') {
        items.push({
          id: `cit-${ev.seq}`,
          role: 'citation',
          text: String(ev.payload['title'] ?? ''),
          meta: ev.payload,
        });
      }
    }
    setChatItems(items);
  }

  useEffect(() => {
    let mounted = true;
    const unsub = client.onNotification(notif => {
      if (!mounted) return;
      if (notif.event === 'run.event') {
        const p = notif.payload as { threadId: string; runId: string; event: { type: string; text?: string; message?: string; path?: string; title?: string; url?: string } };
        if (p.threadId !== activeThreadId) return;
        if (p.event.type === 'text' && p.event.text) {
          setChatItems(prev => {
            const last = prev[prev.length - 1];
            if (last && last.id === `stream-${p.runId}`) {
              return [...prev.slice(0, -1), { ...last, text: last.text + p.event.text }];
            }
            return [...prev, { id: `stream-${p.runId}`, role: 'assistant', text: p.event.text! }];
          });
        } else if (p.event.type === 'error') {
          setChatItems(prev => [...prev, { id: `err-${Date.now()}`, role: 'error', text: p.event.message ?? 'Error' }]);
        } else if (p.event.type === 'artifact') {
          setChatItems(prev => [...prev, { id: `art-${Date.now()}`, role: 'artifact', text: p.event.path ?? '', meta: p.event as Record<string, unknown> }]);
          if (activeMatterId) void loadMatterDetail(activeMatterId);
        } else if (p.event.type === 'citation') {
          setChatItems(prev => [...prev, { id: `cit-${Date.now()}`, role: 'citation', text: p.event.title ?? '', meta: p.event as Record<string, unknown> }]);
        }
      } else if (notif.event === 'run.finished') {
        setRunningRunId(null);
      } else if (notif.event === 'approval.created' || notif.event === 'approval.decided') {
        void client.call<ApprovalRequest[]>('approvals.list').then(setApprovals);
      } else if (notif.event === 'matter.created' || notif.event === 'matter.updated') {
        void client.call<MatterSummary[]>('matters.list').then(setMatters);
      }
    });

    client
      .connect()
      .then(() => {
        if (!mounted) return;
        setConnected(true);
        return refreshAll();
      })
      .catch(() => {
        if (mounted) setConnected(false);
      });

    return () => {
      mounted = false;
      unsub();
    };
  }, [client, activeThreadId, activeMatterId]);

  useEffect(() => {
    if (activeMatterId) void loadMatterDetail(activeMatterId);
  }, [activeMatterId]);

  useEffect(() => {
    if (surface === 'practice') {
      void client.getPractice().then(p => {
        setPracticeText(p.content);
        setPracticeVersion(p.version);
      });
    } else if (surface === 'docket') {
      void client.call<DocketReport>('docket.sweep', { windowDays: 60 }).then(setDocket);
    } else if (surface === 'models') {
      void client.call<ProviderCapabilityReport[]>('providers.probe').then(setProbeReports);
    }
  }, [surface]);

  async function handleCreateMatter(e: React.FormEvent) {
    e.preventDefault();
    if (!newMatterTitle.trim()) return;
    const created = await client.call<MatterSummary>('matters.create', {
      title: newMatterTitle.trim(),
      ...(newMatterCounterparty.trim() ? { counterparty: newMatterCounterparty.trim() } : {}),
      locality: newMatterLocal ? 'local_only' : 'standard',
    });
    setNewMatterTitle('');
    setNewMatterCounterparty('');
    setNewMatterLocal(false);
    setShowNewMatter(false);
    setMatters(prev => [created, ...prev]);
    setActiveMatterId(created.id);
    setSurface('matter');
  }

  async function handleSend(e?: React.FormEvent) {
    e?.preventDefault();
    const message = draft.trim();
    if (!message || runningRunId) return;
    let threadId = activeThreadId;
    if (!threadId) {
      const created = await client.call<ThreadSummary>('threads.create', {
        title: message.slice(0, 60),
        ...(activeMatterId ? { matterId: activeMatterId } : {}),
      });
      threadId = created.id;
      setActiveThreadId(threadId);
      setThreads(prev => [created, ...prev]);
    }
    setDraft('');
    setChatItems(prev => [...prev, { id: `local-u-${Date.now()}`, role: 'user', text: message }]);
    try {
      const { runId } = await client.call<{ runId: string }>('runs.start', {
        threadId,
        message,
        ...(selectedProvider ? { providerId: selectedProvider } : {}),
      });
      setRunningRunId(runId);
    } catch (err) {
      setChatItems(prev => [
        ...prev,
        { id: `err-${Date.now()}`, role: 'error', text: err instanceof Error ? err.message : String(err) },
      ]);
    }
  }

  async function handleUploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    let targetMatterId = activeMatterId;
    if (!targetMatterId) {
      const created = await client.call<MatterSummary>('matters.create', {
        title: files[0]!.name.replace(/\.[^.]+$/, ''),
      });
      targetMatterId = created.id;
      setMatters(prev => [created, ...prev]);
      setActiveMatterId(created.id);
    }
    for (const f of Array.from(files)) {
      const uploaded = await client.uploadFile(targetMatterId, f);
      setSelectedDocPath(uploaded.path);
      await loadDocumentPreview(uploaded.path);
    }
    await loadMatterDetail(targetMatterId);
  }

  async function loadDocumentPreview(path: string) {
    setSelectedDocPath(path);
    setQaSummary('');
    try {
      const extracted = await client.call<{ body: string | null }>('documents.extract', { path });
      setDocPreview(extracted.body ?? '(No extractable text)');
    } catch (err) {
      setDocPreview(err instanceof Error ? err.message : 'Preview unavailable');
    }
  }

  async function runMechanicalQa(path: string) {
    try {
      const report = await client.call<{ findings?: Array<{ category: string; detail: string }> }>('documents.check', { path });
      const count = report.findings?.length ?? 0;
      setQaSummary(
        count === 0
          ? 'No mechanical defects found (definitions, cross-references, exhibits look clean).'
          : `${count} mechanical findings:\n${report.findings!.slice(0, 12).map(f => `• [${f.category}] ${f.detail}`).join('\n')}`,
      );
    } catch (err) {
      setQaSummary(err instanceof Error ? err.message : 'QA check failed');
    }
  }

  async function handleOpenOrDownload(path: string) {
    if (window.counselDesktop) {
      const res = await window.counselDesktop.openFile(path);
      if (res.ok) return;
    }
    const blob = await client.downloadFile(path);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = path.split('/').pop() ?? 'document.docx';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleSaveProvider(e: React.FormEvent) {
    e.preventDefault();
    setCfgMessage('');
    try {
      const res = await client.call<{ id: string; locality: string }>('providers.configure', {
        id: cfgProviderId.trim(),
        ...(cfgApiKey.trim() ? { apiKey: cfgApiKey.trim() } : {}),
        ...(cfgBaseUrl.trim() ? { baseURL: cfgBaseUrl.trim() } : {}),
        makeDefault: true,
      });
      setCfgApiKey('');
      setCfgMessage(`Connected ${res.id} (${res.locality}). Saved securely.`);
      await refreshAll();
      setSelectedProvider(res.id);
      setProbeReports(await client.call<ProviderCapabilityReport[]>('providers.probe'));
    } catch (err) {
      setCfgMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span>Counsel OS</span>
          <span className="brand-badge">{connected ? 'Local Engine Connected' : 'Connecting…'}</span>
        </div>
        <div className="topbar-controls">
          <select
            className="select"
            aria-label="Active Model"
            value={selectedProvider}
            onChange={e => setSelectedProvider(e.target.value)}
          >
            {providers.length === 0 && <option value="">No model configured</option>}
            {providers.map(p => (
              <option key={p.id} value={p.id}>
                {p.id} ({p.locality})
              </option>
            ))}
          </select>

          {activeMatter && (
            <>
              <select
                className="select"
                aria-label="Matter Privacy"
                value={activeMatter.locality}
                onChange={async e => {
                  const locality = e.target.value as MatterLocality;
                  const updated = await client.call<MatterSummary>('matters.updatePolicy', {
                    id: activeMatter.id,
                    locality,
                  });
                  setMatters(prev => prev.map(m => (m.id === updated.id ? updated : m)));
                }}
              >
                <option value="standard">Standard Cloud</option>
                <option value="enterprise_only">Enterprise Cloud Only</option>
                <option value="local_only">🔒 Keep on My Computer (Local Only)</option>
              </select>

              <select
                className="select"
                aria-label="Interaction Mode"
                value={activeMatter.interactionMode}
                onChange={async e => {
                  const interactionMode = e.target.value as InteractionMode;
                  const updated = await client.call<MatterSummary>('matters.updatePolicy', {
                    id: activeMatter.id,
                    interactionMode,
                  });
                  setMatters(prev => prev.map(m => (m.id === updated.id ? updated : m)));
                }}
              >
                <option value="working">Working</option>
                <option value="supervised">Supervised Approvals</option>
                <option value="advisory">Read-Only Advisory</option>
              </select>
            </>
          )}

          <button className="btn btn-sm" onClick={() => setSurface('models')}>
            Models &amp; Keys
          </button>
        </div>
      </header>

      <div className="workbench">
        <aside className="rail">
          <div>
            <div className="rail-section-title">
              <span>Matters</span>
              <button className="btn btn-sm" onClick={() => setShowNewMatter(v => !v)}>
                + New
              </button>
            </div>
            {showNewMatter && (
              <form className="card" style={{ marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 6 }} onSubmit={handleCreateMatter}>
                <input
                  className="input"
                  placeholder="Matter name (e.g. Acme MSA)"
                  value={newMatterTitle}
                  onChange={e => setNewMatterTitle(e.target.value)}
                />
                <input
                  className="input"
                  placeholder="Counterparty (optional)"
                  value={newMatterCounterparty}
                  onChange={e => setNewMatterCounterparty(e.target.value)}
                />
                <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={newMatterLocal} onChange={e => setNewMatterLocal(e.target.checked)} />
                  Keep on my computer (Local Only)
                </label>
                <button className="btn btn-primary btn-sm" type="submit">
                  Create Matter
                </button>
              </form>
            )}
            {matters.map(m => (
              <button
                key={m.id}
                className={`rail-item ${surface === 'matter' && activeMatterId === m.id ? 'active' : ''}`}
                onClick={() => {
                  setActiveMatterId(m.id);
                  setSurface('matter');
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.title}</span>
                {m.locality === 'local_only' && <span className="pill pill-local">Local</span>}
                {m.locality === 'enterprise_only' && <span className="pill pill-enterprise">Ent</span>}
              </button>
            ))}
          </div>

          <div>
            <div className="rail-section-title">
              <span>Practice</span>
            </div>
            <button className={`rail-item ${surface === 'practice' ? 'active' : ''}`} onClick={() => setSurface('practice')}>
              Your Practice
            </button>
            <button className={`rail-item ${surface === 'docket' ? 'active' : ''}`} onClick={() => setSurface('docket')}>
              Deadlines &amp; Docket
            </button>
            <button className={`rail-item ${surface === 'approvals' ? 'active' : ''}`} onClick={() => setSurface('approvals')}>
              <span>Review Slips</span>
              {pendingApprovals.length > 0 && <span className="pill pill-warn">{pendingApprovals.length}</span>}
            </button>
          </div>

          <div>
            <div className="rail-section-title">
              <span>Connectors</span>
            </div>
            <button className={`rail-item ${surface === 'connectors' ? 'active' : ''}`} onClick={() => setSurface('connectors')}>
              <span>Law &amp; Cloud Sources</span>
              <span className="muted">{connectors.filter(c => c.enabled).length} on</span>
            </button>
          </div>
        </aside>

        <main className="center-pane">
          {surface === 'matter' && (
            <>
              <div className="pane-header">
                <div>
                  <h2>{activeMatter ? activeMatter.title : 'Welcome to Counsel OS'}</h2>
                  <div className="muted">
                    {activeMatter?.counterparty ? `Counterparty: ${activeMatter.counterparty}` : 'Drop a Word (.docx) or PDF contract to begin'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {threads.length > 1 && (
                    <select
                      className="select"
                      value={activeThreadId ?? ''}
                      onChange={e => {
                        setActiveThreadId(e.target.value);
                        void loadThreadEvents(e.target.value);
                      }}
                    >
                      {threads.map(t => (
                        <option key={t.id} value={t.id}>
                          {t.title}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      const created = await client.call<ThreadSummary>('threads.create', {
                        title: 'New conversation',
                        ...(activeMatterId ? { matterId: activeMatterId } : {}),
                      });
                      setThreads(prev => [created, ...prev]);
                      setActiveThreadId(created.id);
                      setChatItems([]);
                    }}
                  >
                    + New Chat
                  </button>
                </div>
              </div>

              <div className="messages">
                {providers.length === 0 && (
                  <div className="card">
                    <strong>Connect an AI model to get started.</strong>
                    <p className="muted">
                      Counsel OS works with OpenAI, Anthropic, Google Gemini, local Ollama / LM Studio, or firm cloud accounts (Azure, Bedrock, Vertex).
                    </p>
                    <button className="btn btn-primary btn-sm" onClick={() => setSurface('models')}>
                      Set Up a Model →
                    </button>
                  </div>
                )}

                {chatItems.map(item => {
                  if (item.role === 'artifact') {
                    return (
                      <div key={item.id} className="slip-card">
                        <strong>Produced Word Document</strong>
                        <span className="muted">{item.text}</span>
                        <div className="slip-actions">
                          <button className="btn btn-sm" onClick={() => void loadDocumentPreview(item.text)}>
                            Preview in Studio
                          </button>
                          <button className="btn btn-primary btn-sm" onClick={() => void handleOpenOrDownload(item.text)}>
                            {window.counselDesktop ? 'Open in Word' : 'Download .docx'}
                          </button>
                        </div>
                      </div>
                    );
                  }
                  if (item.role === 'citation') {
                    const url = typeof item.meta?.['url'] === 'string' ? item.meta['url'] : undefined;
                    return (
                      <div key={item.id} className="muted">
                        Verified source: {url ? <a href={url} target="_blank" rel="noreferrer">{item.text} ↗</a> : item.text}
                      </div>
                    );
                  }
                  return (
                    <div key={item.id} className={`msg msg-${item.role}`}>
                      {item.text}
                    </div>
                  );
                })}

                {pendingApprovals
                  .filter(a => !activeThreadId || a.threadId === activeThreadId)
                  .map(approval => (
                    <div key={approval.id} className="slip-card">
                      <div>
                        <strong>Review Slip · {approval.kind.replace('_', ' ')}</strong>
                        {approval.targetPath && <span className="muted"> ({approval.targetPath})</span>}
                      </div>
                      <div style={{ fontSize: 13.5 }}>{approval.rationale}</div>
                      <div className="slip-actions">
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={async () => {
                            await client.call('approvals.decide', { id: approval.id, decision: 'approve' });
                          }}
                        >
                          Approve
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            await client.call('approvals.decide', { id: approval.id, decision: 'reject' });
                          }}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
              </div>

              <div className="composer-wrap">
                <form
                  className={`composer ${dragOver ? 'dragover' : ''}`}
                  onSubmit={handleSend}
                  onDragOver={e => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={e => {
                    e.preventDefault();
                    setDragOver(false);
                    void handleUploadFiles(e.dataTransfer.files);
                  }}
                >
                  <textarea
                    placeholder="Ask Counsel OS to review a contract, draft counter-language, verify a statute, or redline a Word doc…"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void handleSend();
                    }}
                  />
                  <div className="composer-bar">
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".docx,.pdf,.md,.txt,.png,.jpg,.jpeg,.webp"
                        style={{ display: 'none' }}
                        onChange={e => void handleUploadFiles(e.target.files)}
                      />
                      <button type="button" className="btn btn-sm" onClick={() => fileInputRef.current?.click()}>
                        Attach Document
                      </button>
                      <span className="muted">⌘↵ to send · drop .docx / .pdf anywhere here</span>
                    </div>
                    {runningRunId ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void client.call('runs.cancel', { runId: runningRunId })}
                      >
                        Stop
                      </button>
                    ) : (
                      <button type="submit" className="btn btn-primary btn-sm" disabled={!draft.trim()}>
                        Send
                      </button>
                    )}
                  </div>
                </form>
              </div>
            </>
          )}

          {surface === 'practice' && (
            <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Your Practice</h2>
                  <div className="muted">
                    One plain-language document describing your role, standards, drafting voice, and escalation thresholds.
                  </div>
                </div>
                <button
                  className="btn btn-primary"
                  onClick={async () => {
                    try {
                      const saved = await client.savePractice(practiceText, practiceVersion);
                      setPracticeVersion(saved.version);
                      setPracticeStatus('Saved.');
                    } catch (err) {
                      setPracticeStatus(err instanceof Error ? err.message : 'Save failed');
                    }
                  }}
                >
                  Save Practice
                </button>
              </div>
              {practiceStatus && <div className="muted">{practiceStatus}</div>}
              <textarea
                className="editor-area"
                value={practiceText}
                onChange={e => setPracticeText(e.target.value)}
              />
            </div>
          )}

          {surface === 'docket' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Deadlines &amp; Docket</h2>
              {docket && (
                <>
                  <div className="muted">
                    As of {docket.asOf} ({docket.windowDays}-day window)
                  </div>
                  {(['overdue', 'dueSoon', 'upcoming', 'malformed'] as const).map(group => (
                    <div key={group} className="card">
                      <strong style={{ textTransform: 'capitalize' }}>
                        {group === 'dueSoon' ? 'Due Soon' : group} ({docket[group].length})
                      </strong>
                      {docket[group].length === 0 ? (
                        <div className="muted" style={{ marginTop: 6 }}>None</div>
                      ) : (
                        <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                          {docket[group].map((item, idx) => (
                            <li key={idx} style={{ fontSize: 13.5, marginBottom: 4 }}>
                              <strong>{item.date || 'Invalid date'}</strong> — {item.matterId}: {item.action}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {surface === 'approvals' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Review Slips</h2>
              {approvals.length === 0 && <div className="muted">No proposed updates yet.</div>}
              {approvals.map(a => (
                <div key={a.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong>{a.targetPath ?? a.kind}</strong>
                    <span className="pill pill-warn">{a.status}</span>
                  </div>
                  <div style={{ fontSize: 13.5 }}>{a.rationale}</div>
                  {a.status === 'pending' && (
                    <div className="slip-actions">
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => void client.call('approvals.decide', { id: a.id, decision: 'approve' })}
                      >
                        Approve
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => void client.call('approvals.decide', { id: a.id, decision: 'reject' })}
                      >
                        Reject
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {surface === 'connectors' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Live Law &amp; Cloud Connectors</h2>
              <div className="muted">
                All cloud connectors automatically pause on matters marked <strong>Keep on My Computer (Local Only)</strong>.
              </div>
              {connectors.map(c => (
                <div key={c.id} className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <strong>{c.name}</strong>{' '}
                    <span className={`pill ${c.connected ? 'pill-local' : 'pill-warn'}`}>
                      {c.connected ? 'Ready' : c.requiresAuth ? 'Needs Sign-In / Token' : 'Optional'}
                    </span>
                    <div className="muted" style={{ marginTop: 4 }}>{c.description}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={c.enabled}
                    onChange={async e => {
                      const updated = await client.call<ConnectorStatus>('connectors.toggle', {
                        id: c.id,
                        enabled: e.target.checked,
                      });
                      setConnectors(prev => prev.map(row => (row.id === updated.id ? updated : row)));
                    }}
                  />
                </div>
              ))}
            </div>
          )}

          {surface === 'models' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Models &amp; Providers</h2>
              <form className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={handleSaveProvider}>
                <strong>Add or Update a Model</strong>
                <input
                  className="input"
                  placeholder="Provider & model (e.g. openai/gpt-5, google/gemini-2.5-pro, anthropic/claude-sonnet-4-5, ollama/qwen3:14b)"
                  value={cfgProviderId}
                  onChange={e => setCfgProviderId(e.target.value)}
                />
                <input
                  className="input"
                  type="password"
                  placeholder="API Key (stored in OS Keychain — leave blank for local Ollama/LM Studio)"
                  value={cfgApiKey}
                  onChange={e => setCfgApiKey(e.target.value)}
                />
                <input
                  className="input"
                  placeholder="Custom Base URL (optional, e.g. http://127.0.0.1:11434 or private gateway)"
                  value={cfgBaseUrl}
                  onChange={e => setCfgBaseUrl(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <button className="btn btn-primary" type="submit">
                    Save &amp; Set Default
                  </button>
                  {cfgMessage && <span className="muted">{cfgMessage}</span>}
                </div>
              </form>

              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong>Detected on This Machine</strong>
                {probeReports.map(r => (
                  <div key={r.vendor} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                    <span>
                      <strong>{r.name}</strong>{' '}
                      <span className={`pill ${r.locality === 'local' ? 'pill-local' : 'pill-enterprise'}`}>{r.locality}</span>
                    </span>
                    <span className="muted">{r.statusMessage}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </main>

        <section className="studio-pane">
          <div className="pane-header">
            <h2>Document Studio</h2>
            {selectedDocPath && (
              <button className="btn btn-sm" onClick={() => void handleOpenOrDownload(selectedDocPath)}>
                {window.counselDesktop ? 'Open in Word' : 'Download'}
              </button>
            )}
          </div>
          <div className="studio-body">
            <div>
              <div className="rail-section-title" style={{ padding: 0 }}>
                <span>Matter Documents</span>
              </div>
              {matterFiles.length === 0 ? (
                <div className="muted">Upload a .docx or .pdf to inspect and redline it here.</div>
              ) : (
                matterFiles
                  .filter(f => f.kind === 'file')
                  .map(f => (
                    <button
                      key={f.path}
                      className={`rail-item ${selectedDocPath === f.path ? 'active' : ''}`}
                      onClick={() => void loadDocumentPreview(f.path)}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {f.path.split('/').slice(-2).join('/')}
                      </span>
                    </button>
                  ))
              )}
            </div>

            {selectedDocPath && (
              <>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-sm" onClick={() => void runMechanicalQa(selectedDocPath)}>
                    Run Mechanical QA
                  </button>
                </div>
                {qaSummary && (
                  <div className="card" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
                    {qaSummary}
                  </div>
                )}
                <div className="doc-preview">{docPreview}</div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
