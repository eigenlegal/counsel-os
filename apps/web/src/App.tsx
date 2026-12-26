import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalRequest,
  ConnectorStatus,
  InteractionMode,
  MatterLocality,
  ProviderCapabilityReport,
} from '@counsel-os/contracts';
import { CounselClient, type ConnectionStatus } from './client';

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
  role: 'user' | 'assistant' | 'error' | 'artifact' | 'citation' | 'tool';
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

interface ActiveStreamBuffer {
  runId: string;
  items: ChatItem[];
}

interface ExternalMcpServerItem {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  url?: string;
  enabled: boolean;
  effectiveLocality: 'local' | 'cloud';
  connected: boolean;
  toolCount: number;
  lastError?: string;
}

interface ScoreboardRow {
  providerId: string;
  task: string;
  meanScore: number;
  meanCostUsd: number | null;
  medianMs: number | null;
  samples: number;
}

type ActiveSurface = 'matter' | 'general' | 'practice' | 'docket' | 'approvals' | 'models' | 'connectors';

const VENDOR_PRESETS: Array<{
  prefix: string;
  label: string;
  group: 'hosted' | 'local' | 'enterprise';
  defaultModel: string;
}> = [
  { prefix: 'openai', label: 'OpenAI', group: 'hosted', defaultModel: 'gpt-5' },
  { prefix: 'anthropic', label: 'Anthropic', group: 'hosted', defaultModel: 'claude-sonnet-4-5' },
  { prefix: 'google', label: 'Google Gemini', group: 'hosted', defaultModel: 'gemini-2.5-pro' },
  { prefix: 'ollama', label: 'Ollama (Local)', group: 'local', defaultModel: 'qwen3:14b' },
  { prefix: 'lmstudio', label: 'LM Studio (Local)', group: 'local', defaultModel: 'llama-3.3' },
  { prefix: 'azure', label: 'Azure OpenAI (Enterprise)', group: 'enterprise', defaultModel: 'gpt-5' },
  { prefix: 'bedrock', label: 'Amazon Bedrock (Enterprise)', group: 'enterprise', defaultModel: 'us.anthropic.claude-sonnet-4-5-v1:0' },
  { prefix: 'vertex', label: 'Google Vertex AI (Enterprise)', group: 'enterprise', defaultModel: 'gemini-2.5-pro' },
  { prefix: 'openrouter', label: 'OpenRouter', group: 'hosted', defaultModel: 'openai/gpt-5' },
  { prefix: 'mistral', label: 'Mistral', group: 'hosted', defaultModel: 'mistral-large-latest' },
  { prefix: 'groq', label: 'Groq', group: 'hosted', defaultModel: 'llama-3.3-70b-versatile' },
  { prefix: 'xai', label: 'xAI', group: 'hosted', defaultModel: 'grok-4' },
  { prefix: 'deepseek', label: 'DeepSeek', group: 'hosted', defaultModel: 'deepseek-chat' },
  { prefix: 'openai-compatible', label: 'OpenAI-Compatible Server', group: 'hosted', defaultModel: 'custom-model' },
];

function formatApprovalPreview(approval: ApprovalRequest): string | null {
  if (!approval.proposedContent) return null;
  if (approval.kind === 'tool_call') {
    try {
      const parsed = JSON.parse(approval.proposedContent) as { tool?: string; input?: unknown };
      return `Tool: ${parsed.tool ?? 'unknown'}\nArguments:\n${JSON.stringify(parsed.input ?? {}, null, 2)}`;
    } catch {
      return approval.proposedContent;
    }
  }
  return approval.proposedContent;
}

function eventsToChatItems(
  events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>,
): ChatItem[] {
  const items: ChatItem[] = [];
  for (const ev of events) {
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
  return items;
}

export function App({ client }: { client: CounselClient }) {
  const [connStatus, setConnStatus] = useState<ConnectionStatus>(client.getStatus());
  const [workspaceRoot, setWorkspaceRoot] = useState<string>(client.conn.workspaceRoot ?? '');
  const [surface, setSurface] = useState<ActiveSurface>('matter');
  const [studioOpen, setStudioOpen] = useState(false);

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
  const [runningByThread, setRunningByThread] = useState<Record<string, string>>({});
  const [dragOver, setDragOver] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingPolicyConfirm, setPendingPolicyConfirm] = useState<{
    matterId: string;
    locality: MatterLocality;
  } | null>(null);

  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalFeedback, setApprovalFeedback] = useState<Record<string, string>>({});
  const [connectors, setConnectors] = useState<ConnectorStatus[]>([]);
  const [connectorTokens, setConnectorTokens] = useState<Record<string, string>>({});
  const [connectorMsg, setConnectorMsg] = useState<string>('');
  const [providers, setProviders] = useState<Array<{ id: string; vendor: string; locality: string }>>([]);
  const [selectedProvider, setSelectedProvider] = useState<string>('');
  const [probeReports, setProbeReports] = useState<ProviderCapabilityReport[]>([]);
  const [scoreboard, setScoreboard] = useState<ScoreboardRow[]>([]);
  const [mcpServers, setMcpServers] = useState<ExternalMcpServerItem[]>([]);
  const [mcpId, setMcpId] = useState('');
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'http' | 'stdio'>('http');
  const [mcpTarget, setMcpTarget] = useState('');
  const [mcpMsg, setMcpMsg] = useState('');
  const [oauthClientIds, setOauthClientIds] = useState<Record<string, string>>({});
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchSummary, setBatchSummary] = useState<string>('');
  const [docket, setDocket] = useState<DocketReport | null>(null);

  // Your Practice editor state with unsaved-draft preservation & conflict recovery (M4)
  const [practiceText, setPracticeText] = useState('');
  const [savedPracticeText, setSavedPracticeText] = useState('');
  const [practiceVersion, setPracticeVersion] = useState<string | null>(null);
  const [practiceLoaded, setPracticeLoaded] = useState(false);
  const [practiceConflict, setPracticeConflict] = useState(false);
  const [practiceStatus, setPracticeStatus] = useState('');

  // Quick modals/forms
  const [newMatterTitle, setNewMatterTitle] = useState('');
  const [newMatterCounterparty, setNewMatterCounterparty] = useState('');
  const [newMatterLocal, setNewMatterLocal] = useState(false);
  const [showNewMatter, setShowNewMatter] = useState(false);

  // Structured Provider setup form (H9)
  const [cfgVendor, setCfgVendor] = useState('openai');
  const [cfgModel, setCfgModel] = useState('gpt-5');
  const [cfgApiKey, setCfgApiKey] = useState('');
  const [cfgBaseUrl, setCfgBaseUrl] = useState('');
  const [cfgAzureResource, setCfgAzureResource] = useState('');
  const [cfgAzureApiVersion, setCfgAzureApiVersion] = useState('');
  const [cfgBedrockRegion, setCfgBedrockRegion] = useState('us-east-1');
  const [cfgBedrockAccessKey, setCfgBedrockAccessKey] = useState('');
  const [cfgBedrockSecretKey, setCfgBedrockSecretKey] = useState('');
  const [cfgVertexProject, setCfgVertexProject] = useState('');
  const [cfgVertexLocation, setCfgVertexLocation] = useState('us-central1');
  const [cfgMessage, setCfgMessage] = useState('');
  const [cfgError, setCfgError] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeMatterIdRef = useRef<string | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  const surfaceRef = useRef<ActiveSurface>('matter');
  const matterLoadSeqRef = useRef(0);
  const threadLoadSeqRef = useRef(0);
  const activeStreamsRef = useRef<Map<string, ActiveStreamBuffer>>(new Map());
  const prevStatusRef = useRef<ConnectionStatus>(client.getStatus());

  activeMatterIdRef.current = activeMatterId;
  activeThreadIdRef.current = activeThreadId;
  surfaceRef.current = surface;

  const activeMatter = useMemo(
    () => matters.find(m => m.id === activeMatterId) ?? null,
    [matters, activeMatterId],
  );
  const matterTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of matters) map.set(m.id, m.title);
    return map;
  }, [matters]);
  const pendingApprovals = useMemo(
    () => approvals.filter(a => a.status === 'pending'),
    [approvals],
  );
  const practiceDirty = practiceLoaded && practiceText !== savedPracticeText;
  const activeRunId = activeThreadId ? runningByThread[activeThreadId] ?? null : null;

  const currentVendorReport = useMemo(
    () => probeReports.find(r => r.vendor === cfgVendor),
    [probeReports, cfgVendor],
  );

  function selectMatter(nextMatterId: string | null, nextSurface: ActiveSurface = 'matter') {
    // Synchronously clear prior matter & studio state so stale docs or threads can never appear under the new header (C3, H10).
    matterLoadSeqRef.current += 1;
    threadLoadSeqRef.current += 1;
    activeMatterIdRef.current = nextMatterId;
    activeThreadIdRef.current = null;
    setActiveMatterId(nextMatterId);
    setSurface(nextSurface);
    setThreads([]);
    setActiveThreadId(null);
    setChatItems([]);
    setMatterFiles([]);
    setSelectedDocPath(null);
    setDocPreview('');
    setQaSummary('');
    setBatchSummary('');
    setActionError(null);
    setPendingPolicyConfirm(null);
  }

  async function refreshAll() {
    const [info, mList, aList, cList] = await Promise.all([
      client.call<{
        workspaceRoot?: string;
        defaultProviderId?: string | null;
        providers: Array<{ id: string; vendor: string; locality: string }>;
      }>('workspace.info'),
      client.call<MatterSummary[]>('matters.list'),
      client.call<ApprovalRequest[]>('approvals.list'),
      client.call<ConnectorStatus[]>('connectors.list'),
    ]);
    if (info.workspaceRoot) setWorkspaceRoot(info.workspaceRoot);
    setProviders(info.providers);
    setSelectedProvider(prev => {
      if (prev && info.providers.some(p => p.id === prev)) return prev;
      if (info.defaultProviderId && info.providers.some(p => p.id === info.defaultProviderId)) {
        return info.defaultProviderId;
      }
      return info.providers[0]?.id ?? '';
    });
    setMatters(mList);
    setApprovals(aList);
    setConnectors(cList);
    if (!activeMatterIdRef.current && surfaceRef.current === 'matter' && mList[0]) {
      setActiveMatterId(mList[0].id);
    }
  }

  async function refreshMatterFilesOnly(matterId: string) {
    try {
      const detail = await client.call<{ files: WorkspaceFile[] }>('matters.get', { id: matterId });
      if (activeMatterIdRef.current === matterId) {
        setMatterFiles(detail.files);
      }
    } catch {
      /* ignore transient refresh failure */
    }
  }

  async function loadThreadEvents(threadId: string) {
    const seq = ++threadLoadSeqRef.current;
    const res = await client.call<{
      events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
    }>('threads.get', { id: threadId });
    if (seq !== threadLoadSeqRef.current || activeThreadIdRef.current !== threadId) return;
    const persisted = eventsToChatItems(res.events);
    const liveStream = activeStreamsRef.current.get(threadId);
    setChatItems(liveStream ? [...persisted, ...liveStream.items] : persisted);
  }

  async function loadMatterDetail(matterId: string) {
    const seq = ++matterLoadSeqRef.current;
    const detail = await client.call<{
      matter: MatterSummary;
      files: WorkspaceFile[];
      threads: ThreadSummary[];
    }>('matters.get', { id: matterId });
    // Drop stale response if user switched to another matter while this request was in flight (C3).
    if (seq !== matterLoadSeqRef.current || activeMatterIdRef.current !== matterId) return;
    setMatterFiles(detail.files);
    setThreads(detail.threads);
    const nextThread = detail.threads[0]?.id ?? null;
    activeThreadIdRef.current = nextThread;
    setActiveThreadId(nextThread);
    if (nextThread) await loadThreadEvents(nextThread);
    else setChatItems([]);
  }

  async function loadGeneralThreads() {
    const seq = ++matterLoadSeqRef.current;
    const all = await client.call<ThreadSummary[]>('threads.list');
    if (seq !== matterLoadSeqRef.current || surfaceRef.current !== 'general') return;
    const general = all.filter(t => t.matterId === null);
    setThreads(general);
    const nextThread = general[0]?.id ?? null;
    activeThreadIdRef.current = nextThread;
    setActiveThreadId(nextThread);
    if (nextThread) await loadThreadEvents(nextThread);
    else setChatItems([]);
  }

  // Subscribe once to client status + daemon notifications using refs to avoid stale closures and reconnect loops (H1, H2, H6).
  useEffect(() => {
    let mounted = true;

    const unsubStatus = client.onStatusChange(status => {
      if (!mounted) return;
      const prev = prevStatusRef.current;
      prevStatusRef.current = status;
      setConnStatus(status);
      if (status === 'connected' && prev === 'reconnecting') {
        // Resync state after outage and clear any stale running indicators (H6).
        setRunningByThread({});
        activeStreamsRef.current.clear();
        void refreshAll();
        if (activeThreadIdRef.current) {
          void loadThreadEvents(activeThreadIdRef.current);
        }
      }
    });

    const unsubNotif = client.onNotification(notif => {
      if (!mounted) return;
      if (notif.event === 'run.event') {
        const p = notif.payload as {
          threadId: string;
          runId: string;
          event: { type: string; text?: string; message?: string; path?: string; title?: string; url?: string; name?: string; isError?: boolean };
        };
        let buf = activeStreamsRef.current.get(p.threadId);
        if (!buf || buf.runId !== p.runId) {
          buf = { runId: p.runId, items: [] };
          activeStreamsRef.current.set(p.threadId, buf);
        }
        const ev = p.event;
        if (ev.type === 'text' && ev.text) {
          const last = buf.items[buf.items.length - 1];
          if (last && last.id === `stream-${p.runId}-text-${buf.items.length - 1}` && last.role === 'assistant') {
            buf.items[buf.items.length - 1] = { ...last, text: last.text + ev.text };
          } else {
            buf.items.push({ id: `stream-${p.runId}-text-${buf.items.length}`, role: 'assistant', text: ev.text });
          }
        } else if (ev.type === 'tool_call' && ev.name) {
          buf.items.push({ id: `tool-${p.runId}-${buf.items.length}`, role: 'tool', text: `Running ${ev.name}…` });
        } else if (ev.type === 'tool_result' && ev.name) {
          buf.items.push({
            id: `toolr-${p.runId}-${buf.items.length}`,
            role: 'tool',
            text: ev.isError ? `${ev.name} reported an issue` : `Finished ${ev.name}`,
          });
        } else if (ev.type === 'error') {
          buf.items.push({ id: `err-${p.runId}-${buf.items.length}`, role: 'error', text: ev.message ?? 'Run failed' });
        } else if (ev.type === 'artifact') {
          buf.items.push({
            id: `art-${p.runId}-${buf.items.length}`,
            role: 'artifact',
            text: ev.path ?? '',
            meta: ev as Record<string, unknown>,
          });
          // Refresh ONLY the file list — never wipe live streamed text in chatItems (H2).
          if (activeMatterIdRef.current) void refreshMatterFilesOnly(activeMatterIdRef.current);
        } else if (ev.type === 'citation') {
          buf.items.push({
            id: `cit-${p.runId}-${buf.items.length}`,
            role: 'citation',
            text: ev.title ?? '',
            meta: ev as Record<string, unknown>,
          });
        }

        if (p.threadId === activeThreadIdRef.current) {
          const snapshot = [...buf.items];
          setChatItems(prev => {
            const withoutOldStream = prev.filter(item => !item.id.startsWith(`stream-${p.runId}-`) && !item.id.startsWith(`tool-${p.runId}-`) && !item.id.startsWith(`toolr-${p.runId}-`) && !item.id.startsWith(`err-${p.runId}-`) && !item.id.startsWith(`art-${p.runId}-`) && !item.id.startsWith(`cit-${p.runId}-`));
            return [...withoutOldStream, ...snapshot];
          });
        }
      } else if (notif.event === 'run.finished') {
        const finished = notif.payload as { id?: string; threadId?: string; status?: string; error?: string | null };
        const tid = finished.threadId;
        if (tid) {
          activeStreamsRef.current.delete(tid);
          setRunningByThread(prev => {
            if (!(tid in prev)) return prev;
            const next = { ...prev };
            delete next[tid];
            return next;
          });
          if (tid === activeThreadIdRef.current) {
            void loadThreadEvents(tid).then(() => {
              if (finished.error) {
                setChatItems(prev =>
                  prev.some(i => i.role === 'error' && i.text === finished.error)
                    ? prev
                    : [...prev, { id: `fin-err-${Date.now()}`, role: 'error', text: finished.error! }],
                );
              }
            });
          }
        } else {
          setRunningByThread({});
        }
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
        setConnStatus('connected');
        return refreshAll();
      })
      .catch(() => {
        if (mounted) setConnStatus(client.getStatus());
      });

    return () => {
      mounted = false;
      unsubStatus();
      unsubNotif();
    };
  }, [client]);

  useEffect(() => {
    if (surface === 'matter' && activeMatterId) {
      void loadMatterDetail(activeMatterId);
    } else if (surface === 'general') {
      void loadGeneralThreads();
    }
  }, [activeMatterId, surface]);

  useEffect(() => {
    if (surface === 'practice') {
      // Preserve unsaved edits when switching tabs (M4).
      if (!practiceDirty) {
        void client.getPractice().then(p => {
          setPracticeText(p.content);
          setSavedPracticeText(p.content);
          setPracticeVersion(p.version);
          setPracticeLoaded(true);
          setPracticeConflict(false);
        });
      }
    } else if (surface === 'docket') {
      void client.call<DocketReport>('docket.sweep', { windowDays: 60 }).then(setDocket);
    } else if (surface === 'models') {
      void client.call<ProviderCapabilityReport[]>('providers.probe').then(setProbeReports);
      void client.call<{ rows: ScoreboardRow[] }>('evals.scoreboard').then(r => setScoreboard(r.rows));
    } else if (surface === 'connectors') {
      void client.call<ExternalMcpServerItem[]>('mcp.list').then(setMcpServers);
    }
  }, [surface]);

  async function handleCreateMatter(e: React.FormEvent) {
    e.preventDefault();
    if (!newMatterTitle.trim()) return;
    setActionError(null);
    try {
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
      selectMatter(created.id, 'matter');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function sendPromptToThread(message: string, overrideThreadId?: string) {
    const expectedMatterId = surface === 'general' ? null : activeMatterIdRef.current;
    let threadId = overrideThreadId ?? activeThreadIdRef.current;
    if (!threadId) {
      const created = await client.call<ThreadSummary>('threads.create', {
        title: message.slice(0, 60),
        ...(expectedMatterId ? { matterId: expectedMatterId } : {}),
      });
      threadId = created.id;
      activeThreadIdRef.current = threadId;
      setActiveThreadId(threadId);
      setThreads(prev => [created, ...prev]);
    }
    setChatItems(prev => [...prev, { id: `local-u-${Date.now()}`, role: 'user', text: message }]);
    try {
      const { runId } = await client.call<{ runId: string }>('runs.start', {
        threadId,
        message,
        expectedMatterId,
        ...(selectedProvider ? { providerId: selectedProvider } : {}),
      });
      if (runId) {
        setRunningByThread(prev => ({ ...prev, [threadId!]: runId }));
      }
    } catch (err) {
      setChatItems(prev => [
        ...prev,
        { id: `err-${Date.now()}`, role: 'error', text: err instanceof Error ? err.message : String(err) },
      ]);
    }
  }

  async function handleSend(e?: React.FormEvent) {
    e?.preventDefault();
    const message = draft.trim();
    if (!message || activeRunId) return;
    setDraft('');
    await sendPromptToThread(message);
  }

  async function handleUploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setActionError(null);
    try {
      let targetMatterId = activeMatterIdRef.current;
      if (!targetMatterId) {
        const created = await client.call<MatterSummary>('matters.create', {
          title: files[0]!.name.replace(/\.[^.]+$/, ''),
        });
        targetMatterId = created.id;
        setMatters(prev => [created, ...prev]);
        selectMatter(created.id, 'matter');
      }
      let lastUploadedPath: string | null = null;
      for (const f of Array.from(files)) {
        const uploaded = await client.uploadFile(targetMatterId, f);
        lastUploadedPath = uploaded.path;
      }
      // Only update UI / studio if the user is STILL viewing the same matter (C3, H10).
      if (activeMatterIdRef.current === targetMatterId) {
        await refreshMatterFilesOnly(targetMatterId);
        if (lastUploadedPath) {
          await loadDocumentPreview(lastUploadedPath);
        }
      }
    } catch (err) {
      setActionError(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function loadDocumentPreview(path: string) {
    setSelectedDocPath(path);
    setStudioOpen(true);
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
    setActionError(null);
    try {
      if (window.counselDesktop) {
        const res = await window.counselDesktop.openFile(path);
        if (res.ok) return;
        setActionError(res.error ?? 'Could not open file in external app.');
        return;
      }
      const blob = await client.downloadFile(path);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = path.split('/').pop() ?? 'document.docx';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function applyMatterLocality(matterId: string, locality: MatterLocality) {
    setActionError(null);
    setPendingPolicyConfirm(null);
    try {
      const updated = await client.call<MatterSummary>('matters.updatePolicy', {
        id: matterId,
        locality,
      });
      setMatters(prev => prev.map(m => (m.id === updated.id ? updated : m)));
    } catch (err) {
      setActionError(`Could not update matter privacy: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleDecideApproval(approval: ApprovalRequest, decision: 'approve' | 'reject', autoContinue = false) {
    setActionError(null);
    try {
      const res = await client.call<{ approval: ApprovalRequest; conflict?: boolean }>('approvals.decide', {
        id: approval.id,
        decision,
      });
      if (res.conflict || res.approval.status === 'conflict') {
        setApprovalFeedback(prev => ({
          ...prev,
          [approval.id]:
            'Conflict: the target file was modified on disk after this proposal was created. No changes were written.',
        }));
      } else {
        setApprovalFeedback(prev => ({
          ...prev,
          [approval.id]: decision === 'approve' ? 'Approved and applied.' : 'Rejected.',
        }));
        if (autoContinue && decision === 'approve' && approval.kind === 'tool_call') {
          await sendPromptToThread(
            'Approved. Please proceed with the approved action now.',
            approval.threadId,
          );
        }
      }
      const next = await client.call<ApprovalRequest[]>('approvals.list');
      setApprovals(next);
    } catch (err) {
      setApprovalFeedback(prev => ({
        ...prev,
        [approval.id]: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  async function handleSaveProvider(e: React.FormEvent) {
    e.preventDefault();
    setCfgMessage('');
    setCfgError(false);
    const providerId = `${cfgVendor}/${cfgModel.trim()}`;
    const extra: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    if (cfgVendor === 'azure') {
      if (cfgAzureResource.trim()) extra['resourceName'] = cfgAzureResource.trim();
      if (cfgAzureApiVersion.trim()) extra['apiVersion'] = cfgAzureApiVersion.trim();
      if (cfgApiKey.trim()) secrets['apiKey'] = cfgApiKey.trim();
    } else if (cfgVendor === 'bedrock') {
      if (cfgBedrockRegion.trim()) extra['region'] = cfgBedrockRegion.trim();
      if (cfgBedrockAccessKey.trim()) secrets['accessKeyId'] = cfgBedrockAccessKey.trim();
      if (cfgBedrockSecretKey.trim()) secrets['secretAccessKey'] = cfgBedrockSecretKey.trim();
    } else if (cfgVendor === 'vertex') {
      if (cfgVertexProject.trim()) extra['project'] = cfgVertexProject.trim();
      if (cfgVertexLocation.trim()) extra['location'] = cfgVertexLocation.trim();
    }

    try {
      const res = await client.call<{ id: string; locality: string }>('providers.configure', {
        id: providerId,
        ...(cfgApiKey.trim() ? { apiKey: cfgApiKey.trim() } : {}),
        ...(cfgBaseUrl.trim() ? { baseURL: cfgBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        makeDefault: true,
      });
      setCfgApiKey('');
      setCfgBedrockAccessKey('');
      setCfgBedrockSecretKey('');
      setCfgError(false);
      setCfgMessage(`Connected ${res.id} (${res.locality}). Saved securely.`);
      await refreshAll();
      setSelectedProvider(res.id);
      setProbeReports(await client.call<ProviderCapabilityReport[]>('providers.probe'));
    } catch (err) {
      setCfgError(true);
      setCfgMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveConnectorSecret(id: 'courtlistener' | 'brave' | 'tavily' | 'exa') {
    setConnectorMsg('');
    try {
      const next = await client.call<ConnectorStatus[]>('connectors.setSecret', {
        id,
        secret: connectorTokens[id] ?? '',
      });
      setConnectors(next);
      setConnectorTokens(prev => ({ ...prev, [id]: '' }));
      setConnectorMsg(`Saved credential for ${id}.`);
    } catch (err) {
      setConnectorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAddMcpServer(e: React.FormEvent) {
    e.preventDefault();
    setMcpMsg('');
    try {
      const payload =
        mcpTransport === 'http'
          ? { id: mcpId.trim(), name: mcpName.trim(), transport: 'http', url: mcpTarget.trim(), enabled: true }
          : {
              id: mcpId.trim(),
              name: mcpName.trim(),
              transport: 'stdio',
              command: mcpTarget.trim().split(/\s+/)[0] ?? '',
              args: mcpTarget.trim().split(/\s+/).slice(1),
              enabled: true,
            };
      await client.call('mcp.add', payload);
      setMcpId('');
      setMcpName('');
      setMcpTarget('');
      setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
      setMcpMsg('External MCP server saved.');
    } catch (err) {
      setMcpMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBatchTriageMatterFiles() {
    if (!activeMatterId || batchRunning) return;
    const docs = matterFiles.filter(f => f.kind === 'file' && !f.path.endsWith('/matter.md'));
    if (docs.length === 0) return;
    setBatchRunning(true);
    setBatchSummary('');
    setActionError(null);
    try {
      let threadId = activeThreadIdRef.current;
      if (!threadId) {
        const created = await client.call<ThreadSummary>('threads.create', {
          title: `Batch Triage (${docs.length} files)`,
          matterId: activeMatterId,
        });
        threadId = created.id;
        activeThreadIdRef.current = threadId;
        setActiveThreadId(threadId);
        setThreads(prev => [created, ...prev]);
      }
      const res = await client.call<{
        results: Array<{ label: string; status: string; output?: string; error?: string }>;
      }>('runs.batch', {
        parentThreadId: threadId,
        expectedMatterId: activeMatterId,
        ...(selectedProvider ? { providerId: selectedProvider } : {}),
        items: docs.slice(0, 20).map(f => ({
          label: f.path.split('/').pop() ?? f.path,
          prompt: `Triage "${f.path}" against Your Practice standards. Rate GREEN / YELLOW / RED and list top issues concisely.`,
          task: 'review',
        })),
      });
      if (activeMatterIdRef.current === activeMatterId) {
        setBatchSummary(
          res.results
            .map(r => `• ${r.label} [${r.status}]: ${(r.output ?? r.error ?? '').slice(0, 220)}`)
            .join('\n'),
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchRunning(false);
    }
  }

  const badgeLabel =
    connStatus === 'connected'
      ? 'Local Engine Connected'
      : connStatus === 'reconnecting'
        ? 'Reconnecting…'
        : connStatus === 'connecting'
          ? 'Connecting…'
          : 'Disconnected';

  const badgeClass =
    connStatus === 'connected'
      ? 'brand-badge brand-badge-ok'
      : connStatus === 'reconnecting'
        ? 'brand-badge brand-badge-warn'
        : 'brand-badge';

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span>Counsel OS</span>
          <span className={badgeClass}>{badgeLabel}</span>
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

          {surface === 'matter' && activeMatter && (
            <>
              <select
                className="select"
                aria-label="Matter Privacy"
                value={activeMatter.locality}
                onChange={e => {
                  const nextLocality = e.target.value as MatterLocality;
                  if (activeMatter.locality === 'local_only' && nextLocality !== 'local_only') {
                    setPendingPolicyConfirm({ matterId: activeMatter.id, locality: nextLocality });
                  } else {
                    void applyMatterLocality(activeMatter.id, nextLocality);
                  }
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
                  setActionError(null);
                  try {
                    const updated = await client.call<MatterSummary>('matters.updatePolicy', {
                      id: activeMatter.id,
                      interactionMode,
                    });
                    setMatters(prev => prev.map(m => (m.id === updated.id ? updated : m)));
                  } catch (err) {
                    setActionError(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                <option value="working">Working</option>
                <option value="supervised">Supervised Approvals</option>
                <option value="advisory">Read-Only Advisory</option>
              </select>
            </>
          )}

          <button className="btn btn-sm studio-toggle" onClick={() => setStudioOpen(v => !v)}>
            {studioOpen ? 'Hide Studio' : 'Studio'}
          </button>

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
                onClick={() => selectMatter(m.id, 'matter')}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.title}</span>
                {m.locality === 'local_only' && <span className="pill pill-local">Local</span>}
                {m.locality === 'enterprise_only' && <span className="pill pill-enterprise">Ent</span>}
              </button>
            ))}
            <button
              className={`rail-item ${surface === 'general' ? 'active' : ''}`}
              onClick={() => selectMatter(null, 'general')}
            >
              <span>General Chats</span>
            </button>
          </div>

          <div>
            <div className="rail-section-title">
              <span>Practice</span>
            </div>
            <button className={`rail-item ${surface === 'practice' ? 'active' : ''}`} onClick={() => setSurface('practice')}>
              <span>Your Practice</span>
              {practiceDirty && <span className="pill pill-warn">Unsaved</span>}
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

          {window.counselDesktop && (
            <div className="rail-footer">
              <div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={workspaceRoot}>
                Folder: {workspaceRoot.split('/').pop() || workspaceRoot}
              </div>
              <button
                className="btn btn-sm"
                onClick={() => void window.counselDesktop?.switchWorkspace()}
              >
                Switch Workspace Folder…
              </button>
            </div>
          )}
        </aside>

        <main
          className={`center-pane ${dragOver ? 'dragover' : ''}`}
          onDragOver={e => {
            if (surface === 'matter') {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={e => {
            if (e.currentTarget === e.target) setDragOver(false);
          }}
          onDrop={e => {
            if (surface === 'matter') {
              e.preventDefault();
              setDragOver(false);
              void handleUploadFiles(e.dataTransfer.files);
            }
          }}
        >
          {pendingPolicyConfirm && (
            <div className="banner banner-warn">
              <span>
                Move this matter off <strong>Local Only</strong>? Future messages in this matter will be permitted to use{' '}
                <strong>{pendingPolicyConfirm.locality === 'enterprise_only' ? 'Enterprise Cloud' : 'Standard Cloud'}</strong> models.
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void applyMatterLocality(pendingPolicyConfirm.matterId, pendingPolicyConfirm.locality)}
                >
                  Confirm Change
                </button>
                <button className="btn btn-sm" onClick={() => setPendingPolicyConfirm(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {actionError && (
            <div className="banner banner-danger" role="alert">
              <span>{actionError}</span>
              <button className="btn btn-sm" onClick={() => setActionError(null)}>
                Dismiss
              </button>
            </div>
          )}

          {(surface === 'matter' || surface === 'general') && (
            <>
              <div className="pane-header">
                <div>
                  <h2>
                    {surface === 'general'
                      ? 'General Legal Chats'
                      : activeMatter
                        ? activeMatter.title
                        : 'Welcome to Counsel OS'}
                  </h2>
                  <div className="muted">
                    {surface === 'general'
                      ? 'Quick legal questions not attached to a specific matter'
                      : activeMatter?.counterparty
                        ? `Counterparty: ${activeMatter.counterparty}`
                        : 'Drop a Word (.docx) or PDF contract anywhere in this workspace'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {threads.length > 1 && (
                    <select
                      className="select"
                      value={activeThreadId ?? ''}
                      onChange={e => {
                        const tid = e.target.value;
                        activeThreadIdRef.current = tid;
                        setActiveThreadId(tid);
                        void loadThreadEvents(tid);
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
                        ...(surface === 'matter' && activeMatterId ? { matterId: activeMatterId } : {}),
                      });
                      setThreads(prev => [created, ...prev]);
                      activeThreadIdRef.current = created.id;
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
                  if (item.role === 'tool') {
                    return (
                      <div key={item.id} className="msg-tool">
                        {item.text}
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
                  .map(approval => {
                    const preview = formatApprovalPreview(approval);
                    const fb = approvalFeedback[approval.id];
                    return (
                      <div key={approval.id} className="slip-card">
                        <div>
                          <strong>Review Slip · {approval.kind.replace('_', ' ')}</strong>
                          {approval.targetPath && <span className="muted"> ({approval.targetPath})</span>}
                        </div>
                        <div style={{ fontSize: 13.5 }}>{approval.rationale}</div>
                        {preview && <pre className="slip-preview">{preview}</pre>}
                        {fb && <div className="muted">{fb}</div>}
                        <div className="slip-actions">
                          {approval.kind === 'tool_call' ? (
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={() => void handleDecideApproval(approval, 'approve', true)}
                            >
                              Approve &amp; Continue
                            </button>
                          ) : (
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={() => void handleDecideApproval(approval, 'approve', false)}
                            >
                              Approve &amp; Write File
                            </button>
                          )}
                          <button
                            className="btn btn-sm"
                            onClick={() => void handleDecideApproval(approval, 'reject', false)}
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>

              <div className="composer-wrap">
                <form className={`composer ${dragOver ? 'dragover' : ''}`} onSubmit={handleSend}>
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
                      {surface === 'matter' && (
                        <>
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept=".docx,.pdf,.md,.txt,.png,.jpg,.jpeg,.webp"
                            style={{ display: 'none' }}
                            onChange={e => {
                              void handleUploadFiles(e.target.files);
                              e.target.value = '';
                            }}
                          />
                          <button type="button" className="btn btn-sm" onClick={() => fileInputRef.current?.click()}>
                            Attach Document
                          </button>
                        </>
                      )}
                      <span className="muted">⌘↵ to send · drop .docx / .pdf anywhere in this pane</span>
                    </div>
                    {activeRunId ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void client.call('runs.cancel', { runId: activeRunId })}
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
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Your Practice</h2>
                  <div className="muted">
                    One plain-language document describing your role, standards, drafting voice, and escalation thresholds.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {practiceDirty && (
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setPracticeText(savedPracticeText);
                        setPracticeConflict(false);
                        setPracticeStatus('Reverted unsaved changes.');
                      }}
                    >
                      Revert
                    </button>
                  )}
                  <button
                    className="btn btn-primary"
                    onClick={async () => {
                      setPracticeStatus('');
                      setPracticeConflict(false);
                      try {
                        const saved = await client.savePractice(practiceText, practiceVersion);
                        setPracticeVersion(saved.version);
                        setSavedPracticeText(practiceText);
                        setPracticeStatus('Saved.');
                      } catch (err) {
                        if ((err as Error & { status?: number }).status === 409) {
                          setPracticeConflict(true);
                          setPracticeStatus('Conflict: Your Practice changed on disk while you were editing.');
                        } else {
                          setPracticeStatus(err instanceof Error ? err.message : 'Save failed');
                        }
                      }
                    }}
                  >
                    Save Practice
                  </button>
                </div>
              </div>
              {practiceConflict && (
                <div className="card" style={{ borderColor: '#fde68a', background: 'var(--warn-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 13 }}>
                    Your Practice was updated on disk (for example via an approved Review Slip). Choose how to proceed:
                  </span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        const latest = await client.getPractice();
                        setPracticeText(latest.content);
                        setSavedPracticeText(latest.content);
                        setPracticeVersion(latest.version);
                        setPracticeConflict(false);
                        setPracticeStatus('Reloaded latest copy from disk.');
                      }}
                    >
                      Reload Latest
                    </button>
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={async () => {
                        const latest = await client.getPractice();
                        const saved = await client.savePractice(practiceText, latest.version);
                        setPracticeVersion(saved.version);
                        setSavedPracticeText(practiceText);
                        setPracticeConflict(false);
                        setPracticeStatus('Saved your copy.');
                      }}
                    >
                      Keep My Copy &amp; Save
                    </button>
                  </div>
                </div>
              )}
              {practiceStatus && !practiceConflict && <div className="muted">{practiceStatus}</div>}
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
                              <strong>{item.date || 'Invalid date'}</strong> —{' '}
                              <button
                                className="link-btn"
                                onClick={() => selectMatter(item.matterId, 'matter')}
                              >
                                {matterTitleById.get(item.matterId) ?? item.matterId}
                              </button>
                              : {item.action}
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
              {approvals.map(a => {
                const preview = formatApprovalPreview(a);
                const fb = approvalFeedback[a.id];
                return (
                  <div key={a.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{a.targetPath ?? a.kind.replace('_', ' ')}</strong>
                      <span className={`pill ${a.status === 'approved' ? 'pill-local' : a.status === 'conflict' ? 'pill-danger' : 'pill-warn'}`}>
                        {a.status}
                      </span>
                    </div>
                    <div style={{ fontSize: 13.5 }}>{a.rationale}</div>
                    {preview && <pre className="slip-preview">{preview}</pre>}
                    {fb && <div className="muted">{fb}</div>}
                    {a.status === 'pending' && (
                      <div className="slip-actions">
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleDecideApproval(a, 'approve', a.kind === 'tool_call')}
                        >
                          {a.kind === 'tool_call' ? 'Approve & Continue' : 'Approve & Write File'}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => void handleDecideApproval(a, 'reject', false)}
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {surface === 'connectors' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Live Law &amp; Cloud Connectors</h2>
              <div className="muted">
                All cloud connectors automatically pause on matters marked <strong>Keep on My Computer (Local Only)</strong>.
              </div>
              {connectorMsg && <div className="muted">{connectorMsg}</div>}
              {connectors.map(c => (
                <div key={c.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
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
                  {c.id === 'courtlistener' && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        type="password"
                        placeholder="Free CourtListener API Token (stored in OS Keychain)"
                        value={connectorTokens['courtlistener'] ?? ''}
                        onChange={e => setConnectorTokens(prev => ({ ...prev, courtlistener: e.target.value }))}
                      />
                      <button
                        className="btn btn-sm"
                        onClick={() => void handleSaveConnectorSecret('courtlistener')}
                      >
                        Save Token
                      </button>
                    </div>
                  )}
                  {c.id === 'web_search' && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {(['brave', 'tavily', 'exa'] as const).map(provider => (
                        <div key={provider} style={{ display: 'flex', gap: 4, flex: '1 1 200px' }}>
                          <input
                            className="input"
                            style={{ flex: 1 }}
                            type="password"
                            placeholder={`${provider.toUpperCase()} API Key (optional)`}
                            value={connectorTokens[provider] ?? ''}
                            onChange={e => setConnectorTokens(prev => ({ ...prev, [provider]: e.target.value }))}
                          />
                          <button
                            className="btn btn-sm"
                            onClick={() => void handleSaveConnectorSecret(provider)}
                          >
                            Save
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {(c.id === 'google_drive' || c.id === 'microsoft_365') && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      {c.connected ? (
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            const next = await client.call<ConnectorStatus[]>('connectors.disconnect', { id: c.id });
                            setConnectors(next);
                            setConnectorMsg(`Disconnected ${c.name}.`);
                          }}
                        >
                          Disconnect Account
                        </button>
                      ) : (
                        <>
                          <input
                            className="input"
                            style={{ flex: 1 }}
                            placeholder="OAuth Client ID (or set env var)"
                            value={oauthClientIds[c.id] ?? ''}
                            onChange={e => setOauthClientIds(prev => ({ ...prev, [c.id]: e.target.value }))}
                          />
                          <button
                            className="btn btn-primary btn-sm"
                            onClick={async () => {
                              setConnectorMsg('');
                              try {
                                const res = await client.call<{ authorizeUrl: string }>('connectors.oauthStart', {
                                  id: c.id,
                                  ...(oauthClientIds[c.id]?.trim() ? { clientId: oauthClientIds[c.id]!.trim() } : {}),
                                });
                                window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
                                setConnectorMsg(`Opened sign-in flow for ${c.name}.`);
                              } catch (err) {
                                setConnectorMsg(err instanceof Error ? err.message : String(err));
                              }
                            }}
                          >
                            Sign In…
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              ))}

              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <strong>External MCP Servers</strong>
                <div className="muted">
                  Connect QMD, Slack, Gmail, NetDocuments, iManage, or any MCP server. Remote MCP tools automatically pause on Local Only matters.
                </div>
                <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} onSubmit={handleAddMcpServer}>
                  <input
                    className="input"
                    placeholder="ID (e.g. qmd)"
                    value={mcpId}
                    onChange={e => setMcpId(e.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="Display Name"
                    value={mcpName}
                    onChange={e => setMcpName(e.target.value)}
                  />
                  <select
                    className="select"
                    value={mcpTransport}
                    onChange={e => setMcpTransport(e.target.value as 'http' | 'stdio')}
                  >
                    <option value="http">HTTP / Streamable</option>
                    <option value="stdio">Local Command (stdio)</option>
                  </select>
                  <input
                    className="input"
                    style={{ flex: '1 1 220px' }}
                    placeholder={mcpTransport === 'http' ? 'https://mcp.example.com/mcp' : 'npx -y @example/mcp-server'}
                    value={mcpTarget}
                    onChange={e => setMcpTarget(e.target.value)}
                  />
                  <button className="btn btn-primary btn-sm" type="submit" disabled={!mcpId.trim() || !mcpName.trim() || !mcpTarget.trim()}>
                    Add MCP Server
                  </button>
                </form>
                {mcpMsg && <div className="muted">{mcpMsg}</div>}
                {mcpServers.length === 0 ? (
                  <div className="muted">No external MCP servers configured yet.</div>
                ) : (
                  mcpServers.map(s => (
                    <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                      <div>
                        <strong>{s.name}</strong>{' '}
                        <span className={`pill ${s.effectiveLocality === 'local' ? 'pill-local' : 'pill-warn'}`}>
                          {s.effectiveLocality}
                        </span>{' '}
                        <span className="muted">{s.transport === 'http' ? s.url : s.command}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input
                          type="checkbox"
                          checked={s.enabled}
                          onChange={async e => {
                            await client.call('mcp.toggle', { id: s.id, enabled: e.target.checked });
                            setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                          }}
                        />
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            await client.call('mcp.remove', { id: s.id });
                            setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {surface === 'models' && (
            <div style={{ padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <h2 style={{ margin: 0, fontFamily: 'var(--font-serif)' }}>Models &amp; Providers</h2>
              <form className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={handleSaveProvider}>
                <strong>Add or Update a Model</strong>
                <div style={{ display: 'flex', gap: 8 }}>
                  <select
                    className="select"
                    aria-label="Provider Vendor"
                    value={cfgVendor}
                    onChange={e => {
                      const nextVendor = e.target.value;
                      setCfgVendor(nextVendor);
                      const report = probeReports.find(r => r.vendor === nextVendor);
                      const preset = VENDOR_PRESETS.find(v => v.prefix === nextVendor);
                      setCfgModel(report?.models[0]?.id ?? preset?.defaultModel ?? '');
                      setCfgMessage('');
                    }}
                  >
                    {VENDOR_PRESETS.map(v => (
                      <option key={v.prefix} value={v.prefix}>
                        {v.label}
                      </option>
                    ))}
                  </select>

                  {currentVendorReport && currentVendorReport.models.length > 0 && (
                    <select
                      className="select"
                      aria-label="Suggested Models"
                      value={currentVendorReport.models.some(m => m.id === cfgModel) ? cfgModel : ''}
                      onChange={e => {
                        if (e.target.value) setCfgModel(e.target.value);
                      }}
                    >
                      <option value="">Choose detected/curated model…</option>
                      {currentVendorReport.models.map(m => (
                        <option key={m.id} value={m.id}>
                          {m.label} ({m.id})
                        </option>
                      ))}
                    </select>
                  )}

                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Model ID (e.g. gpt-5, claude-sonnet-4-5, qwen3:14b)"
                    value={cfgModel}
                    onChange={e => setCfgModel(e.target.value)}
                  />
                </div>

                {cfgVendor === 'azure' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="Azure Resource Name (required unless custom Base URL)"
                      value={cfgAzureResource}
                      onChange={e => setCfgAzureResource(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="API Version (optional)"
                      value={cfgAzureApiVersion}
                      onChange={e => setCfgAzureApiVersion(e.target.value)}
                    />
                  </div>
                )}

                {cfgVendor === 'bedrock' && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      className="input"
                      placeholder="AWS Region (e.g. us-east-1)"
                      value={cfgBedrockRegion}
                      onChange={e => setCfgBedrockRegion(e.target.value)}
                    />
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="AWS Access Key ID (or use AWS_PROFILE)"
                      value={cfgBedrockAccessKey}
                      onChange={e => setCfgBedrockAccessKey(e.target.value)}
                    />
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      type="password"
                      placeholder="AWS Secret Access Key"
                      value={cfgBedrockSecretKey}
                      onChange={e => setCfgBedrockSecretKey(e.target.value)}
                    />
                  </div>
                )}

                {cfgVendor === 'vertex' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder="GCP Project ID (required)"
                      value={cfgVertexProject}
                      onChange={e => setCfgVertexProject(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="Location (default: us-central1)"
                      value={cfgVertexLocation}
                      onChange={e => setCfgVertexLocation(e.target.value)}
                    />
                  </div>
                )}

                {cfgVendor !== 'ollama' && cfgVendor !== 'lmstudio' && cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                  <input
                    className="input"
                    type="password"
                    placeholder="API Key (required — stored securely in OS Keychain)"
                    value={cfgApiKey}
                    onChange={e => setCfgApiKey(e.target.value)}
                  />
                )}

                {cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                  <input
                    className="input"
                    placeholder={
                      cfgVendor === 'ollama'
                        ? 'Custom Base URL (optional, default: http://127.0.0.1:11434)'
                        : cfgVendor === 'lmstudio'
                          ? 'Custom Base URL (optional, default: http://127.0.0.1:1234/v1)'
                          : 'Custom Base URL (optional, e.g. firm private gateway)'
                    }
                    value={cfgBaseUrl}
                    onChange={e => setCfgBaseUrl(e.target.value)}
                  />
                )}

                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <button className="btn btn-primary" type="submit" disabled={!cfgModel.trim()}>
                    Save &amp; Set Default
                  </button>
                  {cfgMessage && (
                    <span className="muted" style={cfgError ? { color: 'var(--danger)' } : undefined}>
                      {cfgMessage}
                    </span>
                  )}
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

              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong>Legal Eval Scoreboard</strong>
                {scoreboard.length === 0 ? (
                  <div className="muted">No eval benchmark scores recorded yet. Run legal evals to enable score-backed routing.</div>
                ) : (
                  scoreboard.map((row, idx) => (
                    <div key={`${row.providerId}-${row.task}-${idx}`} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                      <span>
                        <strong>{row.providerId}</strong> · <span className="muted">{row.task}</span>
                      </span>
                      <span>
                        Score {(row.meanScore * 100).toFixed(0)}%
                        {row.medianMs !== null ? ` · ${Math.round(row.medianMs)}ms` : ''}
                        {row.meanCostUsd !== null ? ` · $${row.meanCostUsd.toFixed(4)}` : ''}
                        {' '}({row.samples})
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </main>

        <section className={`studio-pane ${studioOpen ? 'studio-open' : ''}`}>
          <div className="pane-header">
            <h2>Document Studio</h2>
            <div style={{ display: 'flex', gap: 6 }}>
              {selectedDocPath && (
                <button className="btn btn-sm" onClick={() => void handleOpenOrDownload(selectedDocPath)}>
                  {window.counselDesktop ? 'Open in Word' : 'Download'}
                </button>
              )}
              <button className="btn btn-sm studio-toggle" onClick={() => setStudioOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <div className="studio-body">
            <div>
              <div className="rail-section-title" style={{ padding: 0 }}>
                <span>Matter Documents</span>
                {activeMatterId && matterFiles.filter(f => f.kind === 'file' && !f.path.endsWith('/matter.md')).length >= 2 && (
                  <button
                    className="btn btn-sm"
                    disabled={batchRunning}
                    onClick={() => void handleBatchTriageMatterFiles()}
                  >
                    {batchRunning ? 'Triaging…' : 'Batch Triage'}
                  </button>
                )}
              </div>
              {batchSummary && (
                <div className="card" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', marginBottom: 8 }}>
                  <strong>Parallel Batch Triage</strong>
                  {'\n'}
                  {batchSummary}
                </div>
              )}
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
