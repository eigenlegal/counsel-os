import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  FileCheck2,
  FileText,
  FolderOpen,
  Globe,
  Laptop,
  Lock,
  MessageSquare,
  Paperclip,
  Plug,
  Plus,
  Scale,
  Send,
  Settings2,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import type {
  ApprovalRequest,
  ConnectorStatus,
  InteractionMode,
  MatterLocality,
  ProviderCapabilityReport,
} from '@counsel-os/contracts';
import { CounselClient, type ConnectionStatus } from './client';
import { Badge, Button, Card, Disclosure, Switch } from './components/ui/primitives';
import { OnboardingWizard } from './components/OnboardingWizard';
import { buildPracticeMarkdown, PRACTICE_TEMPLATES } from './components/practiceTemplates';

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
  hasCredentials?: boolean;
  lastError?: string;
}

interface CloudFileItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: number;
}

interface ScoreboardRow {
  providerId: string;
  task: string;
  meanScore: number;
  meanCostUsd: number | null;
  medianMs: number | null;
  samples: number;
}

/** Quote-aware command line splitter for stdio MCP commands (M7). */
function splitCommandLine(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < raw.length) cur += raw[++i]!;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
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

const PRIMARY_CONNECTOR_IDS = new Set(['ecfr', 'uscode', 'courtlistener', 'edgar', 'google_drive', 'microsoft_365']);

function formatStudioFileLabel(relPath: string): { label: string; badge?: string } {
  const parts = relPath.split('/');
  const filename = parts[parts.length - 1] ?? relPath;
  if (filename === 'matter.md') return { label: 'Matter Notes', badge: 'Notes' };
  if (parts.includes('originals')) return { label: filename, badge: 'Original' };
  if (filename.includes('-redline-')) return { label: filename, badge: 'Redline' };
  if (filename.includes('-compare-')) return { label: filename, badge: 'Compare' };
  return { label: filename };
}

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
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [forceOnboarding, setForceOnboarding] = useState(false);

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
  const [mcpAuthToken, setMcpAuthToken] = useState('');
  const [mcpMsg, setMcpMsg] = useState('');
  const [oauthClientIds, setOauthClientIds] = useState<Record<string, string>>({});
  const [oauthClientSecrets, setOauthClientSecrets] = useState<Record<string, string>>({});
  const [oauthTenant, setOauthTenant] = useState('common');
  const [cloudBrowseId, setCloudBrowseId] = useState<'google_drive' | 'microsoft_365' | null>(null);
  const [cloudFiles, setCloudFiles] = useState<CloudFileItem[]>([]);
  const [activeBatchByMatter, setActiveBatchByMatter] = useState<Record<string, string>>({});
  const [batchProgressByMatter, setBatchProgressByMatter] = useState<Record<string, string>>({});
  const [batchSummaryByMatter, setBatchSummaryByMatter] = useState<Record<string, string>>({});
  const [docket, setDocket] = useState<DocketReport | null>(null);

  // Your Practice editor state with unsaved-draft preservation & conflict recovery (M4)
  const [practiceText, setPracticeText] = useState('');
  const [savedPracticeText, setSavedPracticeText] = useState('');
  const [practiceVersion, setPracticeVersion] = useState<string | null>(null);
  const [practiceLoaded, setPracticeLoaded] = useState(false);
  const [practiceConflict, setPracticeConflict] = useState(false);
  const [practiceStatus, setPracticeStatus] = useState('');

  // Quick new matter form
  const [newMatterTitle, setNewMatterTitle] = useState('');
  const [newMatterCounterparty, setNewMatterCounterparty] = useState('');
  const [newMatterLocal, setNewMatterLocal] = useState(false);
  const [showNewMatter, setShowNewMatter] = useState(false);

  // Structured Provider setup form (Models & Keys view)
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
  const docPreviewSeqRef = useRef(0);
  const qaSeqRef = useRef(0);
  const finishedBatchesRef = useRef<Set<string>>(new Set());
  const activeStreamsRef = useRef<Map<string, ActiveStreamBuffer>>(new Map());
  const prevStatusRef = useRef<ConnectionStatus>(client.getStatus());

  activeMatterIdRef.current = activeMatterId;
  activeThreadIdRef.current = activeThreadId;
  surfaceRef.current = surface;

  const isMacDesktop = useMemo(() => {
    if (!window.counselDesktop) return false;
    if (window.counselDesktop.platform) return window.counselDesktop.platform === 'darwin';
    return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  }, []);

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
  const activeBatchId = activeMatterId ? activeBatchByMatter[activeMatterId] ?? null : null;
  const batchProgress = activeMatterId ? batchProgressByMatter[activeMatterId] ?? '' : '';
  const batchSummary = activeMatterId ? batchSummaryByMatter[activeMatterId] ?? '' : '';

  const currentVendorReport = useMemo(
    () => probeReports.find(r => r.vendor === cfgVendor),
    [probeReports, cfgVendor],
  );

  const detectedLocalProvider = useMemo(
    () => probeReports.find(r => r.locality === 'local' && r.configured && r.models.length > 0) ?? null,
    [probeReports],
  );

  const showOnboardingWizard =
    initialLoaded && (forceOnboarding || (providers.length === 0 && !onboardingDismissed));

  function selectMatter(nextMatterId: string | null, nextSurface: ActiveSurface = 'matter') {
    if (nextMatterId === activeMatterIdRef.current && nextSurface === surfaceRef.current) {
      return;
    }
    matterLoadSeqRef.current += 1;
    threadLoadSeqRef.current += 1;
    docPreviewSeqRef.current += 1;
    qaSeqRef.current += 1;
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
    setActionError(null);
    setPendingPolicyConfirm(null);
  }

  async function refreshAll() {
    const [info, mList, aList, cList, probe] = await Promise.all([
      client.call<{
        workspaceRoot?: string;
        defaultProviderId?: string | null;
        providers: Array<{ id: string; vendor: string; locality: string }>;
      }>('workspace.info'),
      client.call<MatterSummary[]>('matters.list'),
      client.call<ApprovalRequest[]>('approvals.list'),
      client.call<ConnectorStatus[]>('connectors.list'),
      client.call<ProviderCapabilityReport[]>('providers.probe').catch(() => [] as ProviderCapabilityReport[]),
    ]);
    if (info.workspaceRoot) setWorkspaceRoot(info.workspaceRoot);
    setProviders(info.providers);
    setProbeReports(probe);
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
    // Load Practice doc once so onboarding wizard knows whether it is already customized
    if (!practiceLoaded) {
      try {
        const p = await client.getPractice();
        setPracticeText(p.content);
        setSavedPracticeText(p.content);
        setPracticeVersion(p.version);
        setPracticeLoaded(true);
      } catch {
        /* ignore */
      }
    }
    setInitialLoaded(true);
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

  useEffect(() => {
    let mounted = true;

    const unsubStatus = client.onStatusChange(status => {
      if (!mounted) return;
      const prev = prevStatusRef.current;
      prevStatusRef.current = status;
      setConnStatus(status);
      if (status === 'connected' && prev === 'reconnecting') {
        setRunningByThread({});
        setActiveBatchByMatter({});
        setBatchProgressByMatter({});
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
            const withoutOldStream = prev.filter(
              item =>
                !item.id.startsWith(`stream-${p.runId}-`) &&
                !item.id.startsWith(`tool-${p.runId}-`) &&
                !item.id.startsWith(`toolr-${p.runId}-`) &&
                !item.id.startsWith(`err-${p.runId}-`) &&
                !item.id.startsWith(`art-${p.runId}-`) &&
                !item.id.startsWith(`cit-${p.runId}-`),
            );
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
      } else if (notif.event === 'connector.updated') {
        setConnectors(notif.payload as ConnectorStatus[]);
      } else if (notif.event === 'batch.progress') {
        const bp = notif.payload as {
          batchId: string;
          matterId?: string | null;
          completed: number;
          total: number;
          item: { label: string; status: string };
        };
        if (bp.matterId) {
          const mid = bp.matterId;
          setBatchProgressByMatter(prev => ({
            ...prev,
            [mid]: `Triaged ${bp.completed}/${bp.total} (${bp.item.label}: ${bp.item.status})`,
          }));
        }
      } else if (notif.event === 'batch.finished') {
        const bf = notif.payload as {
          batchId: string;
          parentThreadId: string;
          matterId?: string | null;
          status: string;
          error?: string;
          results: Array<{ label: string; status: string; output?: unknown; error?: string }>;
        };
        const mid = bf.matterId;
        finishedBatchesRef.current.add(bf.batchId);
        if (mid) {
          setActiveBatchByMatter(prev => {
            if (prev[mid] !== bf.batchId) return prev;
            const next = { ...prev };
            delete next[mid];
            return next;
          });
          setBatchProgressByMatter(prev => {
            const next = { ...prev };
            delete next[mid];
            return next;
          });
          if (!bf.error) {
            setBatchSummaryByMatter(prev => ({
              ...prev,
              [mid]: bf.results
                .map(r => `• ${r.label} [${r.status}]: ${String(r.output ?? r.error ?? '').slice(0, 220)}`)
                .join('\n'),
            }));
          }
        }
        if (bf.error && (!mid || mid === activeMatterIdRef.current)) {
          setActionError(`Batch triage failed: ${bf.error}`);
        }
        if (bf.parentThreadId === activeThreadIdRef.current) {
          void loadThreadEvents(bf.parentThreadId);
        }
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

  async function sendPromptToThread(
    message: string,
    overrideThreadId?: string,
    overrideMatterId?: string | null,
  ) {
    const expectedMatterId =
      overrideMatterId !== undefined
        ? overrideMatterId
        : surfaceRef.current === 'general'
          ? null
          : activeMatterIdRef.current;
    let threadId = overrideThreadId ?? activeThreadIdRef.current;
    if (!threadId) {
      const created = await client.call<ThreadSummary>('threads.create', {
        title: message.slice(0, 60),
        ...(expectedMatterId ? { matterId: expectedMatterId } : {}),
      });
      if (
        overrideThreadId === undefined &&
        (surfaceRef.current === 'general' ? null : activeMatterIdRef.current) !== expectedMatterId
      ) {
        return;
      }
      threadId = created.id;
      activeThreadIdRef.current = threadId;
      setActiveThreadId(threadId);
      setThreads(prev => [created, ...prev]);
    }
    if (threadId === activeThreadIdRef.current) {
      setChatItems(prev => [...prev, { id: `local-u-${Date.now()}`, role: 'user', text: message }]);
    }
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
      if (threadId === activeThreadIdRef.current) {
        setChatItems(prev => [
          ...prev,
          { id: `err-${Date.now()}`, role: 'error', text: err instanceof Error ? err.message : String(err) },
        ]);
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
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
    const seq = ++docPreviewSeqRef.current;
    qaSeqRef.current += 1;
    const matterId = activeMatterIdRef.current;
    setSelectedDocPath(path);
    setStudioOpen(true);
    setQaSummary('');
    try {
      const extracted = await client.call<{ body: string | null }>('documents.extract', { path });
      if (seq !== docPreviewSeqRef.current || activeMatterIdRef.current !== matterId) return;
      setDocPreview(extracted.body ?? '(No extractable text)');
    } catch (err) {
      if (seq !== docPreviewSeqRef.current || activeMatterIdRef.current !== matterId) return;
      setDocPreview(err instanceof Error ? err.message : 'Preview unavailable');
    }
  }

  async function runMechanicalQa(path: string) {
    const seq = ++qaSeqRef.current;
    const matterId = activeMatterIdRef.current;
    try {
      const report = await client.call<{ findings?: Array<{ category: string; detail: string }> }>('documents.check', { path });
      if (seq !== qaSeqRef.current || activeMatterIdRef.current !== matterId) return;
      const count = report.findings?.length ?? 0;
      setQaSummary(
        count === 0
          ? 'No mechanical defects found (definitions, cross-references, exhibits look clean).'
          : `${count} mechanical findings:\n${report.findings!.slice(0, 12).map(f => `• [${f.category}] ${f.detail}`).join('\n')}`,
      );
    } catch (err) {
      if (seq !== qaSeqRef.current || activeMatterIdRef.current !== matterId) return;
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
          const tDetail = await client.call<{ thread: ThreadSummary }>('threads.get', { id: approval.threadId });
          await sendPromptToThread(
            'Approved. Please proceed with the approved action now.',
            approval.threadId,
            tDetail.thread.matterId,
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
      const tokens = splitCommandLine(mcpTarget.trim());
      const headers =
        mcpTransport === 'http' && mcpAuthToken.trim()
          ? { Authorization: mcpAuthToken.trim().startsWith('Bearer ') ? mcpAuthToken.trim() : `Bearer ${mcpAuthToken.trim()}` }
          : undefined;
      const payload =
        mcpTransport === 'http'
          ? {
              id: mcpId.trim(),
              name: mcpName.trim(),
              transport: 'http',
              url: mcpTarget.trim(),
              enabled: true,
              connectNow: true,
              ...(headers ? { headers } : {}),
            }
          : {
              id: mcpId.trim(),
              name: mcpName.trim(),
              transport: 'stdio',
              command: tokens[0] ?? '',
              args: tokens.slice(1),
              enabled: true,
              connectNow: true,
            };
      const added = await client.call<ExternalMcpServerItem>('mcp.add', payload);
      setMcpId('');
      setMcpName('');
      setMcpTarget('');
      setMcpAuthToken('');
      setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
      setMcpMsg(
        added.connected
          ? `Connected ${added.name} (${added.toolCount} tools).`
          : `Saved ${added.name}. ${added.lastError ? `Connection note: ${added.lastError}` : ''}`,
      );
    } catch (err) {
      setMcpMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBatchTriageMatterFiles() {
    const targetMatterId = activeMatterIdRef.current;
    if (!targetMatterId || activeBatchByMatter[targetMatterId]) return;
    const docs = matterFiles.filter(f => f.kind === 'file' && !f.path.endsWith('/matter.md'));
    if (docs.length === 0) return;
    setBatchSummaryByMatter(prev => ({ ...prev, [targetMatterId]: '' }));
    setBatchProgressByMatter(prev => ({ ...prev, [targetMatterId]: 'Starting batch triage…' }));
    setActionError(null);
    try {
      let threadId = activeThreadIdRef.current;
      if (!threadId) {
        const created = await client.call<ThreadSummary>('threads.create', {
          title: `Batch Triage (${docs.length} files)`,
          matterId: targetMatterId,
        });
        if (activeMatterIdRef.current !== targetMatterId) {
          setBatchProgressByMatter(prev => {
            const next = { ...prev };
            delete next[targetMatterId];
            return next;
          });
          return;
        }
        threadId = created.id;
        activeThreadIdRef.current = threadId;
        setActiveThreadId(threadId);
        setThreads(prev => [created, ...prev]);
      }
      const slice = docs.slice(0, 20);
      const started = await client.call<{ batchId: string; total: number }>('runs.batch', {
        parentThreadId: threadId,
        expectedMatterId: targetMatterId,
        ...(selectedProvider ? { providerId: selectedProvider } : {}),
        items: slice.map(f => ({
          label: f.path.split('/').pop() ?? f.path,
          prompt: `Use document_read to read "${f.path}" and triage it against Your Practice standards. Rate GREEN / YELLOW / RED and list top issues concisely.`,
          task: 'review',
        })),
      });
      if (!finishedBatchesRef.current.has(started.batchId)) {
        setActiveBatchByMatter(prev => ({ ...prev, [targetMatterId]: started.batchId }));
        setBatchProgressByMatter(prev => ({
          ...prev,
          [targetMatterId]:
            docs.length > 20
              ? `Triaging first 20 of ${docs.length} files (0/20)…`
              : `Triaging 0/${started.total}…`,
        }));
      }
    } catch (err) {
      setBatchProgressByMatter(prev => {
        const next = { ...prev };
        delete next[targetMatterId];
        return next;
      });
      if (activeMatterIdRef.current === targetMatterId) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function handleOpenSampleNdaFromEmpty() {
    setActionError(null);
    try {
      const res = await client.call<{
        matter: MatterSummary;
        thread: ThreadSummary;
        samplePath: string;
      }>('matters.createSample', {});
      setMatters(prev => [res.matter, ...prev]);
      selectMatter(res.matter.id, 'matter');
      await loadMatterDetail(res.matter.id);
      await loadDocumentPreview(res.samplePath);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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

  const badgeTone =
    connStatus === 'connected' ? 'local' : connStatus === 'reconnecting' ? 'warning' : 'neutral';

  // Only show inline Review Slips belonging to the currently active thread (never leak another matter's slip when activeThreadId is null!).
  const activeThreadApprovals = useMemo(
    () => (activeThreadId ? pendingApprovals.filter(a => a.threadId === activeThreadId) : []),
    [pendingApprovals, activeThreadId],
  );

  const primaryConnectors = useMemo(
    () => connectors.filter(c => PRIMARY_CONNECTOR_IDS.has(c.id)),
    [connectors],
  );
  const advancedConnectors = useMemo(
    () => connectors.filter(c => !PRIMARY_CONNECTOR_IDS.has(c.id)),
    [connectors],
  );

  const matterDocFiles = useMemo(
    () => matterFiles.filter(f => f.kind === 'file' && !f.path.endsWith('/matter.md')),
    [matterFiles],
  );
  const matterNoteFiles = useMemo(
    () => matterFiles.filter(f => f.kind === 'file' && f.path.endsWith('/matter.md')),
    [matterFiles],
  );

  return (
    <div className="shell">
      <header className={`topbar ${isMacDesktop ? 'topbar-macos' : ''}`}>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Scale size={14} strokeWidth={1.85} />
          </span>
          <span>Counsel OS</span>
          <Badge tone={badgeTone} dot>{badgeLabel}</Badge>
        </div>

        <div className="topbar-controls">
          {!showOnboardingWizard && (
            <>
              <select
                className="ui-select"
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
                    className="ui-select"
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
                    <option value="local_only">Keep on My Computer (Local Only)</option>
                  </select>

                  <select
                    className="ui-select"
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

              <Button size="sm" className="studio-toggle" onClick={() => setStudioOpen(v => !v)}>
                {studioOpen ? 'Hide Studio' : 'Studio'}
              </Button>

              <Button size="sm" onClick={() => setSurface('models')}>
                <Settings2 size={13} />
                Models &amp; Keys
              </Button>
            </>
          )}
        </div>
      </header>

      {showOnboardingWizard ? (
        <OnboardingWizard
          client={client}
          probeReports={probeReports}
          existingPracticeText={practiceText}
          existingPracticeVersion={practiceVersion}
          onProviderConnected={async providerId => {
            await refreshAll();
            setSelectedProvider(providerId);
          }}
          onPracticeSaved={(content, version) => {
            setPracticeText(content);
            setSavedPracticeText(content);
            setPracticeVersion(version);
            setPracticeLoaded(true);
          }}
          onMatterReady={async (matterId, opts) => {
            setOnboardingDismissed(true);
            setForceOnboarding(false);
            await refreshAll();
            selectMatter(matterId, 'matter');
            await loadMatterDetail(matterId);
            if (opts?.openDocPath) {
              await loadDocumentPreview(opts.openDocPath);
            }
          }}
          onSkip={() => {
            setOnboardingDismissed(true);
            setForceOnboarding(false);
          }}
        />
      ) : (
        <div className="workbench">
          <aside className="rail">
            <div>
              <div className="rail-section-title">
                <span>Matters</span>
                <Button size="sm" variant="secondary" onClick={() => setShowNewMatter(v => !v)}>
                  <Plus size={12} /> New
                </Button>
              </div>
              {showNewMatter && (
                <Card style={{ marginBottom: 10, padding: 12 }}>
                  <form style={{ display: 'flex', flexDirection: 'column', gap: 8 }} onSubmit={handleCreateMatter}>
                    <input
                      className="ui-input"
                      placeholder="Matter name (e.g. Acme MSA)"
                      value={newMatterTitle}
                      onChange={e => setNewMatterTitle(e.target.value)}
                    />
                    <input
                      className="ui-input"
                      placeholder="Counterparty (optional)"
                      value={newMatterCounterparty}
                      onChange={e => setNewMatterCounterparty(e.target.value)}
                    />
                    <label style={{ fontSize: 12, display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                      <span>Keep on my computer</span>
                      <Switch checked={newMatterLocal} onCheckedChange={setNewMatterLocal} aria-label="Keep on my computer" />
                    </label>
                    <Button variant="primary" size="sm" type="submit">
                      Create Matter
                    </Button>
                  </form>
                </Card>
              )}
              {matters.map(m => (
                <button
                  key={m.id}
                  className={`rail-item ${surface === 'matter' && activeMatterId === m.id ? 'active' : ''}`}
                  onClick={() => selectMatter(m.id, 'matter')}
                >
                  <span className="rail-item-label">
                    <FileText size={14} strokeWidth={1.7} />
                    <span className="rail-item-text">{m.title}</span>
                  </span>
                  {m.locality === 'local_only' && <Badge tone="local">Local</Badge>}
                  {m.locality === 'enterprise_only' && <Badge tone="enterprise">Ent</Badge>}
                </button>
              ))}
              <button
                className={`rail-item ${surface === 'general' ? 'active' : ''}`}
                onClick={() => selectMatter(null, 'general')}
              >
                <span className="rail-item-label">
                  <MessageSquare size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">General Chats</span>
                </span>
              </button>
            </div>

            <div>
              <div className="rail-section-title">
                <span>Practice</span>
              </div>
              <button className={`rail-item ${surface === 'practice' ? 'active' : ''}`} onClick={() => setSurface('practice')}>
                <span className="rail-item-label">
                  <BookOpen size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Your Practice</span>
                </span>
                {practiceDirty && <Badge tone="warning">Unsaved</Badge>}
              </button>
              <button className={`rail-item ${surface === 'docket' ? 'active' : ''}`} onClick={() => setSurface('docket')}>
                <span className="rail-item-label">
                  <CalendarClock size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Deadlines &amp; Docket</span>
                </span>
              </button>
              <button className={`rail-item ${surface === 'approvals' ? 'active' : ''}`} onClick={() => setSurface('approvals')}>
                <span className="rail-item-label">
                  <ClipboardCheck size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Review Slips</span>
                </span>
                {pendingApprovals.length > 0 && <Badge tone="warning">{pendingApprovals.length}</Badge>}
              </button>
            </div>

            <div>
              <div className="rail-section-title">
                <span>Sources</span>
              </div>
              <button className={`rail-item ${surface === 'connectors' ? 'active' : ''}`} onClick={() => setSurface('connectors')}>
                <span className="rail-item-label">
                  <Globe size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Law &amp; Cloud Sources</span>
                </span>
                <span className="muted">{connectors.filter(c => c.enabled).length} on</span>
              </button>
            </div>

            {window.counselDesktop && (
              <div className="rail-footer">
                <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden' }} title={workspaceRoot}>
                  <FolderOpen size={13} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {workspaceRoot.split('/').pop() || workspaceRoot}
                  </span>
                </div>
                <Button size="sm" onClick={() => void window.counselDesktop?.switchWorkspace()}>
                  Switch Workspace Folder…
                </Button>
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
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void applyMatterLocality(pendingPolicyConfirm.matterId, pendingPolicyConfirm.locality)}
                  >
                    Confirm Change
                  </Button>
                  <Button size="sm" onClick={() => setPendingPolicyConfirm(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}

            {actionError && (
              <div className="banner banner-danger" role="alert">
                <span>{actionError}</span>
                <Button size="sm" onClick={() => setActionError(null)}>
                  Dismiss
                </Button>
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
                          : 'Drop a Word (.docx) or PDF contract anywhere to open a matter'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {threads.length > 1 && (
                      <select
                        className="ui-select"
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
                    <Button
                      size="sm"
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
                      <Plus size={13} /> New Chat
                    </Button>
                  </div>
                </div>

                <div className="messages">
                  {providers.length === 0 && (
                    <Card tone="subtle" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                      <div>
                        <strong>Connect an AI model to begin.</strong>
                        <div className="muted" style={{ marginTop: 4 }}>
                          Connect OpenAI, Anthropic, Google Gemini, or a private local model in under a minute.
                        </div>
                      </div>
                      <Button variant="forest" onClick={() => setForceOnboarding(true)}>
                        Open Guided Setup
                      </Button>
                    </Card>
                  )}

                  {surface === 'matter' && !activeMatter && providers.length > 0 && (
                    <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 22 }}>
                      <strong style={{ fontSize: 15 }}>Start your first matter</strong>
                      <div className="muted">
                        Drop any Word (.docx) or PDF contract into this window, or open a sample Mutual NDA to test Document Studio and native Word redlining.
                      </div>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <Button variant="primary" onClick={() => fileInputRef.current?.click()}>
                          <Upload size={14} /> Upload a Contract
                        </Button>
                        <Button variant="forest" onClick={() => void handleOpenSampleNdaFromEmpty()}>
                          <Sparkles size={14} /> Open Sample Mutual NDA
                        </Button>
                      </div>
                    </Card>
                  )}

                  {surface === 'matter' && activeMatter && chatItems.length === 0 && (
                    <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 600 }}>Ready to review {activeMatter.title}</div>
                      <div className="muted">
                        Choose a starting prompt or type your own instructions below.
                      </div>
                      <div className="starter-chips">
                        <button
                          className="starter-chip"
                          onClick={() =>
                            void sendPromptToThread(
                              'Review the contract in this matter against Your Practice standards and highlight the top Green / Yellow / Red issues.',
                            )
                          }
                        >
                          Review against Your Practice
                        </button>
                        <button
                          className="starter-chip"
                          onClick={() =>
                            void sendPromptToThread(
                              'Prepare a surgical Word (.docx) redline with tracked changes and constructive margin comments for opposing counsel.',
                            )
                          }
                        >
                          Prepare native Word redline
                        </button>
                        <button
                          className="starter-chip"
                          onClick={() =>
                            void sendPromptToThread(
                              'Extract all key dates, renewal windows, and notice deadlines into a clean summary table.',
                            )
                          }
                        >
                          Extract deadlines &amp; renewal traps
                        </button>
                      </div>
                    </Card>
                  )}

                  {chatItems.map(item => {
                    if (item.role === 'artifact') {
                      const docName = item.text.split('/').pop() ?? item.text;
                      return (
                        <div key={item.id} className="action-card">
                          <div className="action-card-header">
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                              <FileCheck2 size={15} />
                              Produced Word Document
                            </span>
                            <Badge tone="local">Tracked Changes</Badge>
                          </div>
                          <div className="action-card-body">
                            <span className="muted">{docName}</span>
                            <div className="slip-actions">
                              <Button size="sm" onClick={() => void loadDocumentPreview(item.text)}>
                                Preview in Studio
                              </Button>
                              <Button variant="forest" size="sm" onClick={() => void handleOpenOrDownload(item.text)}>
                                {window.counselDesktop ? 'Open in Word' : 'Download .docx'}
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    }
                    if (item.role === 'citation') {
                      const url = typeof item.meta?.['url'] === 'string' ? item.meta['url'] : undefined;
                      return (
                        <div key={item.id} className="citation-row">
                          <CheckCircle2 size={13} style={{ color: 'var(--forest)' }} />
                          <span>Verified authority:</span>
                          {url ? (
                            <a className="ui-ext-link" href={url} target="_blank" rel="noreferrer">
                              {item.text} <ExternalLink size={12} />
                            </a>
                          ) : (
                            <span>{item.text}</span>
                          )}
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

                  {activeThreadApprovals.map(approval => {
                    const preview = formatApprovalPreview(approval);
                    const fb = approvalFeedback[approval.id];
                    return (
                      <div key={approval.id} className="action-card">
                        <div className="action-card-header">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                            <ClipboardCheck size={15} />
                            Review Slip · {approval.kind.replace('_', ' ')}
                          </span>
                          {approval.targetPath && <Badge tone="neutral">{approval.targetPath}</Badge>}
                        </div>
                        <div className="action-card-body">
                          <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{approval.rationale}</div>
                          {preview && <pre className="slip-preview">{preview}</pre>}
                          {fb && <div className="muted">{fb}</div>}
                          <div className="slip-actions">
                            {approval.kind === 'tool_call' ? (
                              <Button
                                variant="forest"
                                size="sm"
                                onClick={() => void handleDecideApproval(approval, 'approve', true)}
                              >
                                Approve &amp; Continue
                              </Button>
                            ) : (
                              <Button
                                variant="forest"
                                size="sm"
                                onClick={() => void handleDecideApproval(approval, 'approve', false)}
                              >
                                Approve &amp; Save
                              </Button>
                            )}
                            <Button size="sm" onClick={() => void handleDecideApproval(approval, 'reject', false)}>
                              Reject
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="composer-wrap">
                  <form className="composer" onSubmit={handleSend}>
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
                            <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                              <Paperclip size={13} /> Attach Document
                            </Button>
                          </>
                        )}
                        <span className="muted">⌘↵ to send · drop .docx or .pdf anywhere</span>
                      </div>
                      {activeRunId ? (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => void client.call('runs.cancel', { runId: activeRunId })}
                        >
                          <Square size={12} /> Stop
                        </Button>
                      ) : (
                        <Button type="submit" variant="primary" size="sm" disabled={!draft.trim()}>
                          <Send size={12} /> Send
                        </Button>
                      )}
                    </div>
                  </form>
                </div>
              </>
            )}

            {surface === 'practice' && (
              <div style={{ padding: '24px 28px', display: 'flex', flexDirection: 'column', gap: 16, height: '100%', maxWidth: 860, width: '100%', margin: '0 auto' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <h2 className="page-title">Your Practice</h2>
                    <div className="muted" style={{ marginTop: 4 }}>
                      One plain-language document capturing your role, fallback positions, drafting voice, and escalation thresholds.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {practiceDirty && (
                      <Button
                        size="sm"
                        onClick={() => {
                          setPracticeText(savedPracticeText);
                          setPracticeConflict(false);
                          setPracticeStatus('Reverted unsaved changes.');
                        }}
                      >
                        Revert
                      </Button>
                    )}
                    <Button
                      variant="forest"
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
                    </Button>
                  </div>
                </div>

                <div>
                  <div className="muted" style={{ marginBottom: 8, fontWeight: 500 }}>
                    Starter templates (click to load into editor):
                  </div>
                  <div className="template-strip">
                    {PRACTICE_TEMPLATES.map(tpl => (
                      <Card
                        key={tpl.id}
                        interactive
                        tone="subtle"
                        style={{ padding: '10px 12px' }}
                        onClick={() => {
                          setPracticeText(buildPracticeMarkdown({ template: tpl }));
                          setPracticeStatus(`Loaded "${tpl.title}" starter — click Save Practice to keep it.`);
                        }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{tpl.title}</div>
                        <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>{tpl.subtitle}</div>
                      </Card>
                    ))}
                  </div>
                </div>

                {practiceConflict && (
                  <Card tone="warm" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                    <span style={{ fontSize: 13 }}>
                      Your Practice was updated on disk while you were editing. Choose how to proceed:
                    </span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Button
                        size="sm"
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
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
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
                      </Button>
                    </div>
                  </Card>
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
              <div className="page-scroll">
                <div>
                  <h2 className="page-title">Deadlines &amp; Docket</h2>
                  {docket && (
                    <div className="muted" style={{ marginTop: 4 }}>
                      As of {docket.asOf} · {docket.windowDays}-day lookahead across all matters
                    </div>
                  )}
                </div>
                {docket &&
                  (['overdue', 'dueSoon', 'upcoming', 'malformed'] as const).map(group => (
                    <Card key={group}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                        <strong style={{ textTransform: 'capitalize' }}>
                          {group === 'dueSoon' ? 'Due Soon' : group}
                        </strong>
                        <Badge tone={group === 'overdue' ? 'danger' : group === 'dueSoon' ? 'warning' : 'neutral'}>
                          {docket[group].length}
                        </Badge>
                      </div>
                      {docket[group].length === 0 ? (
                        <div className="muted">None</div>
                      ) : (
                        <ul style={{ margin: 0, paddingLeft: 18 }}>
                          {docket[group].map((item, idx) => (
                            <li key={idx} style={{ fontSize: 13.5, marginBottom: 6 }}>
                              <strong>{item.date || 'Invalid date'}</strong> —{' '}
                              <button className="link-btn" onClick={() => selectMatter(item.matterId, 'matter')}>
                                {matterTitleById.get(item.matterId) ?? item.matterId}
                              </button>
                              : {item.action}
                            </li>
                          ))}
                        </ul>
                      )}
                    </Card>
                  ))}
              </div>
            )}

            {surface === 'approvals' && (
              <div className="page-scroll">
                <div>
                  <h2 className="page-title">Review Slips</h2>
                  <div className="muted" style={{ marginTop: 4 }}>
                    Counsel OS never modifies Your Practice, Counterparties, or external systems without your explicit approval here.
                  </div>
                </div>
                {approvals.length === 0 && (
                  <Card tone="subtle">
                    <div className="muted">No proposed updates yet.</div>
                  </Card>
                )}
                {approvals.map(a => {
                  const preview = formatApprovalPreview(a);
                  const fb = approvalFeedback[a.id];
                  return (
                    <div key={a.id} className="action-card">
                      <div className="action-card-header">
                        <span>{a.targetPath ?? a.kind.replace('_', ' ')}</span>
                        <Badge
                          tone={
                            a.status === 'approved'
                              ? 'local'
                              : a.status === 'conflict'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {a.status}
                        </Badge>
                      </div>
                      <div className="action-card-body">
                        <div style={{ fontSize: 13.5 }}>{a.rationale}</div>
                        {preview && <pre className="slip-preview">{preview}</pre>}
                        {fb && <div className="muted">{fb}</div>}
                        {a.status === 'pending' && (
                          <div className="slip-actions">
                            <Button
                              variant="forest"
                              size="sm"
                              onClick={() => void handleDecideApproval(a, 'approve', a.kind === 'tool_call')}
                            >
                              {a.kind === 'tool_call' ? 'Approve & Continue' : 'Approve & Save'}
                            </Button>
                            <Button size="sm" onClick={() => void handleDecideApproval(a, 'reject', false)}>
                              Reject
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {surface === 'connectors' && (
              <div className="page-scroll">
                <div>
                  <h2 className="page-title">Live Law &amp; Cloud Sources</h2>
                  <div className="muted" style={{ marginTop: 4 }}>
                    Built-in federal law sources work automatically. All cloud sources pause automatically on matters marked{' '}
                    <strong>Keep on My Computer</strong>.
                  </div>
                </div>
                {connectorMsg && <div className="muted">{connectorMsg}</div>}

                {primaryConnectors.map(c => (
                  <Card key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14 }}>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <strong>{c.name}</strong>
                          <Badge tone={c.connected ? 'local' : 'warning'} dot={c.connected}>
                            {c.connected ? 'Ready' : c.requiresAuth ? 'Sign-In Required' : 'Optional'}
                          </Badge>
                        </div>
                        <div className="muted" style={{ marginTop: 4 }}>{c.description}</div>
                      </div>
                      <Switch
                        checked={c.enabled}
                        aria-label={`Toggle ${c.name}`}
                        onCheckedChange={async checked => {
                          const updated = await client.call<ConnectorStatus>('connectors.toggle', {
                            id: c.id,
                            enabled: checked,
                          });
                          setConnectors(prev => prev.map(row => (row.id === updated.id ? updated : row)));
                        }}
                      />
                    </div>

                    {c.id === 'courtlistener' && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          className="ui-input"
                          style={{ flex: 1 }}
                          type="password"
                          placeholder="Paste your free CourtListener API token (stored in OS Keychain)"
                          value={connectorTokens['courtlistener'] ?? ''}
                          onChange={e => setConnectorTokens(prev => ({ ...prev, courtlistener: e.target.value }))}
                        />
                        <Button size="sm" onClick={() => void handleSaveConnectorSecret('courtlistener')}>
                          Save Token
                        </Button>
                      </div>
                    )}

                    {(c.id === 'google_drive' || c.id === 'microsoft_365') && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          {c.connected ? (
                            <>
                              <Button
                                variant="forest"
                                size="sm"
                                onClick={async () => {
                                  setConnectorMsg('');
                                  try {
                                    const res = await client.call<{ files: CloudFileItem[] }>('connectors.cloudList', {
                                      id: c.id,
                                      limit: 20,
                                    });
                                    setCloudBrowseId(c.id as 'google_drive' | 'microsoft_365');
                                    setCloudFiles(res.files);
                                  } catch (err) {
                                    setConnectorMsg(err instanceof Error ? err.message : String(err));
                                  }
                                }}
                              >
                                Browse &amp; Import Files
                              </Button>
                              <Button
                                size="sm"
                                onClick={async () => {
                                  const next = await client.call<ConnectorStatus[]>('connectors.disconnect', { id: c.id });
                                  setConnectors(next);
                                  if (cloudBrowseId === c.id) {
                                    setCloudBrowseId(null);
                                    setCloudFiles([]);
                                  }
                                  setConnectorMsg(`Disconnected ${c.name}.`);
                                }}
                              >
                                Disconnect Account
                              </Button>
                            </>
                          ) : (
                            <>
                              <input
                                className="ui-input"
                                style={{ flex: '1 1 180px' }}
                                placeholder="OAuth Client ID (or env var)"
                                value={oauthClientIds[c.id] ?? ''}
                                onChange={e => setOauthClientIds(prev => ({ ...prev, [c.id]: e.target.value }))}
                              />
                              {c.id === 'google_drive' && (
                                <input
                                  className="ui-input"
                                  type="password"
                                  style={{ flex: '1 1 160px' }}
                                  placeholder="Client Secret (optional)"
                                  value={oauthClientSecrets[c.id] ?? ''}
                                  onChange={e => setOauthClientSecrets(prev => ({ ...prev, [c.id]: e.target.value }))}
                                />
                              )}
                              {c.id === 'microsoft_365' && (
                                <input
                                  className="ui-input"
                                  style={{ width: 140 }}
                                  placeholder="Tenant (default: common)"
                                  value={oauthTenant}
                                  onChange={e => setOauthTenant(e.target.value)}
                                />
                              )}
                              <Button
                                variant="primary"
                                size="sm"
                                onClick={async () => {
                                  setConnectorMsg('');
                                  try {
                                    const res = await client.call<{ authorizeUrl: string }>('connectors.oauthStart', {
                                      id: c.id,
                                      ...(oauthClientIds[c.id]?.trim() ? { clientId: oauthClientIds[c.id]!.trim() } : {}),
                                      ...(oauthClientSecrets[c.id]?.trim()
                                        ? { clientSecret: oauthClientSecrets[c.id]!.trim() }
                                        : {}),
                                      ...(c.id === 'microsoft_365' && oauthTenant.trim()
                                        ? { tenant: oauthTenant.trim() }
                                        : {}),
                                    });
                                    window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
                                    setConnectorMsg(`Opened sign-in flow for ${c.name}.`);
                                  } catch (err) {
                                    setConnectorMsg(err instanceof Error ? err.message : String(err));
                                  }
                                }}
                              >
                                Sign In…
                              </Button>
                            </>
                          )}
                        </div>

                        {cloudBrowseId === c.id && (
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {cloudFiles.length === 0 ? (
                              <div className="muted">No files found.</div>
                            ) : (
                              cloudFiles.map(f => (
                                <div key={f.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 }}>
                                  <span>{f.name}</span>
                                  <Button
                                    size="sm"
                                    disabled={!activeMatterId}
                                    onClick={async () => {
                                      if (!activeMatterId) return;
                                      setConnectorMsg('');
                                      try {
                                        const imported = await client.call<{ path: string }>('connectors.cloudImport', {
                                          id: c.id,
                                          fileId: f.id,
                                          name: f.name,
                                          mimeType: f.mimeType,
                                          matterId: activeMatterId,
                                        });
                                        setConnectorMsg(`Imported to ${imported.path}`);
                                        await refreshMatterFilesOnly(activeMatterId);
                                      } catch (err) {
                                        setConnectorMsg(err instanceof Error ? err.message : String(err));
                                      }
                                    }}
                                  >
                                    {activeMatterId ? 'Import to Active Matter' : 'Select a Matter First'}
                                  </Button>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </Card>
                ))}

                <Disclosure
                  title="Advanced & IT Integrations"
                  subtitle="Optional web search API keys, public web fetch, headless browser, and external MCP servers (DMS / Slack / QMD)"
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {advancedConnectors.map(c => (
                      <Card key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <strong>{c.name}</strong>
                              <Badge tone={c.connected ? 'local' : 'neutral'}>
                                {c.connected ? 'Ready' : 'Optional'}
                              </Badge>
                            </div>
                            <div className="muted" style={{ marginTop: 3 }}>{c.description}</div>
                          </div>
                          <Switch
                            checked={c.enabled}
                            aria-label={`Toggle ${c.name}`}
                            onCheckedChange={async checked => {
                              const updated = await client.call<ConnectorStatus>('connectors.toggle', {
                                id: c.id,
                                enabled: checked,
                              });
                              setConnectors(prev => prev.map(row => (row.id === updated.id ? updated : row)));
                            }}
                          />
                        </div>
                        {c.id === 'web_search' && (
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            {(['brave', 'tavily', 'exa'] as const).map(provider => (
                              <div key={provider} style={{ display: 'flex', gap: 6, flex: '1 1 200px' }}>
                                <input
                                  className="ui-input"
                                  style={{ flex: 1 }}
                                  type="password"
                                  placeholder={`${provider.toUpperCase()} API Key`}
                                  value={connectorTokens[provider] ?? ''}
                                  onChange={e => setConnectorTokens(prev => ({ ...prev, [provider]: e.target.value }))}
                                />
                                <Button size="sm" onClick={() => void handleSaveConnectorSecret(provider)}>
                                  Save
                                </Button>
                              </div>
                            ))}
                          </div>
                        )}
                      </Card>
                    ))}

                    <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                        <Plug size={15} />
                        <strong>External MCP Servers</strong>
                      </div>
                      <div className="muted">
                        Connect QMD, Slack, Gmail, NetDocuments, iManage, or any MCP server. Remote MCP tools automatically pause on Local Only matters, and mutating external tools require Review Slip approval.
                      </div>
                      <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} onSubmit={handleAddMcpServer}>
                        <input
                          className="ui-input"
                          placeholder="ID (e.g. qmd)"
                          value={mcpId}
                          onChange={e => setMcpId(e.target.value)}
                        />
                        <input
                          className="ui-input"
                          placeholder="Display Name"
                          value={mcpName}
                          onChange={e => setMcpName(e.target.value)}
                        />
                        <select
                          className="ui-select"
                          value={mcpTransport}
                          onChange={e => setMcpTransport(e.target.value as 'http' | 'stdio')}
                        >
                          <option value="http">HTTP / Streamable</option>
                          <option value="stdio">Local Command (stdio)</option>
                        </select>
                        <input
                          className="ui-input"
                          style={{ flex: '1 1 220px' }}
                          placeholder={mcpTransport === 'http' ? 'https://mcp.example.com/mcp' : 'npx -y @example/mcp-server'}
                          value={mcpTarget}
                          onChange={e => setMcpTarget(e.target.value)}
                        />
                        {mcpTransport === 'http' && (
                          <input
                            className="ui-input"
                            type="password"
                            style={{ flex: '1 1 180px' }}
                            placeholder="Bearer Token (optional — OS Keychain)"
                            value={mcpAuthToken}
                            onChange={e => setMcpAuthToken(e.target.value)}
                          />
                        )}
                        <Button
                          variant="primary"
                          size="sm"
                          type="submit"
                          disabled={!mcpId.trim() || !mcpName.trim() || !mcpTarget.trim()}
                        >
                          Add &amp; Connect
                        </Button>
                      </form>
                      {mcpMsg && <div className="muted">{mcpMsg}</div>}
                      {mcpServers.length === 0 ? (
                        <div className="muted">No external MCP servers configured yet.</div>
                      ) : (
                        mcpServers.map(s => (
                          <div
                            key={s.id}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              borderTop: '1px solid var(--border)',
                              paddingTop: 10,
                              gap: 10,
                            }}
                          >
                            <div>
                              <strong>{s.name}</strong>{' '}
                              <Badge tone={s.connected ? 'local' : 'warning'} dot={s.connected}>
                                {s.connected ? `Connected (${s.toolCount} tools)` : s.enabled ? 'Disconnected' : 'Paused'}
                              </Badge>{' '}
                              <Badge tone={s.effectiveLocality === 'local' ? 'local' : 'enterprise'}>
                                {s.effectiveLocality}
                              </Badge>{' '}
                              <span className="muted">{s.transport === 'http' ? s.url : s.command}</span>
                              {s.lastError && <div className="muted" style={{ color: 'var(--danger)' }}>{s.lastError}</div>}
                            </div>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                              {s.enabled && (
                                <Button
                                  size="sm"
                                  onClick={async () => {
                                    await client.call('mcp.reconnect', { id: s.id });
                                    setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                  }}
                                >
                                  Reconnect
                                </Button>
                              )}
                              <Switch
                                checked={s.enabled}
                                aria-label={`Toggle ${s.name}`}
                                onCheckedChange={async checked => {
                                  await client.call('mcp.toggle', { id: s.id, enabled: checked, connectNow: true });
                                  setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                }}
                              />
                              <Button
                                size="sm"
                                onClick={async () => {
                                  await client.call('mcp.remove', { id: s.id });
                                  setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                }}
                              >
                                Remove
                              </Button>
                            </div>
                          </div>
                        ))
                      )}
                    </Card>
                  </div>
                </Disclosure>
              </div>
            )}

            {surface === 'models' && (
              <div className="page-scroll">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <h2 className="page-title">Models &amp; Keys</h2>
                    <div className="muted" style={{ marginTop: 4 }}>
                      Connect any cloud, enterprise, or private local AI model. Keys are stored encrypted in your OS Keychain.
                    </div>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => setForceOnboarding(true)}>
                    <Sparkles size={13} /> Guided Setup Wizard
                  </Button>
                </div>

                {detectedLocalProvider && (
                  <Card tone="forest" className="onboard-local-hero">
                    <div className="onboard-local-meta">
                      <div className="onboard-local-icon">
                        <Laptop size={17} />
                      </div>
                      <div>
                        <div className="onboard-card-title-row">
                          <strong>{detectedLocalProvider.name} ready on this computer</strong>
                          <Badge tone="local" dot>Private · Offline</Badge>
                        </div>
                        <div className="muted" style={{ marginTop: 3 }}>
                          {detectedLocalProvider.models.length} local models detected ({detectedLocalProvider.models[0]!.label}).
                        </div>
                      </div>
                    </div>
                    <Button
                      variant="forest"
                      size="sm"
                      onClick={async () => {
                        setCfgMessage('');
                        try {
                          const id = `${detectedLocalProvider.vendor}/${detectedLocalProvider.models[0]!.id}`;
                          const res = await client.call<{ id: string; locality: string }>('providers.configure', {
                            id,
                            makeDefault: true,
                          });
                          setCfgError(false);
                          setCfgMessage(`Connected ${res.id} (${res.locality}).`);
                          await refreshAll();
                          setSelectedProvider(res.id);
                        } catch (err) {
                          setCfgError(true);
                          setCfgMessage(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    >
                      Use Local AI
                    </Button>
                  </Card>
                )}

                <Card>
                  <form style={{ display: 'flex', flexDirection: 'column', gap: 11 }} onSubmit={handleSaveProvider}>
                    <strong>Add or Update a Model</strong>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <select
                        className="ui-select"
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
                          className="ui-select"
                          aria-label="Suggested Models"
                          value={currentVendorReport.models.some(m => m.id === cfgModel) ? cfgModel : ''}
                          onChange={e => {
                            if (e.target.value) setCfgModel(e.target.value);
                          }}
                        >
                          <option value="">Choose model…</option>
                          {currentVendorReport.models.map(m => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                      )}

                      <input
                        className="ui-input"
                        style={{ flex: 1 }}
                        placeholder="Model ID"
                        value={cfgModel}
                        onChange={e => setCfgModel(e.target.value)}
                      />
                    </div>

                    {cfgVendor === 'azure' && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="Azure Resource Name"
                          value={cfgAzureResource}
                          onChange={e => setCfgAzureResource(e.target.value)}
                        />
                        <input
                          className="ui-input"
                          placeholder="API Version (optional)"
                          value={cfgAzureApiVersion}
                          onChange={e => setCfgAzureApiVersion(e.target.value)}
                        />
                      </div>
                    )}

                    {cfgVendor === 'bedrock' && (
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <input
                          className="ui-input"
                          placeholder="AWS Region (e.g. us-east-1)"
                          value={cfgBedrockRegion}
                          onChange={e => setCfgBedrockRegion(e.target.value)}
                        />
                        <input
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="AWS Access Key ID"
                          value={cfgBedrockAccessKey}
                          onChange={e => setCfgBedrockAccessKey(e.target.value)}
                        />
                        <input
                          className="ui-input"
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
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="GCP Project ID"
                          value={cfgVertexProject}
                          onChange={e => setCfgVertexProject(e.target.value)}
                        />
                        <input
                          className="ui-input"
                          placeholder="Location (default: us-central1)"
                          value={cfgVertexLocation}
                          onChange={e => setCfgVertexLocation(e.target.value)}
                        />
                      </div>
                    )}

                    {cfgVendor !== 'ollama' && cfgVendor !== 'lmstudio' && cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                      <input
                        className="ui-input"
                        type="password"
                        placeholder="API Key (stored encrypted in OS Keychain)"
                        value={cfgApiKey}
                        onChange={e => setCfgApiKey(e.target.value)}
                      />
                    )}

                    {cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                      <input
                        className="ui-input"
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
                      <Button variant="primary" type="submit" disabled={!cfgModel.trim()}>
                        Save &amp; Set Default
                      </Button>
                      {cfgMessage && (
                        <span className="muted" style={cfgError ? { color: 'var(--danger)' } : { color: 'var(--forest)' }}>
                          {cfgMessage}
                        </span>
                      )}
                    </div>
                  </form>
                </Card>

                {scoreboard.length > 0 && (
                  <Card style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <strong>Legal Eval Scoreboard</strong>
                    {scoreboard.map((row, idx) => (
                      <div
                        key={`${row.providerId}-${row.task}-${idx}`}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 13,
                          padding: '6px 0',
                          borderBottom: '1px solid var(--border)',
                        }}
                      >
                        <span>
                          <strong>{row.providerId}</strong> · <span className="muted">{row.task}</span>
                        </span>
                        <span>
                          {(row.meanScore * 100).toFixed(0)}%
                          {row.medianMs !== null ? ` · ${Math.round(row.medianMs)}ms` : ''}
                          {row.meanCostUsd !== null ? ` · $${row.meanCostUsd.toFixed(4)}` : ''} ({row.samples})
                        </span>
                      </div>
                    ))}
                  </Card>
                )}

                <Disclosure
                  title="All Supported Providers & Local Detection"
                  subtitle="Status of 14 supported cloud, enterprise, and local providers on this machine"
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {probeReports.map(r => (
                      <div
                        key={r.vendor}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          fontSize: 13,
                          padding: '5px 0',
                          borderBottom: '1px solid var(--border)',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                          <strong>{r.name}</strong>
                          <Badge tone={r.locality === 'local' ? 'local' : 'neutral'}>{r.locality}</Badge>
                        </span>
                        <span className="muted">{r.statusMessage}</span>
                      </div>
                    ))}
                  </div>
                </Disclosure>
              </div>
            )}
          </main>

          <section className={`studio-pane ${studioOpen ? 'studio-open' : ''}`}>
            <div className="pane-header">
              <h2>Document Studio</h2>
              <div style={{ display: 'flex', gap: 6 }}>
                {selectedDocPath && (
                  <Button size="sm" onClick={() => void handleOpenOrDownload(selectedDocPath)}>
                    {window.counselDesktop ? 'Open in Word' : 'Download'}
                  </Button>
                )}
                <Button size="sm" className="studio-toggle" onClick={() => setStudioOpen(false)}>
                  Close
                </Button>
              </div>
            </div>
            <div className="studio-body">
              <div>
                <div className="rail-section-title" style={{ padding: 0 }}>
                  <span>Matter Documents</span>
                  {activeMatterId && matterDocFiles.length >= 2 && (
                    activeBatchId ? (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          const mid = activeMatterId;
                          const bid = activeBatchId;
                          const res = await client.call<{ cancelled: boolean }>('runs.cancelBatch', { batchId: bid });
                          if (!res.cancelled && mid) {
                            setActiveBatchByMatter(prev => {
                              const next = { ...prev };
                              delete next[mid];
                              return next;
                            });
                            setBatchProgressByMatter(prev => {
                              const next = { ...prev };
                              delete next[mid];
                              return next;
                            });
                          }
                        }}
                      >
                        Stop Batch
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => void handleBatchTriageMatterFiles()}>
                        Batch Triage
                      </Button>
                    )
                  )}
                </div>

                {batchProgress && <div className="muted" style={{ marginBottom: 8 }}>{batchProgress}</div>}
                {batchSummary && (
                  <Card tone="subtle" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', marginBottom: 10 }}>
                    <strong>Parallel Batch Triage</strong>
                    {'\n'}
                    {batchSummary}
                  </Card>
                )}

                {matterDocFiles.length === 0 && matterNoteFiles.length === 0 ? (
                  <div className="muted">Upload a .docx or .pdf to inspect, check definitions, and redline it here.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {matterDocFiles.map(f => {
                      const fmt = formatStudioFileLabel(f.path);
                      return (
                        <button
                          key={f.path}
                          className={`rail-item ${selectedDocPath === f.path ? 'active' : ''}`}
                          onClick={() => void loadDocumentPreview(f.path)}
                        >
                          <span className="rail-item-label">
                            <FileText size={14} strokeWidth={1.7} />
                            <span className="rail-item-text">{fmt.label}</span>
                          </span>
                          {fmt.badge && (
                            <Badge tone={fmt.badge === 'Redline' ? 'local' : 'neutral'}>{fmt.badge}</Badge>
                          )}
                        </button>
                      );
                    })}
                    {matterNoteFiles.map(f => {
                      const fmt = formatStudioFileLabel(f.path);
                      return (
                        <button
                          key={f.path}
                          className={`rail-item ${selectedDocPath === f.path ? 'active' : ''}`}
                          onClick={() => void loadDocumentPreview(f.path)}
                        >
                          <span className="rail-item-label">
                            <BookOpen size={14} strokeWidth={1.7} />
                            <span className="rail-item-text">{fmt.label}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {selectedDocPath && (
                <>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <Button size="sm" onClick={() => void runMechanicalQa(selectedDocPath)}>
                      Run Mechanical QA
                    </Button>
                  </div>
                  {qaSummary && (
                    <Card tone="subtle" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
                      {qaSummary}
                    </Card>
                  )}
                  <div className="doc-preview">{docPreview}</div>
                </>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
