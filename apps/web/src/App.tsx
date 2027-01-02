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
  Mic,
  Paperclip,
  Plug,
  Plus,
  RefreshCw,
  Scale,
  Send,
  Settings2,
  Sparkles,
  Square,
  Table2,
  Upload,
} from 'lucide-react';
import type {
  ApprovalRequest,
  ConnectorStatus,
  InlineCardKind,
  InteractionMode,
  LiveModelsResult,
  MatterLocality,
  ProviderCapabilityReport,
  ReasoningEffort,
  VaultListResponse,
  VaultManifest,
} from '@counsel-os/contracts';
import { isCustomLoopbackEndpoint, isLoopbackEndpointAttested } from './components/loopback';
import { CounselClient, type ConnectionStatus } from './client';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Disclosure,
  SelectField,
  Separator,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from './components/ui/primitives';
import { escapeUntrustedText } from '@counsel-os/contracts/external-url';
import { ExternalLink as ConfirmedLink } from './components/ExternalLink';
import { findQuoteRangeInPreview, MarkdownContent, RedlinePreview } from './components/RichText';
import { InlineLegalCard } from './components/InlineCards';
import { ModelBenchmarks } from './components/ModelBenchmarks';
import { OnboardingWizard } from './components/OnboardingWizard';
import { buildHeaderReasoningParams, HeaderModelPicker } from './components/HeaderModelPicker';
import { LineDiffPreview } from './components/DiffPreview';
import { PlaybookImportFlow, type PlaybookProviderOption } from './components/PlaybookImportFlow';
import { VaultSwitcher } from './components/VaultSwitcher';
import { ProcessProofPanel } from './components/ProcessProofPanel';
import { TabularReviewPanel } from './components/TabularReviewPanel';
import { buildPracticeMarkdown, PRACTICE_TEMPLATES, type PracticeTemplate } from './components/practiceTemplates';
import {
  adjustVoiceSessionForManualEdit,
  applyVoiceTranscript,
  createVoiceSession,
  isVoiceEventForActiveSession,
  type VoiceSessionState,
} from './voiceDraft';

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
  reasoningEffort?: ReasoningEffort | null;
}

interface WorkspaceFile {
  path: string;
  kind: 'file' | 'dir';
  size: number;
}

interface ChatItem {
  id: string;
  role: 'user' | 'assistant' | 'error' | 'warning' | 'artifact' | 'citation' | 'tool' | 'card';
  text: string;
  meta?: Record<string, unknown>;
}

interface MatterRoundsSummary {
  matterId: string;
  roundCount: number;
  recommendedBasePath: string | null;
  totalOpenBrackets: number;
  editedInWordPaths: string[];
  convergence: {
    status: 'converging' | 'mixed' | 'diverging' | 'initial';
    headline: string;
  } | null;
}

interface DocketReport {
  asOf: string;
  windowDays: number;
  overdue: Array<{ matterId: string; date: string; action: string; source?: string; type?: string }>;
  dueSoon: Array<{ matterId: string; date: string; action: string; source?: string; type?: string }>;
  upcoming: Array<{ matterId: string; date: string; action: string; source?: string; type?: string }>;
  malformed: Array<{ matterId: string; date: string; action: string; source?: string; type?: string }>;
}

interface ExecutedContractSummary {
  id: string;
  matterId: string;
  title: string;
  counterparty: string;
  documentType: string;
  status?: 'active' | 'renewed' | 'terminated' | 'expired';
  executedPath?: string;
  effectiveDate?: string;
  expirationDate?: string;
  autoRenew: boolean;
  renewalNoticeDays?: number;
  renewalNoticeDeadline?: string;
  liabilityCap?: string;
  governingLaw?: string;
  paymentTerms?: string;
  specialCommitments: string[];
  obligations: Array<{
    id: string;
    description: string;
    dueDate?: string;
    recurring: string;
    owner: string;
    category: string;
    status: 'open' | 'completed' | 'waived';
    clauseRef?: string;
  }>;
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
  args?: string[];
  url?: string;
  enabled: boolean;
  approved: boolean;
  configHash: string;
  effectiveLocality: 'local' | 'cloud';
  connected: boolean;
  toolCount: number;
  hasCredentials?: boolean;
  lastError?: string;
}

/** The exact command or URL of a server. It can come from a vault file, so hidden characters stay visible. */
function mcpTargetText(s: ExternalMcpServerItem): string {
  if (s.transport === 'http') return escapeUntrustedText(s.url ?? '');
  return [s.command ?? '', ...(s.args ?? [])]
    .map(part => escapeUntrustedText(/^[\w@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(' ');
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

interface ProviderInfo {
  id: string;
  vendor: string;
  locality: string;
  capabilities?: { auth?: string };
  baseURL?: string;
  localityReason?: string;
}

type ActiveSurface = 'matter' | 'general' | 'practice' | 'docket' | 'approvals' | 'processes' | 'models' | 'connectors';

const VENDOR_PRESETS: Array<{
  prefix: string;
  label: string;
  group: 'hosted' | 'local' | 'enterprise';
}> = [
  { prefix: 'openai', label: 'OpenAI', group: 'hosted' },
  { prefix: 'anthropic', label: 'Anthropic', group: 'hosted' },
  { prefix: 'google', label: 'Google Gemini', group: 'hosted' },
  { prefix: 'ollama', label: 'Ollama (Local)', group: 'local' },
  { prefix: 'lmstudio', label: 'LM Studio (Local)', group: 'local' },
  { prefix: 'azure', label: 'Azure OpenAI (Enterprise)', group: 'enterprise' },
  { prefix: 'bedrock', label: 'Amazon Bedrock (Enterprise)', group: 'enterprise' },
  { prefix: 'vertex', label: 'Google Vertex AI (Enterprise)', group: 'enterprise' },
  { prefix: 'openrouter', label: 'OpenRouter', group: 'hosted' },
  { prefix: 'mistral', label: 'Mistral', group: 'hosted' },
  { prefix: 'groq', label: 'Groq', group: 'hosted' },
  { prefix: 'xai', label: 'xAI', group: 'hosted' },
  { prefix: 'deepseek', label: 'DeepSeek', group: 'hosted' },
  { prefix: 'openai-compatible', label: 'OpenAI-Compatible Server', group: 'hosted' },
];

const PRIMARY_CONNECTOR_IDS = new Set(['ecfr', 'uscode', 'courtlistener', 'edgar', 'google_drive', 'microsoft_365']);
const ENTERPRISE_AUTHS = new Set(['azure', 'sigv4', 'gcp']);
const ALLOWED_UPLOAD_EXTS = new Set(['.docx', '.pdf', '.md', '.txt', '.png', '.jpg', '.jpeg', '.webp']);

const TOOL_FRIENDLY_LABELS: Record<string, string> = {
  document_read: 'Reading document',
  workspace_read: 'Reading workspace file',
  workspace_list: 'Checking matter files',
  workspace_search: 'Searching prior matters',
  matter_write: 'Updating matter notes',
  propose_update: 'Drafting Review Slip',
  docx_read: 'Reading Word document',
  docx_apply_redlines: 'Preparing Word redline',
  docx_compare: 'Comparing Word drafts',
  docx_diff_rounds: 'Comparing negotiation rounds',
  docx_check: 'Checking definitions & cross-references',
  docx_scan_brackets: 'Scanning for open [brackets]',
  matter_round_triage: 'Analyzing negotiation rounds & convergence',
  docx_restraint_check: 'Reviewing markup restraint',
  learn_from_sent_doc: 'Learning from your final Word edits',
  prepare_outbound_kit: 'Preparing outbound client & counterparty kit',
  prepare_precall_brief: 'Preparing 60-second pre-call brief',
  docx_create_execution_package: 'Building Redline + Clean Execution package',
  record_executed_contract: 'Recording executed contract & obligations',
  portfolio_query: 'Querying executed contract portfolio',
  prepare_client_decision_brief: 'Preparing Plain-English Client Decision Brief',
  dealset_crosscheck: 'Cross-checking multi-document deal set',
  verify_provenance: 'Verifying SHA-256 provenance receipts',
  client_intake_triage: 'Running governed client intake triage',
  docket_sweep: 'Checking matter deadlines',
  ecfr_lookup: 'Checking eCFR regulations',
  uscode_lookup: 'Checking U.S. Code',
  courtlistener_search: 'Searching CourtListener case law',
  edgar_search: 'Searching SEC EDGAR filings',
  public_web_fetch: 'Reading web page',
  web_search: 'Searching the web',
  read_primitive: 'Loading legal workflow guide',
};

function friendlyToolName(raw: string): string {
  return TOOL_FRIENDLY_LABELS[raw] ?? raw.replace(/^mcp_[^_]+_/, '').replace(/_/g, ' ');
}

const REASONING_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string; shortLabel: string }> = [
  { value: 'default', label: 'Default (Model decides)', shortLabel: 'Effort: Default' },
  { value: 'low', label: 'Low (Faster, lighter reasoning)', shortLabel: 'Effort: Low' },
  { value: 'medium', label: 'Medium (Balanced)', shortLabel: 'Effort: Medium' },
  { value: 'high', label: 'High (Deep legal analysis)', shortLabel: 'Effort: High' },
];

function friendlyProviderLabel(p: { id: string; locality: string; capabilities?: { auth?: string } }): string {
  const modelPart = p.id.includes('/') ? p.id.slice(p.id.indexOf('/') + 1) : p.id;
  const loc = p.locality === 'local' ? 'Local' : ENTERPRISE_AUTHS.has(p.capabilities?.auth ?? '') ? 'Enterprise' : 'Cloud';
  return `${modelPart} · ${loc}`;
}

function isProviderPermittedForMatter(p: ProviderInfo, locality: MatterLocality): boolean {
  if (locality === 'standard') return true;
  if (locality === 'local_only') return p.locality === 'local';
  return p.locality === 'local' || ENTERPRISE_AUTHS.has(p.capabilities?.auth ?? '');
}

/** Checks `-redline-` and `-compare-` BEFORE `originals/` so real redlines never receive the Original badge (H4). */
function formatStudioFileLabel(relPath: string): { label: string; badge?: string } {
  const parts = relPath.split('/');
  const filename = parts[parts.length - 1] ?? relPath;
  if (filename === 'matter.md') return { label: 'Matter Notes', badge: 'Notes' };
  if (filename.includes('-redline-')) return { label: filename, badge: 'Redline' };
  if (filename.includes('-compare-')) return { label: filename, badge: 'Compare' };
  if (parts.includes('originals')) return { label: filename, badge: 'Original' };
  return { label: filename };
}

function honestCitationLabel(meta?: Record<string, unknown>): string {
  const kind = typeof meta?.['sourceKind'] === 'string' ? meta['sourceKind'] : '';
  const sourceId = typeof meta?.['sourceId'] === 'string' ? meta['sourceId'] : '';
  const url = typeof meta?.['url'] === 'string' ? meta['url'] : '';
  if (kind === 'ecfr' || url.includes('ecfr.gov')) return 'Retrieved from eCFR';
  if (kind === 'uscode' || url.includes('uscode.house.gov')) return 'Retrieved from U.S. Code';
  if (kind === 'courtlistener' || sourceId.startsWith('courtlistener:')) return 'CourtListener search result';
  if (kind === 'edgar' || sourceId.startsWith('edgar:')) return 'SEC EDGAR filing';
  if (kind === 'web' || sourceId.startsWith('web:')) return 'Retrieved web page';
  return 'Retrieved source';
}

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

function formatApprovalPreview(approval: ApprovalRequest): string | null {
  if (!approval.proposedContent) return null;
  if (approval.kind === 'tool_call') {
    try {
      const parsed = JSON.parse(approval.proposedContent) as { tool?: string; input?: unknown };
      return `Action: ${friendlyToolName(parsed.tool ?? 'unknown')}\nDetails:\n${JSON.stringify(parsed.input ?? {}, null, 2)}`;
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
    } else if (ev.type === 'warning') {
      items.push({ id: `w-${ev.seq}`, role: 'warning', text: String(ev.payload['message'] ?? '') });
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
    } else if (ev.type === 'card') {
      items.push({
        id: `card-${ev.seq}`,
        role: 'card',
        text: String(ev.payload['title'] ?? ''),
        meta: ev.payload,
      });
    }
  }
  return items;
}

function dedupeMatters(list: MatterSummary[]): MatterSummary[] {
  const seen = new Set<string>();
  return list.filter(m => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
}

export function App({ client }: { client: CounselClient }) {
  const [connStatus, setConnStatus] = useState<ConnectionStatus>(client.getStatus());
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const onboardingCheckedRef = useRef(false);

  const [workspaceRoot, setWorkspaceRoot] = useState<string>(client.conn.workspaceRoot ?? '');
  const [vaultManifest, setVaultManifest] = useState<VaultManifest | null>(null);
  const [vaultRegistry, setVaultRegistry] = useState<VaultListResponse | null>(null);
  const [secretStorage, setSecretStorage] = useState<'keychain' | 'libsecret' | 'file'>('keychain');
  const [surface, setSurface] = useState<ActiveSurface>('matter');
  const [matterView, setMatterView] = useState<'chat' | 'tabular'>('chat');
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioHighlight, setStudioHighlight] = useState<{
    path: string;
    quote: string;
    location?: string;
    nonce: number;
  } | null>(null);

  const [matters, setMatters] = useState<MatterSummary[]>([]);
  const [activeMatterId, setActiveMatterId] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [matterFiles, setMatterFiles] = useState<WorkspaceFile[]>([]);
  const [selectedDocPath, setSelectedDocPath] = useState<string | null>(null);
  const [docPreview, setDocPreview] = useState<string>('');
  const [qaSummary, setQaSummary] = useState<string>('');
  const [matterRounds, setMatterRounds] = useState<MatterRoundsSummary | null>(null);
  const [wordEditedBanners, setWordEditedBanners] = useState<Array<{ matterId: string; path: string }>>([]);
  const [learningWordEdit, setLearningWordEdit] = useState<string | null>(null);
  const [studioNotice, setStudioNotice] = useState<string | null>(null);
  const [pendingFinderFiles, setPendingFinderFiles] = useState<Array<{ name: string; base64: string }>>([]);
  const [finderTargetMatterId, setFinderTargetMatterId] = useState<string>('__new__');
  const [importingFinderFile, setImportingFinderFile] = useState(false);
  const dismissedWordBannerKeysRef = useRef<Set<string>>(new Set());
  const [chatItems, setChatItems] = useState<ChatItem[]>([]);
  const [draft, setDraft] = useState('');
  const [voiceStatus, setVoiceStatus] = useState<{ available: boolean; onDevice: boolean; reason?: string } | null>(null);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [runningByThread, setRunningByThread] = useState<Record<string, string>>({});
  const [dragOver, setDragOver] = useState(false);
  const [creatingSample, setCreatingSample] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingPolicyConfirm, setPendingPolicyConfirm] = useState<{
    matterId: string;
    locality: MatterLocality;
  } | null>(null);

  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [pendingProcessGatesCount, setPendingProcessGatesCount] = useState(0);
  const [approvalTargetTextByPath, setApprovalTargetTextByPath] = useState<Record<string, string>>({});
  const [decidingApprovalIds, setDecidingApprovalIds] = useState<Record<string, boolean>>({});
  const [approvalFeedback, setApprovalFeedback] = useState<Record<string, string>>({});
  const [connectors, setConnectors] = useState<ConnectorStatus[]>([]);
  const [connectorTokens, setConnectorTokens] = useState<Record<string, string>>({});
  const [connectorMsg, setConnectorMsg] = useState<string>('');
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [defaultProviderId, setDefaultProviderId] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<string>('');
  const [vaultReasoningEffort, setVaultReasoningEffort] = useState<ReasoningEffort>('default');
  const [selectedReasoningEffort, setSelectedReasoningEffort] = useState<ReasoningEffort>('default');
  const [effortSaveMsg, setEffortSaveMsg] = useState<string>('');
  const [modelsTab, setModelsTab] = useState<'setup' | 'benchmarks'>('setup');
  const [probeReports, setProbeReports] = useState<ProviderCapabilityReport[]>([]);
  const [liveModelsByVendor, setLiveModelsByVendor] = useState<Record<string, LiveModelsResult>>({});
  const [refreshingLiveModels, setRefreshingLiveModels] = useState(false);
  const [scoreboard, setScoreboard] = useState<ScoreboardRow[]>([]);
  const [mcpServers, setMcpServers] = useState<ExternalMcpServerItem[]>([]);
  const [mcpApprovalTarget, setMcpApprovalTarget] = useState<ExternalMcpServerItem | null>(null);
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
  const [docketError, setDocketError] = useState<string>('');
  const [docketNotice, setDocketNotice] = useState<string>('');
  const [docketTab, setDocketTab] = useState<'deadlines' | 'portfolio'>('deadlines');
  const [portfolioContracts, setPortfolioContracts] = useState<ExecutedContractSummary[]>([]);
  const [malformedLedgers, setMalformedLedgers] = useState<Array<{ matterId: string; path: string; error: string }>>([]);
  const [updatingObligationKey, setUpdatingObligationKey] = useState<string | null>(null);
  const [portfolioSearch, setPortfolioSearch] = useState('');
  const [portfolioAutoRenewOnly, setPortfolioAutoRenewOnly] = useState(false);

  // Your Practice editor state with unsaved-draft preservation & conflict recovery (H1, M4, M5)
  const [practiceText, setPracticeText] = useState('');
  const [savedPracticeText, setSavedPracticeText] = useState('');
  const [practiceVersion, setPracticeVersion] = useState<string | null>(null);
  const [practiceLoaded, setPracticeLoaded] = useState(false);
  const [practiceConflict, setPracticeConflict] = useState(false);
  const [practiceStatus, setPracticeStatus] = useState('');
  const [practiceTab, setPracticeTab] = useState<'view' | 'edit'>('view');
  const [practiceImportOpen, setPracticeImportOpen] = useState(false);
  const [pendingTemplateReplace, setPendingTemplateReplace] = useState<PracticeTemplate | null>(null);

  // Quick new matter form
  const [newMatterTitle, setNewMatterTitle] = useState('');
  const [newMatterCounterparty, setNewMatterCounterparty] = useState('');
  const [newMatterLocal, setNewMatterLocal] = useState(false);
  const [showNewMatter, setShowNewMatter] = useState(false);

  // Structured Provider setup form (Models & Keys view)
  const [cfgVendor, setCfgVendor] = useState('openai');
  const [cfgModel, setCfgModel] = useState('');
  const [cfgApiKey, setCfgApiKey] = useState('');
  const [cfgBaseUrl, setCfgBaseUrl] = useState('');
  const [cfgAzureResource, setCfgAzureResource] = useState('');
  const [cfgAzureApiVersion, setCfgAzureApiVersion] = useState('');
  const [cfgBedrockRegion, setCfgBedrockRegion] = useState('us-east-1');
  const [cfgBedrockAccessKey, setCfgBedrockAccessKey] = useState('');
  const [cfgBedrockSecretKey, setCfgBedrockSecretKey] = useState('');
  const [cfgVertexProject, setCfgVertexProject] = useState('');
  const [cfgVertexLocation, setCfgVertexLocation] = useState('us-central1');
  const [attestedLoopbackUrls, setAttestedLoopbackUrls] = useState<string[]>([]);
  const [cfgAttestLocalOnly, setCfgAttestLocalOnly] = useState(false);
  const [cfgAttestTouched, setCfgAttestTouched] = useState(false);
  const [cfgMessage, setCfgMessage] = useState('');
  const [cfgError, setCfgError] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const voiceSessionRef = useRef<VoiceSessionState | null>(null);
  const voiceListeningRef = useRef<boolean>(false);
  const voiceStartingRef = useRef<boolean>(false);
  const voiceRequestSeqRef = useRef<number>(0);
  const draftRef = useRef<string>('');
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const shouldStickToBottomRef = useRef(true);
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
  // Refs for Practice dirty/loaded state so WS reconnect never overwrites an unsaved draft (H1)!
  const practiceLoadedRef = useRef(false);
  const practiceDirtyRef = useRef(false);
  const vaultReasoningEffortRef = useRef<ReasoningEffort>('default');
  const touchIdPreviouslySupportedRef = useRef(false);

  const practiceDirty = practiceLoaded && practiceText !== savedPracticeText;
  practiceLoadedRef.current = practiceLoaded;
  practiceDirtyRef.current = practiceDirty;
  vaultReasoningEffortRef.current = vaultReasoningEffort;
  activeMatterIdRef.current = activeMatterId;
  activeThreadIdRef.current = activeThreadId;
  surfaceRef.current = surface;
  draftRef.current = draft;
  voiceListeningRef.current = voiceListening;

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
  const activeRunId = activeThreadId ? runningByThread[activeThreadId] ?? null : null;
  const activeBatchId = activeMatterId ? activeBatchByMatter[activeMatterId] ?? null : null;
  const batchProgress = activeMatterId ? batchProgressByMatter[activeMatterId] ?? '' : '';
  const batchSummary = activeMatterId ? batchSummaryByMatter[activeMatterId] ?? '' : '';

  const hasLocalModel = useMemo(() => providers.some(p => p.locality === 'local'), [providers]);

  const vaultFloorLocality: MatterLocality = vaultManifest?.defaultLocality ?? 'standard';
  const effectiveMatterLocality: MatterLocality = useMemo(() => {
    const rank: Record<MatterLocality, number> = { standard: 0, enterprise_only: 1, local_only: 2 };
    if (surface === 'matter' && activeMatter) {
      return rank[activeMatter.locality] >= rank[vaultFloorLocality] ? activeMatter.locality : vaultFloorLocality;
    }
    return vaultFloorLocality;
  }, [surface, activeMatter, vaultFloorLocality]);

  // Filter selectable models to those permitted by the active matter's privacy policy (H5 / Fable #1).
  const allowedProvidersForMatter = useMemo(
    () => providers.filter(p => isProviderPermittedForMatter(p, effectiveMatterLocality)),
    [providers, effectiveMatterLocality],
  );

  // Automatically switch selectedProvider to a permitted model when entering a local_only / enterprise_only matter (H5).
  useEffect(() => {
    if (allowedProvidersForMatter.length === 0) return;
    if (!allowedProvidersForMatter.some(p => p.id === selectedProvider)) {
      setSelectedProvider(allowedProvidersForMatter[0]!.id);
    }
  }, [allowedProvidersForMatter, selectedProvider]);

  const matterBlockedByNoAllowedModel =
    surface === 'matter' && activeMatter !== null && providers.length > 0 && allowedProvidersForMatter.length === 0;

  const currentVendorReport = useMemo(
    () => probeReports.find(r => r.vendor === cfgVendor),
    [probeReports, cfgVendor],
  );
  const currentVendorLive = liveModelsByVendor[cfgVendor] ?? null;
  const currentVendorModels = useMemo(() => {
    if (currentVendorLive && currentVendorLive.models.length > 0) return currentVendorLive.models;
    return currentVendorReport?.models ?? [];
  }, [currentVendorLive, currentVendorReport]);

  const detectedLocalProvider = useMemo(
    () => probeReports.find(r => r.locality === 'local' && r.configured && r.models.length > 0) ?? null,
    [probeReports],
  );

  // Auto-scroll chat to bottom when new tokens/items arrive unless user scrolled up (H7 / Fable #8).
  useEffect(() => {
    const el = messagesScrollRef.current;
    if (!el || !shouldStickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [chatItems, activeRunId]);

  // Stop dictation if the active matter becomes blocked by privacy policy (M7).
  useEffect(() => {
    if (matterBlockedByNoAllowedModel && (voiceListeningRef.current || voiceStartingRef.current)) {
      stopVoiceIfActive(true);
    }
  }, [matterBlockedByNoAllowedModel]);

  // L5: Re-check macOS on-device voice availability when returning from System Settings.
  useEffect(() => {
    if (!window.counselDesktop?.voiceStatus) return;
    const onFocus = () => {
      void window.counselDesktop?.voiceStatus?.().then(status => {
        setVoiceStatus(status);
      });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  function selectMatter(nextMatterId: string | null, nextSurface: ActiveSurface = 'matter') {
    if (nextMatterId === activeMatterIdRef.current && nextSurface === surfaceRef.current) {
      return;
    }
    stopVoiceIfActive(true);
    setDraft('');
    matterLoadSeqRef.current += 1;
    threadLoadSeqRef.current += 1;
    docPreviewSeqRef.current += 1;
    qaSeqRef.current += 1;
    activeMatterIdRef.current = nextMatterId;
    activeThreadIdRef.current = null;
    shouldStickToBottomRef.current = true;
    setActiveMatterId(nextMatterId);
    setSurface(nextSurface);
    setThreads([]);
    setActiveThreadId(null);
    setChatItems([]);
    setMatterFiles([]);
    setSelectedDocPath(null);
    setDocPreview('');
    setQaSummary('');
    setMatterRounds(null);
    setWordEditedBanners([]);
    setStudioNotice(null);
    setActionError(null);
    setPendingPolicyConfirm(null);
  }

  async function refreshVaultRegistry() {
    try {
      const reg = window.counselDesktop?.listVaults
        ? await window.counselDesktop.listVaults()
        : await client.call<VaultListResponse>('vault.list');
      setVaultRegistry(reg);
    } catch {
      /* non-fatal */
    }
  }

  async function refreshAll() {
    const [info, mList, aList, cList, probe] = await Promise.all([
      client.call<{
        workspaceRoot?: string;
        secretStorage?: 'keychain' | 'libsecret' | 'file';
        defaultProviderId?: string | null;
        reasoningEffort?: ReasoningEffort;
        attestedLoopbackUrls?: string[];
        vault?: VaultManifest;
        providers: ProviderInfo[];
      }>('workspace.info'),
      client.call<MatterSummary[]>('matters.list'),
      client.call<ApprovalRequest[]>('approvals.list'),
      client.call<ConnectorStatus[]>('connectors.list'),
      client.call<ProviderCapabilityReport[]>('providers.probe').catch(() => [] as ProviderCapabilityReport[]),
    ]);
    if (info.workspaceRoot) setWorkspaceRoot(info.workspaceRoot);
    if (info.vault) setVaultManifest(info.vault);
    if (info.secretStorage) setSecretStorage(info.secretStorage);
    if (Array.isArray(info.attestedLoopbackUrls)) setAttestedLoopbackUrls(info.attestedLoopbackUrls);
    void refreshVaultRegistry();
    setProviders(info.providers);
    setDefaultProviderId(info.defaultProviderId ?? info.providers[0]?.id ?? null);
    if (info.reasoningEffort) {
      setVaultReasoningEffort(info.reasoningEffort);
      vaultReasoningEffortRef.current = info.reasoningEffort;
      if (!activeThreadIdRef.current) {
        setSelectedReasoningEffort(info.reasoningEffort);
      }
    }
    setProbeReports(probe);
    setSelectedProvider(prev => {
      if (prev && info.providers.some(p => p.id === prev)) return prev;
      if (info.defaultProviderId && info.providers.some(p => p.id === info.defaultProviderId)) {
        return info.defaultProviderId;
      }
      return info.providers[0]?.id ?? '';
    });
    setMatters(dedupeMatters(mList));
    setApprovals(aList);
    setConnectors(cList);
    if (!activeMatterIdRef.current && surfaceRef.current === 'matter' && mList[0]) {
      setActiveMatterId(mList[0].id);
    }
    // Check refs (NOT stale state) so a WS reconnect NEVER overwrites an unsaved Practice edit (H1)!
    if (!practiceLoadedRef.current && !practiceDirtyRef.current) {
      try {
        const p = await client.getPractice();
        if (!practiceDirtyRef.current) {
          setPracticeText(p.content);
          setSavedPracticeText(p.content);
          setPracticeVersion(p.version);
          setPracticeLoaded(true);
        }
      } catch {
        /* ignore */
      }
    }
    if (!onboardingCheckedRef.current) {
      onboardingCheckedRef.current = true;
      if (info.providers.length === 0) {
        setOnboardingOpen(true);
      }
    }
  }

  async function refreshMatterFilesOnly(matterId: string) {
    try {
      const [detail, rounds] = await Promise.all([
        client.call<{ files: WorkspaceFile[] }>('matters.get', { id: matterId }),
        client.call<MatterRoundsSummary>('matters.rounds', { matterId }).catch(() => null),
      ]);
      if (activeMatterIdRef.current === matterId) {
        setMatterFiles(detail.files);
        if (rounds) {
          setMatterRounds(rounds);
          const filtered = rounds.editedInWordPaths
            .filter(p => !dismissedWordBannerKeysRef.current.has(`${matterId}::${p}`))
            .map(p => ({ matterId, path: p }));
          setWordEditedBanners(filtered);
        }
      }
    } catch {
      /* ignore transient refresh failure */
    }
  }

  async function loadThreadEvents(threadId: string) {
    const seq = ++threadLoadSeqRef.current;
    const res = await client.call<{
      thread?: ThreadSummary;
      events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
    }>('threads.get', { id: threadId });
    if (seq !== threadLoadSeqRef.current || activeThreadIdRef.current !== threadId) return;
    setSelectedReasoningEffort(res.thread?.reasoningEffort ?? vaultReasoningEffortRef.current);
    const persisted = eventsToChatItems(res.events);
    const liveStream = activeStreamsRef.current.get(threadId);
    if (!liveStream) {
      setChatItems(persisted);
      return;
    }
    // M9: Deduplicate cards, artifacts, and citations already persisted mid-run when returning to a running thread
    const persistedKeys = new Set(
      persisted
        .filter(i => i.role === 'card' || i.role === 'artifact' || i.role === 'citation')
        .map(i => `${i.role}::${i.text}::${String(i.meta?.['cardKind'] ?? '')}`),
    );
    const remainingLive = liveStream.items.filter(
      i => !persistedKeys.has(`${i.role}::${i.text}::${String(i.meta?.['cardKind'] ?? '')}`),
    );
    setChatItems([...persisted, ...remainingLive]);
  }

  async function loadMatterDetail(matterId: string) {
    const seq = ++matterLoadSeqRef.current;
    const [detail, rounds] = await Promise.all([
      client.call<{
        matter: MatterSummary;
        files: WorkspaceFile[];
        threads: ThreadSummary[];
      }>('matters.get', { id: matterId }),
      client.call<MatterRoundsSummary>('matters.rounds', { matterId }).catch(() => null),
    ]);
    if (seq !== matterLoadSeqRef.current || activeMatterIdRef.current !== matterId) return;
    setMatterFiles(detail.files);
    setThreads(detail.threads);
    setMatterRounds(rounds);
    setWordEditedBanners(
      rounds
        ? rounds.editedInWordPaths
            .filter(p => !dismissedWordBannerKeysRef.current.has(`${matterId}::${p}`))
            .map(p => ({ matterId, path: p }))
        : [],
    );
    const nextThread = detail.threads[0]?.id ?? null;
    activeThreadIdRef.current = nextThread;
    setActiveThreadId(nextThread);
    if (nextThread) await loadThreadEvents(nextThread);
    else {
      setChatItems([]);
      setSelectedReasoningEffort(vaultReasoningEffortRef.current);
    }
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
    else {
      setChatItems([]);
      setSelectedReasoningEffort(vaultReasoningEffortRef.current);
    }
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
          event: {
            type: string;
            text?: string;
            message?: string;
            path?: string;
            title?: string;
            url?: string;
            sourceId?: string;
            sourceKind?: string;
            name?: string;
            isError?: boolean;
          };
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
          buf.items.push({
            id: `tool-${p.runId}-${buf.items.length}`,
            role: 'tool',
            text: `${friendlyToolName(ev.name)}…`,
          });
        } else if (ev.type === 'tool_result' && ev.name) {
          buf.items.push({
            id: `toolr-${p.runId}-${buf.items.length}`,
            role: 'tool',
            text: ev.isError ? `${friendlyToolName(ev.name)} reported an issue` : `Completed: ${friendlyToolName(ev.name)}`,
          });
        } else if (ev.type === 'error') {
          buf.items.push({ id: `err-${p.runId}-${buf.items.length}`, role: 'error', text: ev.message ?? 'Run failed' });
        } else if (ev.type === 'warning' && ev.message) {
          buf.items.push({ id: `warn-${p.runId}-${buf.items.length}`, role: 'warning', text: ev.message });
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
        } else if (ev.type === 'card') {
          buf.items.push({
            id: `card-${p.runId}-${buf.items.length}`,
            role: 'card',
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
                !item.id.startsWith(`warn-${p.runId}-`) &&
                !item.id.startsWith(`art-${p.runId}-`) &&
                !item.id.startsWith(`cit-${p.runId}-`) &&
                !item.id.startsWith(`card-${p.runId}-`),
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
        void client.call<MatterSummary[]>('matters.list').then(list => setMatters(dedupeMatters(list)));
      } else if (notif.event === 'ledger.updated') {
        if (surfaceRef.current === 'docket') {
          void client.call<DocketReport>('docket.sweep', { windowDays: 60 }).then(setDocket).catch(err =>
            setDocketError(err instanceof Error ? err.message : 'Could not refresh deadlines.'),
          );
          void client
            .call<{ contracts: ExecutedContractSummary[]; malformedLedgers?: Array<{ matterId: string; path: string; error: string }> }>('ledger.list')
            .then(r => {
              setPortfolioContracts(r.contracts ?? []);
              setMalformedLedgers(r.malformedLedgers ?? []);
            })
            .catch(err => setDocketError(err instanceof Error ? err.message : 'Could not refresh portfolio.'));
        }
      } else if (notif.event === 'connector.updated') {
        setConnectors(notif.payload as ConnectorStatus[]);
      } else if (notif.event === 'providers.updated') {
        const pu = notif.payload as {
          defaultProviderId?: string;
          reasoningEffort?: ReasoningEffort;
          threadId?: string;
          threadReasoningEffort?: ReasoningEffort;
        };
        if (pu?.defaultProviderId) {
          setDefaultProviderId(pu.defaultProviderId);
          setSelectedProvider(pu.defaultProviderId);
        }
        if (pu?.reasoningEffort) {
          setVaultReasoningEffort(pu.reasoningEffort);
          vaultReasoningEffortRef.current = pu.reasoningEffort;
          if (!activeThreadIdRef.current || pu.threadId === activeThreadIdRef.current) {
            setSelectedReasoningEffort(pu.threadReasoningEffort ?? pu.reasoningEffort);
          }
        }
      } else if (notif.event === 'vault.updated') {
        const vu = notif.payload as { manifest?: VaultManifest };
        if (vu?.manifest) {
          setVaultManifest(vu.manifest);
          void refreshVaultRegistry();
        }
      } else if (notif.event === 'vault.registry.updated') {
        const nextReg = notif.payload as VaultListResponse | null;
        if (nextReg && Array.isArray(nextReg.vaults)) {
          setVaultRegistry(nextReg);
        } else {
          void refreshVaultRegistry();
        }
      } else if (notif.event === 'matter.wordEdited') {
        const we = notif.payload as { matterId?: string; path?: string };
        if (we?.matterId && we?.path) {
          // New edit hash arrived -> clear any prior local dismiss for this path
          dismissedWordBannerKeysRef.current.delete(`${we.matterId}::${we.path}`);
          if (activeMatterIdRef.current === we.matterId) {
            setWordEditedBanners(prev =>
              prev.some(b => b.matterId === we.matterId && b.path === we.path)
                ? prev
                : [...prev, { matterId: we.matterId!, path: we.path! }],
            );
            void refreshMatterFilesOnly(we.matterId);
          }
        }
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
            [mid]: `Reviewed ${bp.completed}/${bp.total} (${bp.item.label}: ${bp.item.status})`,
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
          setActionError(`Batch review failed: ${bf.error}`);
        }
        if (bf.parentThreadId === activeThreadIdRef.current) {
          void loadThreadEvents(bf.parentThreadId);
        }
      }
    });

    // H6: Queue Finder-opened files and let the lawyer confirm target matter instead of silently uploading!
    const enqueueExternalDrop = (payload: { name: string; base64: string }) => {
      if (!mounted) return;
      setPendingFinderFiles(prev => [...prev, payload]);
      setFinderTargetMatterId(activeMatterIdRef.current ?? '__new__');
    };

    const unsubExternalFile = window.counselDesktop?.onOpenExternalFile?.(payload => {
      enqueueExternalDrop(payload);
    });

    const unsubFocusComposer = window.counselDesktop?.onFocusComposer?.(() => {
      if (!mounted) return;
      setOnboardingOpen(false);
      if (surfaceRef.current !== 'matter' && surfaceRef.current !== 'general') {
        setSurface('matter');
      }
      setTimeout(() => composerInputRef.current?.focus(), 0);
    });

    const unsubVoiceEvent = window.counselDesktop?.onVoiceEvent?.(ev => {
      if (!mounted) return;
      const currentContext = {
        matterId: surfaceRef.current === 'general' ? null : activeMatterIdRef.current,
        threadId: activeThreadIdRef.current,
      };
      if (!isVoiceEventForActiveSession(voiceSessionRef.current, ev, currentContext)) {
        return;
      }
      if (ev.type === 'ready') {
        setVoiceError(null);
        setVoiceListening(true);
      } else if (ev.type === 'partial' || ev.type === 'final') {
        const spoken = (ev.text ?? '').trim();
        if (spoken) {
          const { nextDraft, nextSession } = applyVoiceTranscript(voiceSessionRef.current, draftRef.current, spoken);
          voiceSessionRef.current = nextSession;
          draftRef.current = nextDraft;
          setDraft(nextDraft);
        }
        if (ev.type === 'final') {
          voiceSessionRef.current = null;
          setVoiceListening(false);
        }
      } else if (ev.type === 'error') {
        setVoiceError(ev.message ?? 'Voice dictation error.');
        voiceSessionRef.current = null;
        setVoiceListening(false);
      } else if (ev.type === 'stopped') {
        voiceSessionRef.current = null;
        setVoiceListening(false);
      }
    });

    void window.counselDesktop?.voiceStatus?.().then(status => {
      if (mounted) setVoiceStatus(status);
    });

    client
      .connect()
      .then(() => {
        if (!mounted) return;
        setConnStatus('connected');
        return refreshAll();
      })
      .then(() => {
        if (!mounted) return;
        void window.counselDesktop?.consumePendingExternalFiles?.().then(list => {
          if (mounted && Array.isArray(list) && list.length > 0) {
            setPendingFinderFiles(prev => [...prev, ...list]);
            setFinderTargetMatterId(activeMatterIdRef.current ?? '__new__');
          }
        });
      })
      .catch(() => {
        if (mounted) setConnStatus(client.getStatus());
      });

    return () => {
      mounted = false;
      unsubStatus();
      unsubNotif();
      unsubExternalFile?.();
      unsubFocusComposer?.();
      unsubVoiceEvent?.();
      if (voiceListeningRef.current || voiceSessionRef.current || voiceStartingRef.current) {
        voiceRequestSeqRef.current += 1;
        voiceStartingRef.current = false;
        voiceSessionRef.current = null;
        void window.counselDesktop?.voiceStop?.({ discard: true });
      }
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
      if (!practiceDirtyRef.current) {
        void client
          .getPractice()
          .then(p => {
            if (!practiceDirtyRef.current) {
              setPracticeText(p.content);
              setSavedPracticeText(p.content);
              setPracticeVersion(p.version);
              setPracticeLoaded(true);
              setPracticeConflict(false);
            }
          })
          .catch(err => setPracticeStatus(err instanceof Error ? err.message : 'Could not load Your Practice'));
      }
    } else if (surface === 'docket') {
      setDocketError('');
      setDocketNotice('');
      void client
        .call<DocketReport>('docket.sweep', { windowDays: 60 })
        .then(setDocket)
        .catch(err => setDocketError(err instanceof Error ? err.message : 'Could not load deadlines.'));
      void client
        .call<{ contracts: ExecutedContractSummary[]; malformedLedgers?: Array<{ matterId: string; path: string; error: string }> }>('ledger.list')
        .then(r => {
          setPortfolioContracts(r.contracts ?? []);
          setMalformedLedgers(r.malformedLedgers ?? []);
        })
        .catch(err => setDocketError(err instanceof Error ? err.message : 'Could not load executed contracts portfolio.'));
    } else if (surface === 'models') {
      void client
        .call<ProviderCapabilityReport[]>('providers.probe')
        .then(reports => {
          setProbeReports(reports);
          const cur = reports.find(r => r.vendor === cfgVendor);
          if (cur?.configured && !liveModelsByVendor[cfgVendor]) {
            void handleRefreshVendorModels(cfgVendor, { baseURL: cur.baseURL });
          }
        })
        .catch(() => {});
      void client
        .call<{ rows: ScoreboardRow[] }>('evals.scoreboard')
        .then(r => setScoreboard(r.rows))
        .catch(() => {});
    } else if (surface === 'connectors') {
      void client.call<ExternalMcpServerItem[]>('mcp.list').then(setMcpServers).catch(() => {});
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
        locality: newMatterLocal && hasLocalModel ? 'local_only' : 'standard',
      });
      setNewMatterTitle('');
      setNewMatterCounterparty('');
      setNewMatterLocal(false);
      setShowNewMatter(false);
      setMatters(prev => dedupeMatters([created, ...prev]));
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
    if (providers.length === 0) {
      setOnboardingOpen(true);
      return;
    }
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
    shouldStickToBottomRef.current = true;
    if (threadId === activeThreadIdRef.current) {
      setChatItems(prev => [...prev, { id: `local-u-${Date.now()}`, role: 'user', text: message }]);
    }
    const chosenProvider = allowedProvidersForMatter.some(p => p.id === selectedProvider)
      ? selectedProvider
      : allowedProvidersForMatter[0]?.id;
    try {
      const { runId } = await client.call<{ runId: string }>('runs.start', {
        threadId,
        message,
        expectedMatterId,
        reasoningEffort: selectedReasoningEffort,
        ...(chosenProvider ? { providerId: chosenProvider } : {}),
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

  function stopVoiceIfActive(discard = false) {
    if (discard) {
      voiceRequestSeqRef.current += 1;
    }
    if (!voiceListeningRef.current && !voiceSessionRef.current && !voiceStartingRef.current) return;
    voiceStartingRef.current = false;
    if (discard) {
      voiceSessionRef.current = null;
    }
    setVoiceListening(false);
    void window.counselDesktop?.voiceStop?.({ discard });
  }

  async function toggleVoiceDictation() {
    setVoiceError(null);
    if (voiceListeningRef.current || voiceStartingRef.current) {
      stopVoiceIfActive(voiceStartingRef.current);
      return;
    }
    if (!window.counselDesktop?.voiceStart) return;
    const matterId = surfaceRef.current === 'general' ? null : activeMatterIdRef.current;
    const threadId = activeThreadIdRef.current;
    const reqSeq = ++voiceRequestSeqRef.current;
    voiceStartingRef.current = true;
    let res: { ok: boolean; sessionId?: number; error?: string };
    try {
      res = await window.counselDesktop.voiceStart();
    } finally {
      if (voiceRequestSeqRef.current === reqSeq) {
        voiceStartingRef.current = false;
      }
    }
    const currentMatterId = surfaceRef.current === 'general' ? null : activeMatterIdRef.current;
    if (
      voiceRequestSeqRef.current !== reqSeq ||
      currentMatterId !== matterId ||
      activeThreadIdRef.current !== threadId
    ) {
      if (res.ok) {
        void window.counselDesktop?.voiceStop?.({ discard: true });
      }
      return;
    }
    if (!res.ok) {
      voiceSessionRef.current = null;
      setVoiceError(res.error ?? 'Could not start on-device voice dictation.');
      setVoiceListening(false);
    } else {
      voiceSessionRef.current = createVoiceSession({
        sessionId: res.sessionId ?? Date.now(),
        matterId,
        threadId,
        currentDraft: draftRef.current,
      });
      setVoiceListening(true);
      composerInputRef.current?.focus();
    }
  }

  async function handleCopyText(text: string, html?: string) {
    if (window.counselDesktop?.copyRichText) {
      const res = await window.counselDesktop.copyRichText({ text, html });
      if (res.ok) return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  }

  async function handleExportBriefPdf(
    brief: Record<string, unknown>,
    matterId?: string | null,
  ): Promise<{ path: string; fileName: string } | null> {
    const targetMatterId = matterId ?? activeMatterIdRef.current;
    if (!targetMatterId) {
      setActionError('Open a matter before exporting a Client Decision Brief PDF.');
      return null;
    }
    const res = await client.call<{ path: string; fileName: string; bytes: number }>('documents.exportBrief', {
      matterId: targetMatterId,
      brief,
    });
    if (activeMatterIdRef.current === targetMatterId) {
      void refreshMatterFilesOnly(targetMatterId);
    }
    return { path: res.path, fileName: res.fileName };
  }

  async function handleToggleObligationStatus(
    matterId: string,
    contractId: string,
    obligationId: string,
    currentStatus: 'open' | 'completed' | 'waived',
  ) {
    const key = `${matterId}::${contractId}::${obligationId}`;
    if (updatingObligationKey === key) return;
    setUpdatingObligationKey(key);
    setDocketError('');
    setDocketNotice('');
    const nextStatus = currentStatus === 'open' ? 'completed' : 'open';
    try {
      const updated = await client.call<{ rolledForwardTo?: string }>('ledger.updateObligation', {
        matterId,
        contractId,
        obligationId,
        status: nextStatus,
      });
      const [dRes, lRes] = await Promise.all([
        client.call<DocketReport>('docket.sweep', { windowDays: 60 }),
        client.call<{ contracts: ExecutedContractSummary[]; malformedLedgers?: Array<{ matterId: string; path: string; error: string }> }>('ledger.list'),
      ]);
      setDocket(dRes);
      setPortfolioContracts(lRes.contracts ?? []);
      setMalformedLedgers(lRes.malformedLedgers ?? []);
      if (updated.rolledForwardTo) {
        setDocketNotice(`Recurring obligation completed — automatically rolled forward to ${updated.rolledForwardTo}.`);
      }
    } catch (err) {
      setDocketError(err instanceof Error ? err.message : 'Could not update obligation status.');
    } finally {
      setUpdatingObligationKey(null);
    }
  }

  async function handleUpdateContractStatus(
    matterId: string,
    contractId: string,
    status: 'active' | 'renewed' | 'terminated' | 'expired',
  ) {
    setDocketError('');
    setDocketNotice('');
    try {
      await client.call('ledger.updateContractStatus', { matterId, contractId, status });
      const [dRes, lRes] = await Promise.all([
        client.call<DocketReport>('docket.sweep', { windowDays: 60 }),
        client.call<{ contracts: ExecutedContractSummary[]; malformedLedgers?: Array<{ matterId: string; path: string; error: string }> }>('ledger.list'),
      ]);
      setDocket(dRes);
      setPortfolioContracts(lRes.contracts ?? []);
      setMalformedLedgers(lRes.malformedLedgers ?? []);
    } catch (err) {
      setDocketError(err instanceof Error ? err.message : 'Could not update contract status.');
    }
  }

  async function handleRevealInFolder(path: string) {
    setActionError(null);
    if (!window.counselDesktop?.revealInFolder) return;
    const res = await window.counselDesktop.revealInFolder(path);
    if (!res.ok && res.error) {
      setActionError(res.error);
    }
  }

  async function handleSend(e?: React.FormEvent) {
    e?.preventDefault();
    stopVoiceIfActive(true);
    const message = draft.trim();
    if (!message || activeRunId || matterBlockedByNoAllowedModel) return;
    setDraft('');
    draftRef.current = '';
    await sendPromptToThread(message);
  }

  async function handleUploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setActionError(null);
    const validFiles = Array.from(files).filter(f => {
      const dot = f.name.lastIndexOf('.');
      const ext = dot >= 0 ? f.name.slice(dot).toLowerCase() : '';
      return ALLOWED_UPLOAD_EXTS.has(ext);
    });
    if (validFiles.length === 0) {
      setActionError('Unsupported file type. Upload a Word (.docx), PDF, Markdown, text, or image file.');
      return;
    }
    try {
      let targetMatterId = activeMatterIdRef.current;
      if (!targetMatterId) {
        const created = await client.call<MatterSummary>('matters.create', {
          title: validFiles[0]!.name.replace(/\.[^.]+$/, ''),
        });
        targetMatterId = created.id;
        setMatters(prev => dedupeMatters([created, ...prev]));
        selectMatter(created.id, 'matter');
      }
      let lastUploadedPath: string | null = null;
      for (const f of validFiles) {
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

  async function loadDocumentPreview(path: string, opts?: { highlightQuote?: string | null; location?: string }) {
    const seq = ++docPreviewSeqRef.current;
    qaSeqRef.current += 1;
    const matterId = activeMatterIdRef.current;
    setSelectedDocPath(path);
    setStudioOpen(true);
    setQaSummary('');
    if (opts?.highlightQuote?.trim()) {
      setStudioHighlight(prev => ({
        path,
        quote: opts.highlightQuote!.trim(),
        ...(opts.location ? { location: opts.location } : {}),
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    } else {
      setStudioHighlight(null);
    }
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
      const report = await client.call<{
        findings?: Array<{ type: string; severity?: string; message: string; locations?: string[] }>;
      }>('documents.check', { path });
      if (seq !== qaSeqRef.current || activeMatterIdRef.current !== matterId) return;
      const list = report.findings ?? [];
      setQaSummary(
        list.length === 0
          ? 'No drafting consistency defects found (defined terms, cross-references, and exhibits look clean).'
          : `${list.length} consistency ${list.length === 1 ? 'note' : 'notes'}:\n${list
              .slice(0, 12)
              .map(f => {
                const loc = f.locations && f.locations.length > 0 ? ` (${f.locations.slice(0, 2).join(', ')})` : '';
                return `• [${f.type.replace(/_/g, ' ')}] ${f.message}${loc}`;
              })
              .join('\n')}`,
      );
    } catch (err) {
      if (seq !== qaSeqRef.current || activeMatterIdRef.current !== matterId) return;
      setQaSummary(err instanceof Error ? err.message : 'Draft check failed');
    }
  }

  async function handleOpenOrDownload(path: string) {
    setActionError(null);
    try {
      if (window.counselDesktop) {
        const res = await window.counselDesktop.openFile(path);
        if (res.ok) return;
        setActionError(res.error ?? 'Could not open file.');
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
      const current = matters.find(m => m.id === matterId);
      // Milestone D (M6, L1, L2): Require Touch ID when relaxing `local_only` -> cloud/enterprise; put destination FIRST so long titles never truncate it!
      if ((current?.locality === 'local_only' || !current) && locality !== 'local_only' && window.counselDesktop?.confirmTouchId) {
        const destLabel = locality === 'enterprise_only' ? 'Enterprise Cloud AI' : 'Cloud AI';
        const titleSnippet = current?.title ? ` on "${current.title.slice(0, 70)}"` : '';
        const touch = await window.counselDesktop.confirmTouchId({
          reason: `allow ${destLabel} (relax Local Only${titleSnippet})`,
        });
        if (touch.supported) {
          touchIdPreviouslySupportedRef.current = true;
          if (!touch.verified) {
            setActionError(touch.error ?? 'Touch ID confirmation cancelled — matter remains Local Only.');
            return;
          }
        } else if (touchIdPreviouslySupportedRef.current) {
          // M6: Touch ID was previously available on this Mac and is now locked out / unavailable — fail closed!
          setActionError('Touch ID is temporarily unavailable or locked out. Unlock Touch ID in macOS before relaxing Local Only privacy.');
          return;
        }
      }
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
    if (decidingApprovalIds[approval.id]) return;
    setDecidingApprovalIds(prev => ({ ...prev, [approval.id]: true }));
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
        if (decision === 'approve' && approval.kind === 'practice_update' && approval.targetPath === 'practice/practice.md') {
          try {
            const latest = await client.getPractice();
            setPracticeText(latest.content);
            setSavedPracticeText(latest.content);
            setPracticeVersion(latest.version);
            setPracticeLoaded(true);
          } catch {
            /* non-fatal refresh */
          }
        } else if (
          decision === 'approve' &&
          (approval.kind === 'practice_update' || approval.kind === 'counterparty_update') &&
          approval.targetPath &&
          approval.proposedContent !== undefined
        ) {
          setApprovalTargetTextByPath(prev => ({ ...prev, [approval.targetPath!]: approval.proposedContent! }));
        }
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
    } finally {
      setDecidingApprovalIds(prev => {
        const next = { ...prev };
        delete next[approval.id];
        return next;
      });
    }
  }

  async function handleRefreshVendorModels(vendor = cfgVendor, opts: { apiKey?: string; baseURL?: string } = {}) {
    setRefreshingLiveModels(true);
    try {
      const res = await client.call<LiveModelsResult>('providers.listModels', {
        vendor,
        ...(opts.apiKey?.trim() ? { apiKey: opts.apiKey.trim() } : {}),
        ...(opts.baseURL?.trim() ? { baseURL: opts.baseURL.trim() } : {}),
      });
      setLiveModelsByVendor(prev => ({ ...prev, [vendor]: res }));
      if (res.authError && vendor === cfgVendor) {
        setCfgError(true);
        setCfgMessage(res.warning ?? 'Provider rejected API key.');
      }
      if (vendor === cfgVendor && res.models.length > 0 && !cfgModel.trim()) {
        setCfgModel(res.models[0]!.id);
      }
    } catch (err) {
      if (vendor === cfgVendor) {
        setCfgError(true);
        setCfgMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setRefreshingLiveModels(false);
    }
  }

  async function handleHeaderReasoningChange(next: ReasoningEffort) {
    const threadId = activeThreadIdRef.current;
    setSelectedReasoningEffort(next);
    if (!threadId) {
      setVaultReasoningEffort(next);
      vaultReasoningEffortRef.current = next;
    }
    try {
      await client.call('providers.setReasoningEffort', buildHeaderReasoningParams(next, threadId));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleVaultReasoningChange(next: ReasoningEffort) {
    setVaultReasoningEffort(next);
    vaultReasoningEffortRef.current = next;
    if (!activeThreadIdRef.current) {
      setSelectedReasoningEffort(next);
    }
    setEffortSaveMsg('');
    try {
      await client.call('providers.setReasoningEffort', {
        reasoningEffort: next,
        persistVaultDefault: true,
      });
      setEffortSaveMsg(`Saved default reasoning effort: ${next}.`);
    } catch (err) {
      setEffortSaveMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveProvider(e: React.FormEvent) {
    e.preventDefault();
    setCfgMessage('');
    setCfgError(false);
    const providerId = `${cfgVendor}/${cfgModel.trim()}`;
    const extra: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    let topLevelKey: string | undefined = cfgApiKey.trim() || undefined;

    if (cfgVendor === 'azure') {
      if (cfgAzureResource.trim()) extra['resourceName'] = cfgAzureResource.trim();
      if (cfgAzureApiVersion.trim()) extra['apiVersion'] = cfgAzureApiVersion.trim();
      if (cfgApiKey.trim()) secrets['apiKey'] = cfgApiKey.trim();
      topLevelKey = undefined;
    } else if (cfgVendor === 'bedrock') {
      if (cfgBedrockRegion.trim()) extra['region'] = cfgBedrockRegion.trim();
      if (cfgBedrockAccessKey.trim()) secrets['accessKeyId'] = cfgBedrockAccessKey.trim();
      if (cfgBedrockSecretKey.trim()) secrets['secretAccessKey'] = cfgBedrockSecretKey.trim();
      topLevelKey = undefined;
    } else if (cfgVendor === 'vertex') {
      if (cfgVertexProject.trim()) extra['project'] = cfgVertexProject.trim();
      if (cfgVertexLocation.trim()) extra['location'] = cfgVertexLocation.trim();
      topLevelKey = undefined;
    }

    const showLoopbackAttest = isCustomLoopbackEndpoint(cfgVendor, cfgBaseUrl);
    const sendLoopbackAttest = showLoopbackAttest && (cfgAttestTouched || cfgAttestLocalOnly);

    try {
      const testRes = await client.call<{ verified: boolean; localityReason?: string }>('providers.test', {
        id: providerId,
        ...(topLevelKey ? { apiKey: topLevelKey } : {}),
        ...(cfgBaseUrl.trim() ? { baseURL: cfgBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        ...(sendLoopbackAttest ? { attestLocalOnly: cfgAttestLocalOnly } : {}),
      });
      const res = await client.call<{ id: string; locality: string; localityReason?: string }>('providers.configure', {
        id: providerId,
        ...(topLevelKey ? { apiKey: topLevelKey } : {}),
        ...(cfgBaseUrl.trim() ? { baseURL: cfgBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        ...(sendLoopbackAttest ? { attestLocalOnly: cfgAttestLocalOnly } : {}),
        makeDefault: true,
      });
      setCfgAttestTouched(false);
      setCfgApiKey('');
      setCfgBedrockAccessKey('');
      setCfgBedrockSecretKey('');
      setCfgError(false);
      const reasonNote = res.localityReason ?? testRes.localityReason;
      setCfgMessage(
        `${testRes.verified ? `Verified and connected ${res.id} (${res.locality}).` : `Saved ${res.id} (${res.locality} — not live-verified).`}${reasonNote ? ` ${reasonNote}` : ''}`,
      );
      await refreshAll();
      setSelectedProvider(res.id);
      void handleRefreshVendorModels(cfgVendor, { baseURL: cfgBaseUrl.trim() || undefined });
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

  async function handleApproveMcpServer(server: ExternalMcpServerItem) {
    setMcpMsg('');
    try {
      const status = await client.call<ExternalMcpServerItem>('mcp.approve', {
        id: server.id,
        configHash: server.configHash,
      });
      setMcpMsg(
        status.connected
          ? `Approved and connected ${status.name} (${status.toolCount} tools).`
          : `Approved ${status.name}. ${status.lastError ? `Connection note: ${status.lastError}` : ''}`,
      );
    } catch (err) {
      setMcpMsg(err instanceof Error ? err.message : String(err));
    }
    // Read the list again also after a refusal: the configuration can be different now.
    setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list').catch(() => mcpServers));
  }

  async function handleRevokeMcpServer(server: ExternalMcpServerItem) {
    setMcpMsg('');
    try {
      await client.call('mcp.revoke', { id: server.id });
      setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
      setMcpMsg(`Revoked the approval of ${server.name}.`);
    } catch (err) {
      setMcpMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStartNewThread() {
    stopVoiceIfActive(true);
    setDraft('');
    setActionError(null);
    try {
      const created = await client.call<ThreadSummary>('threads.create', {
        title: 'New conversation',
        ...(surface === 'matter' && activeMatterId ? { matterId: activeMatterId } : {}),
      });
      setThreads(prev => [created, ...prev]);
      activeThreadIdRef.current = created.id;
      setActiveThreadId(created.id);
      setChatItems([]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  // Load current on-disk content for non-practice.md Review Slips (e.g. practice/library/*.md) so the
  // Review Slips queue and inline thread slips show accurate line diffs (G3).
  useEffect(() => {
    const paths = new Set<string>();
    for (const a of approvals) {
      if (
        (a.kind === 'practice_update' || a.kind === 'counterparty_update') &&
        a.targetPath &&
        a.targetPath !== 'practice/practice.md' &&
        a.proposedContent !== undefined &&
        (a.status === 'pending' || a.status === 'conflict')
      ) {
        paths.add(a.targetPath);
      }
    }
    if (paths.size === 0) return;
    let cancelled = false;
    void Promise.all(
      [...paths].map(async p => {
        try {
          const blob = await client.downloadFile(p);
          return [p, await blob.text()] as const;
        } catch {
          return [p, ''] as const;
        }
      }),
    ).then(entries => {
      if (cancelled) return;
      setApprovalTargetTextByPath(prev => {
        const next = { ...prev };
        for (const [p, text] of entries) next[p] = text;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [approvals, client, surface]);

  async function handleBatchTriageMatterFiles() {
    const targetMatterId = activeMatterIdRef.current;
    if (!targetMatterId || activeBatchByMatter[targetMatterId] || matterBlockedByNoAllowedModel) return;
    const docs = matterFiles.filter(
      f =>
        f.kind === 'file' &&
        !f.path.endsWith('/matter.md') &&
        !f.path.endsWith('/obligations.json') &&
        !f.path.endsWith('/provenance.json'),
    );
    if (docs.length === 0) return;
    setBatchSummaryByMatter(prev => ({ ...prev, [targetMatterId]: '' }));
    setBatchProgressByMatter(prev => ({ ...prev, [targetMatterId]: 'Starting batch review…' }));
    setActionError(null);
    try {
      let threadId = activeThreadIdRef.current;
      if (!threadId) {
        const created = await client.call<ThreadSummary>('threads.create', {
          title: `Batch Review (${docs.length} files)`,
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
      const chosenProvider = allowedProvidersForMatter.some(p => p.id === selectedProvider)
        ? selectedProvider
        : allowedProvidersForMatter[0]?.id;
      const started = await client.call<{ batchId: string; total: number }>('runs.batch', {
        parentThreadId: threadId,
        expectedMatterId: targetMatterId,
        reasoningEffort: selectedReasoningEffort,
        ...(chosenProvider ? { providerId: chosenProvider } : {}),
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
              ? `Reviewing first 20 of ${docs.length} files (0/20)…`
              : `Reviewing 0/${started.total}…`,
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
    if (creatingSample) return;
    setCreatingSample(true);
    setActionError(null);
    try {
      const res = await client.call<{
        matter: MatterSummary;
        thread: ThreadSummary;
        samplePath: string;
      }>('matters.createSample', { withDemoReview: true });
      setMatters(prev => dedupeMatters([res.matter, ...prev]));
      selectMatter(res.matter.id, 'matter');
      await loadMatterDetail(res.matter.id);
      await loadDocumentPreview(res.samplePath);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSample(false);
    }
  }

  const showStatusBadge = connStatus !== 'connected';
  const statusBadgeLabel =
    connStatus === 'reconnecting' ? 'Reconnecting…' : connStatus === 'connecting' ? 'Connecting…' : 'Offline';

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
  const activeReadySourcesCount = useMemo(
    () => primaryConnectors.filter(c => c.enabled && c.connected).length,
    [primaryConnectors],
  );

  const matterDocFiles = useMemo(
    () =>
      matterFiles.filter(
        f =>
          f.kind === 'file' &&
          !f.path.endsWith('/matter.md') &&
          !f.path.endsWith('/obligations.json') &&
          !f.path.endsWith('/provenance.json') &&
          !/\/tables\/[^/]+\.json$/i.test(f.path) &&
          !/\/kernel\//i.test(f.path),
      ),
    [matterFiles],
  );
  const matterNoteFiles = useMemo(
    () => matterFiles.filter(f => f.kind === 'file' && f.path.endsWith('/matter.md')),
    [matterFiles],
  );

  const showStudioPane = surface === 'matter';
  const selectedIsWord = Boolean(selectedDocPath?.toLowerCase().endsWith('.docx'));

  return (
    <div className="shell" data-connection-status={connStatus}>
      <header className={`topbar ${isMacDesktop ? 'topbar-macos' : ''}`}>
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Scale size={14} strokeWidth={1.85} />
          </span>
          <span>Counsel OS</span>
          <VaultSwitcher
            client={client}
            vault={vaultManifest}
            registry={vaultRegistry}
            workspaceRoot={workspaceRoot}
            onVaultUpdated={next => {
              setVaultManifest(next);
              void refreshAll();
            }}
            onRefreshRegistry={refreshVaultRegistry}
          />
          {/* Only show engine connection badge when connecting/reconnecting/offline so it never reads as a privacy badge next to cloud models */}
          {showStatusBadge && (
            <Badge tone={connStatus === 'reconnecting' ? 'warning' : 'neutral'} dot>
              {statusBadgeLabel}
            </Badge>
          )}
        </div>

        <div className="topbar-controls">
          {!onboardingOpen && (
            <>
              {allowedProvidersForMatter.length > 0 ? (
                <>
                  <HeaderModelPicker
                    client={client}
                    selectedProvider={
                      allowedProvidersForMatter.some(p => p.id === selectedProvider)
                        ? selectedProvider
                        : allowedProvidersForMatter[0]!.id
                    }
                    allowedProviders={allowedProvidersForMatter}
                    probeReports={probeReports}
                    effectiveLocality={effectiveMatterLocality}
                    friendlyLabel={friendlyProviderLabel}
                    onSelectProvider={setSelectedProvider}
                    onProviderConfigured={async nextId => {
                      await refreshAll();
                      setSelectedProvider(nextId);
                    }}
                  />
                  <SelectField
                    aria-label="Reasoning effort"
                    value={selectedReasoningEffort}
                    onValueChange={v => void handleHeaderReasoningChange(v as ReasoningEffort)}
                    options={REASONING_EFFORT_OPTIONS.map(o => ({
                      value: o.value,
                      label: o.shortLabel,
                    }))}
                  />
                </>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setOnboardingOpen(true)}>
                  {providers.length === 0 ? 'Connect AI Model' : 'Add Local Model'}
                </Button>
              )}

              {showStudioPane && (
                <Button size="sm" className="studio-toggle" onClick={() => setStudioOpen(v => !v)}>
                  {studioOpen ? 'Hide Studio' : 'Studio'}
                </Button>
              )}

              <Button size="sm" onClick={() => setSurface('models')}>
                <Settings2 size={13} />
                Models &amp; Keys
              </Button>
            </>
          )}
        </div>
      </header>

      {onboardingOpen ? (
        <OnboardingWizard
          client={client}
          probeReports={probeReports}
          attestedLoopbackUrls={attestedLoopbackUrls}
          providers={providers.map(
            (p): PlaybookProviderOption => ({
              id: p.id,
              vendor: p.vendor,
              locality: p.locality === 'local' ? 'local' : 'cloud',
              auth: p.capabilities?.auth,
            }),
          )}
          defaultProviderId={defaultProviderId}
          secretStorage={secretStorage}
          hasLocalModel={hasLocalModel}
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
            // Load matter BEFORE closing wizard so any load error stays visible (M6).
            await refreshAll();
            selectMatter(matterId, 'matter');
            await loadMatterDetail(matterId);
            if (opts?.openDocPath) {
              await loadDocumentPreview(opts.openDocPath);
            }
            setOnboardingOpen(false);
          }}
          onSkip={() => setOnboardingOpen(false)}
        />
      ) : (
        <div className={`workbench ${showStudioPane ? '' : 'workbench-no-studio'}`}>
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
                      aria-label="Matter name"
                      className="ui-input"
                      placeholder="Matter name (e.g. Acme MSA)"
                      value={newMatterTitle}
                      onChange={e => setNewMatterTitle(e.target.value)}
                    />
                    <input
                      aria-label="Counterparty"
                      className="ui-input"
                      placeholder="Counterparty (optional)"
                      value={newMatterCounterparty}
                      onChange={e => setNewMatterCounterparty(e.target.value)}
                    />
                    <label style={{ fontSize: 12.5, display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                      <span>Keep on my computer</span>
                      <Switch
                        checked={hasLocalModel && newMatterLocal}
                        disabled={!hasLocalModel}
                        onCheckedChange={setNewMatterLocal}
                        aria-label="Keep on my computer"
                      />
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
                  title={m.title}
                  className={`rail-item ${surface === 'matter' && activeMatterId === m.id ? 'active' : ''}`}
                  onClick={() => selectMatter(m.id, 'matter')}
                >
                  <span className="rail-item-label">
                    <FileText size={14} strokeWidth={1.7} />
                    <span className="rail-item-text">{m.title}</span>
                  </span>
                  {m.locality === 'local_only' && <Badge tone="local">Local</Badge>}
                  {m.locality === 'enterprise_only' && <Badge tone="enterprise">Enterprise</Badge>}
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

            <Separator />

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
              <button className={`rail-item ${surface === 'processes' ? 'active' : ''}`} onClick={() => setSurface('processes')}>
                <span className="rail-item-label">
                  <FileCheck2 size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Processes &amp; Proof</span>
                </span>
                {pendingProcessGatesCount > 0 && <Badge tone="warning">{pendingProcessGatesCount}</Badge>}
              </button>
            </div>

            <Separator />

            <div>
              <div className="rail-section-title">
                <span>Sources</span>
              </div>
              <button className={`rail-item ${surface === 'connectors' ? 'active' : ''}`} onClick={() => setSurface('connectors')}>
                <span className="rail-item-label">
                  <Globe size={14} strokeWidth={1.7} />
                  <span className="rail-item-text">Law &amp; Cloud Sources</span>
                </span>
                <span className="muted" style={{ whiteSpace: 'nowrap', flexShrink: 0, fontSize: 12 }}>
                  {activeReadySourcesCount} ready
                </span>
              </button>
            </div>

            {window.counselDesktop && (
              <div className="rail-footer">
                <Separator />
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
                  <div className="pane-header-controls">
                    {surface === 'matter' && activeMatter && (
                      <>
                        <SelectField
                          aria-label="Matter Privacy"
                          value={activeMatter.locality}
                          onValueChange={val => {
                            const nextLocality = val as MatterLocality;
                            if (activeMatter.locality === 'local_only' && nextLocality !== 'local_only') {
                              setPendingPolicyConfirm({ matterId: activeMatter.id, locality: nextLocality });
                            } else {
                              void applyMatterLocality(activeMatter.id, nextLocality);
                            }
                          }}
                          options={[
                            { value: 'standard', label: 'Standard Cloud' },
                            { value: 'enterprise_only', label: 'Enterprise Cloud' },
                            { value: 'local_only', label: 'Local Only' },
                          ]}
                        />

                        <SelectField
                          aria-label="Working Mode"
                          value={activeMatter.interactionMode}
                          onValueChange={async val => {
                            const interactionMode = val as InteractionMode;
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
                          options={[
                            { value: 'working', label: 'Working' },
                            { value: 'supervised', label: 'Supervised' },
                            { value: 'advisory', label: 'Read-Only' },
                          ]}
                        />
                        <div className="matter-mode-switch" role="tablist" aria-label="Matter view">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={matterView === 'chat'}
                            className={`matter-mode-btn ${matterView === 'chat' ? 'active' : ''}`}
                            onClick={() => setMatterView('chat')}
                          >
                            <MessageSquare size={12} />
                            Chat
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={matterView === 'tabular'}
                            className={`matter-mode-btn ${matterView === 'tabular' ? 'active' : ''}`}
                            onClick={() => setMatterView('tabular')}
                          >
                            <Table2 size={12} />
                            Tabular Review
                          </button>
                        </div>

                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setSurface('processes')}
                          title="Run compiled LawPack processes and inspect Proof & Gap Matrix for this matter"
                        >
                          <FileCheck2 size={13} />
                          Proof Matrix
                        </Button>
                      </>
                    )}

                    {(surface !== 'matter' || matterView === 'chat') && threads.length > 1 && (
                      <SelectField
                        aria-label="Conversation thread"
                        value={activeThreadId ?? threads[0]!.id}
                        onValueChange={tid => {
                          stopVoiceIfActive(true);
                          setDraft('');
                          activeThreadIdRef.current = tid;
                          setActiveThreadId(tid);
                          void loadThreadEvents(tid);
                        }}
                        options={threads.map(t => ({ value: t.id, label: t.title }))}
                      />
                    )}

                    {(surface !== 'matter' || matterView === 'chat') && (
                      <Button
                        size="sm"
                        onClick={async () => {
                          stopVoiceIfActive(true);
                          setDraft('');
                          setActionError(null);
                          try {
                            const created = await client.call<ThreadSummary>('threads.create', {
                              title: 'New conversation',
                              ...(surface === 'matter' && activeMatterId ? { matterId: activeMatterId } : {}),
                            });
                            setThreads(prev => [created, ...prev]);
                            activeThreadIdRef.current = created.id;
                            setActiveThreadId(created.id);
                            setChatItems([]);
                          } catch (err) {
                            setActionError(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      >
                        <Plus size={13} /> New Chat
                      </Button>
                    )}
                  </div>
                </div>

                {surface === 'matter' && (
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept=".docx,.pdf,.md,.txt,.png,.jpg,.jpeg,.webp"
                    style={{ display: 'none' }}
                    onChange={e => {
                      void handleUploadFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                )}

                {surface === 'matter' && activeMatter && matterView === 'tabular' ? (
                  <TabularReviewPanel
                    client={client}
                    matterId={activeMatter.id}
                    matterTitle={activeMatter.title}
                    matterLocality={activeMatter.locality}
                    matterFiles={matterFiles}
                    selectedProviderId={selectedProvider || null}
                    matterBlockedByNoAllowedModel={matterBlockedByNoAllowedModel}
                    onJumpToPassage={(docPath, quote, location) =>
                      void loadDocumentPreview(docPath, { highlightQuote: quote, location })
                    }
                    onUploadClick={() => fileInputRef.current?.click()}
                    onOpenModelSettings={() => setSurface('models')}
                  />
                ) : (
                  <>
                <div
                  ref={messagesScrollRef}
                  className="messages"
                  onScroll={e => {
                    const el = e.currentTarget;
                    shouldStickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                  }}
                >
                  {providers.length === 0 && (
                    <Card tone="subtle" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                      <div>
                        <strong>Connect an AI model to ask your own questions</strong>
                        <div className="muted" style={{ marginTop: 4 }}>
                          You can explore the workspace and Sample NDA now, or connect OpenAI, Anthropic, Google Gemini, or local Ollama anytime.
                        </div>
                      </div>
                      <Button variant="primary" onClick={() => setOnboardingOpen(true)}>
                        Connect AI Model
                      </Button>
                    </Card>
                  )}

                  {matterBlockedByNoAllowedModel && activeMatter && (
                    <Card tone="warm" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <Lock size={15} />
                        <strong>
                          {activeMatter.locality === 'local_only'
                            ? 'This matter stays strictly on your computer (Local Only)'
                            : 'This matter requires an Enterprise Cloud account'}
                        </strong>
                      </div>
                      <div className="muted">
                        {activeMatter.locality === 'local_only'
                          ? 'No local AI model is configured yet, so cloud models are blocked to protect this matter.'
                          : 'No Azure, Bedrock, Vertex, or local model is configured yet.'}
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Button variant="primary" size="sm" onClick={() => setSurface('models')}>
                          Set Up {activeMatter.locality === 'local_only' ? 'Local AI' : 'Enterprise Account'}
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => setPendingPolicyConfirm({ matterId: activeMatter.id, locality: 'standard' })}
                        >
                          Allow Cloud for This Matter…
                        </Button>
                      </div>
                    </Card>
                  )}

                  {surface === 'matter' && !activeMatter && (
                    <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 22 }}>
                      <strong style={{ fontSize: 15 }}>Start your first matter</strong>
                      <div className="muted">
                        Drop any Word (.docx) or PDF contract into this window, or open a sample Mutual NDA to inspect Document Studio and native tracked-changes redlining.
                      </div>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <Button variant="primary" onClick={() => fileInputRef.current?.click()}>
                          <Upload size={14} /> Upload a Contract
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={creatingSample}
                          onClick={() => void handleOpenSampleNdaFromEmpty()}
                        >
                          <BookOpen size={14} /> {creatingSample ? 'Opening Sample…' : 'Open Sample Mutual NDA'}
                        </Button>
                      </div>
                    </Card>
                  )}

                  {surface === 'matter' && activeMatter && chatItems.length === 0 && !matterBlockedByNoAllowedModel && (
                    <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 600 }}>Ready to review {activeMatter.title}</div>
                      <div className="muted">Choose a starting prompt or type your own instructions below.</div>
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
                        <button
                          className="starter-chip"
                          onClick={() =>
                            void sendPromptToThread(
                              'Run governed client intake triage on this contract and tell me if it is GREEN (self-service ready), YELLOW (counsel review), or RED (mandatory escalation).',
                            )
                          }
                        >
                          Run governed intake triage
                        </button>
                      </div>
                    </Card>
                  )}

                  {chatItems.map(item => {
                    if (item.role === 'artifact') {
                      const docName = item.text.split('/').pop() ?? item.text;
                      const artKind = typeof item.meta?.['kind'] === 'string' ? item.meta['kind'] : 'docx-redline';
                      const artTitle =
                        artKind === 'docx-compare'
                          ? 'Word Comparison Document'
                          : artKind === 'docx-clean'
                            ? 'Clean Word Draft'
                            : 'Word Redline Document';
                      const artBadge =
                        artKind === 'docx-compare'
                          ? 'Comparison'
                          : artKind === 'docx-clean'
                            ? 'Clean Copy'
                            : 'Tracked Changes';
                      return (
                        <div key={item.id} className="action-card">
                          <div className="action-card-header">
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                              <FileCheck2 size={15} />
                              {artTitle}
                            </span>
                            <Badge tone="local">{artBadge}</Badge>
                          </div>
                          <div className="action-card-body">
                            <span className="muted">{docName}</span>
                            <div className="slip-actions">
                              <Button size="sm" onClick={() => void loadDocumentPreview(item.text)}>
                                Preview in Studio
                              </Button>
                              <Button variant="primary" size="sm" onClick={() => void handleOpenOrDownload(item.text)}>
                                {window.counselDesktop ? 'Open in Word' : 'Download .docx'}
                              </Button>
                              {window.counselDesktop?.revealInFolder && (
                                <Button size="sm" variant="ghost" onClick={() => void handleRevealInFolder(item.text)}>
                                  <FolderOpen size={12} /> Reveal
                                </Button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }
                    if (item.role === 'card') {
                      const cardKind = (item.meta?.['cardKind'] as InlineCardKind) ?? 'round_convergence';
                      const summary = String(item.meta?.['summary'] ?? '');
                      const data = (item.meta?.['data'] as Record<string, unknown>) ?? {};
                      return (
                        <InlineLegalCard
                          key={item.id}
                          cardKind={cardKind}
                          title={item.text}
                          summary={summary}
                          data={data}
                          onPreviewPath={p => {
                            setStudioOpen(true);
                            void loadDocumentPreview(p);
                          }}
                          onOpenFile={p => void handleOpenOrDownload(p)}
                          onRevealInFolder={
                            window.counselDesktop?.revealInFolder
                              ? p => void handleRevealInFolder(p)
                              : undefined
                          }
                          onCopyText={handleCopyText}
                          onOpenMatter={mid => selectMatter(mid, 'matter')}
                          onOpenDocket={() => setSurface('docket')}
                          onExportBriefPdf={handleExportBriefPdf}
                        />
                      );
                    }
                    if (item.role === 'citation') {
                      const url = typeof item.meta?.['url'] === 'string' ? item.meta['url'] : undefined;
                      return (
                        <div key={item.id} className="citation-row">
                          <CheckCircle2 size={13} style={{ color: 'var(--forest)' }} />
                          <span>{honestCitationLabel(item.meta)}:</span>
                          {url ? (
                            <ConfirmedLink href={url}>
                              {item.text} <ExternalLink size={12} />
                            </ConfirmedLink>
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
                    if (item.role === 'warning') {
                      return (
                        <Card key={item.id} tone="warm" style={{ padding: '8px 12px', fontSize: 12.5 }}>
                          {item.text}
                        </Card>
                      );
                    }
                    if (item.role === 'assistant') {
                      return (
                        <div key={item.id} className="msg msg-assistant">
                          <MarkdownContent content={item.text} />
                        </div>
                      );
                    }
                    if (item.role === 'error') {
                      const canStartNewThread = /start a new thread/i.test(item.text);
                      return (
                        <div key={item.id} className="msg msg-error">
                          <div>{item.text}</div>
                          {canStartNewThread && (
                            <div style={{ marginTop: 8 }}>
                              <Button size="sm" variant="secondary" onClick={() => void handleStartNewThread()}>
                                <Plus size={12} /> Start a New Thread
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    }
                    return (
                      <div key={item.id} className={`msg msg-${item.role}`}>
                        {item.text}
                      </div>
                    );
                  })}

                  {activeRunId && (
                    <div className="msg-tool" role="status" aria-live="polite">
                      Working…
                    </div>
                  )}

                  {activeThreadApprovals.map(approval => {
                    const preview = formatApprovalPreview(approval);
                    const fb = approvalFeedback[approval.id];
                    const busy = Boolean(decidingApprovalIds[approval.id]);
                    const showDiff =
                      (approval.kind === 'practice_update' || approval.kind === 'counterparty_update') &&
                      Boolean(approval.targetPath) &&
                      approval.proposedContent !== undefined &&
                      (approval.status === 'pending' || approval.status === 'conflict');
                    const beforeText =
                      approval.targetPath === 'practice/practice.md'
                        ? practiceText
                        : (approvalTargetTextByPath[approval.targetPath ?? ''] ?? '');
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
                          {showDiff && approval.proposedContent !== undefined ? (
                            <LineDiffPreview beforeText={beforeText} afterText={approval.proposedContent} />
                          ) : (
                            preview && <pre className="slip-preview">{preview}</pre>
                          )}
                          {fb && <div className="muted">{fb}</div>}
                          <div className="slip-actions">
                            {approval.kind === 'tool_call' ? (
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => void handleDecideApproval(approval, 'approve', true)}
                              >
                                {busy ? 'Applying…' : 'Approve & Continue'}
                              </Button>
                            ) : (
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => void handleDecideApproval(approval, 'approve', false)}
                              >
                                {busy ? 'Saving…' : 'Approve & Save'}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleDecideApproval(approval, 'reject', false)}
                            >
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
                      ref={composerInputRef}
                      aria-label="Message to Counsel OS"
                      disabled={matterBlockedByNoAllowedModel}
                      placeholder={
                        matterBlockedByNoAllowedModel
                          ? 'Add a local model or allow cloud access above to message this matter…'
                          : voiceListening
                            ? 'Listening on-device (audio stays on this Mac)… speak naturally, then click Stop or press Enter.'
                            : 'Ask Counsel OS to review a contract, draft counter-language, verify a statute, or redline a Word doc…'
                      }
                      value={draft}
                      onChange={e => {
                        const nextVal = e.target.value;
                        if (voiceSessionRef.current) {
                          voiceSessionRef.current = adjustVoiceSessionForManualEdit(
                            voiceSessionRef.current,
                            draftRef.current,
                            nextVal,
                          );
                        }
                        draftRef.current = nextVal;
                        setDraft(nextVal);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSend();
                        }
                      }}
                    />
                    {voiceError && (
                      <div className="muted" style={{ color: 'var(--danger)', fontSize: 12, padding: '2px 2px 4px' }}>
                        {voiceError}
                      </div>
                    )}
                    <div className="composer-bar">
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        {surface === 'matter' && (
                          <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                            <Paperclip size={13} /> Attach Document
                          </Button>
                        )}
                        {window.counselDesktop?.voiceStart && (
                          <Button
                            size="sm"
                            variant={voiceListening ? 'danger' : 'secondary'}
                            className={voiceListening ? 'voice-btn-active' : undefined}
                            disabled={!voiceListening && (matterBlockedByNoAllowedModel || (voiceStatus !== null && !voiceStatus.available))}
                            title={
                              voiceListening
                                ? 'Stop on-device dictation'
                                : voiceStatus && !voiceStatus.available
                                  ? voiceStatus.reason ?? 'On-device dictation unavailable'
                                  : '100% on-device macOS voice dictation (audio never leaves your Mac)'
                            }
                            onClick={() => void toggleVoiceDictation()}
                          >
                            <Mic size={13} />
                            {voiceListening ? 'Stop Listening' : 'Dictate'}
                          </Button>
                        )}
                        <span className="muted">
                          {surface === 'matter'
                            ? 'Enter to send · Shift+Enter for new line · drop .docx or .pdf anywhere'
                            : 'Enter to send · Shift+Enter for new line'}
                        </span>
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
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          disabled={!draft.trim() || matterBlockedByNoAllowedModel}
                        >
                          <Send size={12} /> Send
                        </Button>
                      )}
                    </div>
                  </form>
                </div>
                  </>
                )}
              </>
            )}

            {surface === 'practice' && (
              <div style={{ padding: '24px 28px', display: 'flex', flexDirection: 'column', gap: 16, height: '100%', maxWidth: 860, width: '100%', margin: '0 auto', overflowY: 'auto' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <h2 className="page-title">Your Practice</h2>
                    <div className="muted" style={{ marginTop: 4 }}>
                      One plain-language document capturing your role, fallback positions, drafting voice, and escalation thresholds.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <Button
                      variant={practiceImportOpen ? 'primary' : 'secondary'}
                      onClick={() => setPracticeImportOpen(v => !v)}
                    >
                      <Sparkles size={14} /> {practiceImportOpen ? 'Back to Practice Document' : 'Build from Past Redlines'}
                    </Button>
                    {!practiceImportOpen && practiceDirty && (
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
                    {!practiceImportOpen && (
                      <Button
                        variant="primary"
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
                    )}
                  </div>
                </div>

                {practiceImportOpen ? (
                  <PlaybookImportFlow
                    client={client}
                    providers={providers.map(
                      (p): PlaybookProviderOption => ({
                        id: p.id,
                        vendor: p.vendor,
                        locality: p.locality === 'local' ? 'local' : 'cloud',
                        auth: p.capabilities?.auth,
                      }),
                    )}
                    defaultProviderId={defaultProviderId}
                    workspaceDocxChoices={matterFiles
                      .filter(f => f.kind === 'file' && f.path.toLowerCase().endsWith('.docx'))
                      .map(f => ({
                        path: f.path,
                        matterTitle: activeMatter?.title ?? 'Active Matter',
                        locality: activeMatter?.locality ?? 'standard',
                      }))}
                    onClose={() => setPracticeImportOpen(false)}
                    onApproved={async () => {
                      const [latest, nextApprovals] = await Promise.all([
                        client.getPractice(),
                        client.call<ApprovalRequest[]>('approvals.list'),
                      ]);
                      setPracticeText(latest.content);
                      setSavedPracticeText(latest.content);
                      setPracticeVersion(latest.version);
                      setPracticeLoaded(true);
                      setApprovals(nextApprovals);
                      setPracticeStatus('Imported positions approved and saved to Your Practice.');
                    }}
                  />
                ) : (
                  <>
                <Tabs
                  value={practiceTab}
                  onValueChange={v => setPracticeTab(v as 'view' | 'edit')}
                  style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minHeight: 0 }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <TabsList>
                      <TabsTrigger value="view">Formatted View</TabsTrigger>
                      <TabsTrigger value="edit">Edit Text</TabsTrigger>
                    </TabsList>
                    {practiceStatus && !practiceConflict && <span className="muted">{practiceStatus}</span>}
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
                            try {
                              const latest = await client.getPractice();
                              setPracticeText(latest.content);
                              setSavedPracticeText(latest.content);
                              setPracticeVersion(latest.version);
                              setPracticeConflict(false);
                              setPracticeStatus('Reloaded latest copy from disk.');
                            } catch (err) {
                              setPracticeStatus(err instanceof Error ? err.message : 'Reload failed');
                            }
                          }}
                        >
                          Reload Latest
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={async () => {
                            try {
                              const latest = await client.getPractice();
                              const saved = await client.savePractice(practiceText, latest.version);
                              setPracticeVersion(saved.version);
                              setSavedPracticeText(practiceText);
                              setPracticeConflict(false);
                              setPracticeStatus('Saved your copy.');
                            } catch (err) {
                              setPracticeStatus(err instanceof Error ? err.message : 'Save failed');
                            }
                          }}
                        >
                          Keep My Copy &amp; Save
                        </Button>
                      </div>
                    </Card>
                  )}

                  <TabsContent value="view">
                    <div className="practice-rendered-card">
                      <MarkdownContent content={practiceText || '_No practice notes yet. Switch to Edit Text or load a starter template below._'} />
                    </div>
                  </TabsContent>

                  <TabsContent value="edit">
                    <textarea
                      aria-label="Your Practice document"
                      className="editor-area"
                      value={practiceText}
                      onChange={e => setPracticeText(e.target.value)}
                    />
                  </TabsContent>
                </Tabs>

                <Disclosure title="Load a starter template" subtitle="Pre-fill standard positions for commercial, M&A, litigation, or solo practice">
                  <div className="template-strip">
                    {PRACTICE_TEMPLATES.map(tpl => (
                      <button
                        key={tpl.id}
                        type="button"
                        className="template-btn"
                        onClick={() => {
                          if (practiceText.trim().length > 0) {
                            setPendingTemplateReplace(tpl);
                          } else {
                            setPracticeText(buildPracticeMarkdown({ template: tpl }));
                            setPracticeTab('edit');
                            setPracticeStatus(`Loaded "${tpl.title}" starter — click Save Practice to keep it.`);
                          }
                        }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{tpl.title}</div>
                        <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>{tpl.subtitle}</div>
                      </button>
                    ))}
                  </div>
                </Disclosure>
                  </>
                )}
              </div>
            )}

            {surface === 'docket' && (
              <div className="page-scroll">
                <div>
                  <h2 className="page-title">Deadlines &amp; Portfolio</h2>
                  {docket && (
                    <div className="muted" style={{ marginTop: 4 }}>
                      As of {docket.asOf} · {docket.windowDays}-day lookahead across matter notes and executed contract obligations
                    </div>
                  )}
                </div>
                {docketError && (
                  <Card tone="danger">
                    <div style={{ color: 'var(--danger)', fontSize: 13.5 }}>{docketError}</div>
                  </Card>
                )}
                {docketNotice && (
                  <Card tone="subtle">
                    <div style={{ fontSize: 13, color: 'var(--forest)' }}>{docketNotice}</div>
                  </Card>
                )}

                <Tabs value={docketTab} onValueChange={v => setDocketTab(v as 'deadlines' | 'portfolio')}>
                  <TabsList>
                    <TabsTrigger value="deadlines">
                      Upcoming Deadlines ({docket ? docket.overdue.length + docket.dueSoon.length + docket.upcoming.length : 0})
                    </TabsTrigger>
                    <TabsTrigger value="portfolio">
                      Executed Contracts Portfolio ({portfolioContracts.length})
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="deadlines" style={{ marginTop: 14 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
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
                  </TabsContent>

                  <TabsContent value="portfolio" style={{ marginTop: 14 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                      {malformedLedgers.length > 0 && (
                        <Card tone="danger">
                          <strong style={{ color: 'var(--danger)', fontSize: 13.5 }}>
                            {malformedLedgers.length} unreadable ledger {malformedLedgers.length === 1 ? 'file' : 'files'}
                          </strong>
                          <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                            {malformedLedgers.map((m, idx) => (
                              <li key={idx}>
                                <strong>{m.path}:</strong> {m.error}
                              </li>
                            ))}
                          </ul>
                        </Card>
                      )}
                      <Card style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: 12 }}>
                        <input
                          aria-label="Filter executed contracts"
                          className="ui-input"
                          style={{ flex: 1, minWidth: 220 }}
                          placeholder="Search counterparty, liability cap, governing law, or commitment…"
                          value={portfolioSearch}
                          onChange={e => setPortfolioSearch(e.target.value)}
                        />
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                          <span>Auto-renew only</span>
                          <Switch
                            checked={portfolioAutoRenewOnly}
                            onCheckedChange={setPortfolioAutoRenewOnly}
                            aria-label="Filter auto-renew contracts only"
                          />
                        </label>
                      </Card>

                      {portfolioContracts.length === 0 ? (
                        <Card tone="subtle">
                          <strong>No executed contracts logged yet</strong>
                          <div className="muted" style={{ marginTop: 4 }}>
                            In any matter chat, ask Counsel OS to record the signed agreement and obligations (for example: “Log this executed MSA and track its auto-renewal window and SOC 2 obligation”).
                          </div>
                        </Card>
                      ) : (() => {
                        const filtered = portfolioContracts.filter(c => {
                          if (portfolioAutoRenewOnly && !c.autoRenew) return false;
                          const q = portfolioSearch.trim().toLowerCase();
                          if (!q) return true;
                          return [
                            c.title,
                            c.counterparty,
                            c.documentType,
                            c.liabilityCap ?? '',
                            c.governingLaw ?? '',
                            ...c.specialCommitments,
                            ...c.obligations.map(o => o.description),
                          ]
                            .join(' ')
                            .toLowerCase()
                            .includes(q);
                        });
                        if (filtered.length === 0) {
                          return (
                            <Card tone="subtle">
                              <strong>No contracts match your filter</strong>
                              <div className="muted" style={{ marginTop: 4 }}>
                                Clear the search query or auto-renew filter to view all {portfolioContracts.length} executed contracts.
                              </div>
                            </Card>
                          );
                        }
                        return filtered.map(c => (
                          <Card key={`${c.matterId}-${c.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
                              <div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                  <strong style={{ fontSize: 15 }}>{c.title}</strong>
                                  <Badge tone="neutral">{c.documentType}</Badge>
                                  {c.status && c.status !== 'active' && <Badge tone="neutral">{c.status}</Badge>}
                                  {c.autoRenew && (c.status ?? 'active') === 'active' && <Badge tone="warning">Auto-Renew</Badge>}
                                </div>
                                <div className="muted" style={{ marginTop: 2, fontSize: 12.5 }}>
                                  {c.counterparty} ·{' '}
                                  <button className="link-btn" onClick={() => selectMatter(c.matterId, 'matter')}>
                                    Open Matter ({matterTitleById.get(c.matterId) ?? c.matterId})
                                  </button>
                                </div>
                              </div>
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                <SelectField
                                  aria-label={`Status for ${c.title}`}
                                  value={c.status ?? 'active'}
                                  onValueChange={v =>
                                    void handleUpdateContractStatus(
                                      c.matterId,
                                      c.id,
                                      v as 'active' | 'renewed' | 'terminated' | 'expired',
                                    )
                                  }
                                  options={[
                                    { value: 'active', label: 'Active' },
                                    { value: 'renewed', label: 'Renewed' },
                                    { value: 'terminated', label: 'Terminated' },
                                    { value: 'expired', label: 'Expired' },
                                  ]}
                                />
                                {c.executedPath && (
                                  <>
                                    <Button size="sm" variant="secondary" onClick={() => void handleOpenOrDownload(c.executedPath!)}>
                                      Open Executed Copy
                                    </Button>
                                    {window.counselDesktop?.revealInFolder && (
                                      <Button size="sm" variant="ghost" onClick={() => void handleRevealInFolder(c.executedPath!)}>
                                        <FolderOpen size={12} /> Reveal
                                      </Button>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>

                            <div className="ledger-kv-grid">
                              <div className="ledger-kv-cell">
                                <div className="muted" style={{ fontSize: 11.5 }}>Liability Cap</div>
                                <div style={{ fontSize: 13, marginTop: 2 }}>{c.liabilityCap || '—'}</div>
                              </div>
                              <div className="ledger-kv-cell">
                                <div className="muted" style={{ fontSize: 11.5 }}>Governing Law</div>
                                <div style={{ fontSize: 13, marginTop: 2 }}>{c.governingLaw || '—'}</div>
                              </div>
                              <div className="ledger-kv-cell">
                                <div className="muted" style={{ fontSize: 11.5 }}>Renewal Notice Cutoff</div>
                                <div style={{ fontSize: 13, marginTop: 2 }}>{c.renewalNoticeDeadline || (c.autoRenew ? 'Auto-renew' : 'None')}</div>
                              </div>
                              <div className="ledger-kv-cell">
                                <div className="muted" style={{ fontSize: 11.5 }}>Expiration</div>
                                <div style={{ fontSize: 13, marginTop: 2 }}>{c.expirationDate || '—'}</div>
                              </div>
                            </div>

                            {c.obligations.length > 0 && (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                                <div className="muted" style={{ fontWeight: 600, fontSize: 12 }}>
                                  Obligations ({c.obligations.filter(o => o.status === 'open').length} open / {c.obligations.length} total)
                                </div>
                                {c.obligations.map(ob => {
                                  const obKey = `${c.matterId}::${c.id}::${ob.id}`;
                                  const busy = updatingObligationKey === obKey;
                                  return (
                                    <div key={ob.id} className="exec-file-row">
                                      <div style={{ flex: 1 }}>
                                        <span style={{ fontSize: 13, textDecoration: ob.status !== 'open' ? 'line-through' : 'none', opacity: ob.status !== 'open' ? 0.65 : 1 }}>
                                          {ob.dueDate ? <strong>{ob.dueDate} — </strong> : null}
                                          {ob.description}
                                        </span>
                                        <div className="muted" style={{ fontSize: 11.5 }}>
                                          {ob.owner} · {ob.category}
                                          {ob.recurring !== 'one_time' ? ` · ${ob.recurring}` : ''}
                                          {ob.clauseRef ? ` · ${ob.clauseRef}` : ''}
                                        </div>
                                      </div>
                                      <Button
                                        size="sm"
                                        variant={ob.status === 'open' ? 'secondary' : 'ghost'}
                                        disabled={busy}
                                        onClick={() => void handleToggleObligationStatus(c.matterId, c.id, ob.id, ob.status)}
                                      >
                                        {busy
                                          ? 'Updating…'
                                          : ob.status === 'open'
                                            ? ob.recurring !== 'one_time'
                                              ? 'Complete Cycle'
                                              : 'Mark Done'
                                            : 'Reopen'}
                                      </Button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </Card>
                        ));
                      })()}
                    </div>
                  </TabsContent>
                </Tabs>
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
                  const busy = Boolean(decidingApprovalIds[a.id]);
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
                          {a.status.charAt(0).toUpperCase() + a.status.slice(1)}
                        </Badge>
                      </div>
                      <div className="action-card-body">
                        <div style={{ fontSize: 13.5 }}>{a.rationale}</div>
                        {(a.kind === 'practice_update' || a.kind === 'counterparty_update') &&
                        a.targetPath &&
                        a.proposedContent !== undefined &&
                        (a.status === 'pending' || a.status === 'conflict') ? (
                          <LineDiffPreview
                            beforeText={
                              a.targetPath === 'practice/practice.md'
                                ? practiceText
                                : (approvalTargetTextByPath[a.targetPath] ?? '')
                            }
                            afterText={a.proposedContent}
                          />
                        ) : (
                          preview && <pre className="slip-preview">{preview}</pre>
                        )}
                        {fb && <div className="muted">{fb}</div>}
                        {a.status === 'pending' && (
                          <div className="slip-actions">
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleDecideApproval(a, 'approve', a.kind === 'tool_call')}
                            >
                              {busy ? 'Applying…' : a.kind === 'tool_call' ? 'Approve & Continue' : 'Approve & Save'}
                            </Button>
                            <Button size="sm" disabled={busy} onClick={() => void handleDecideApproval(a, 'reject', false)}>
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

            {surface === 'processes' && (
              <ProcessProofPanel
                client={client}
                vault={vaultManifest}
                matters={matters}
                initialMatterId={activeMatterId}
                onOpenArtifact={relPath => void handleOpenOrDownload(relPath)}
                onOpenModelSettings={() => setSurface('models')}
                preferredProviderId={selectedProvider || null}
                onPendingCountChange={setPendingProcessGatesCount}
              />
            )}

            {surface === 'connectors' && (
              <div className="page-scroll">
                <div>
                  <h2 className="page-title">Live Law &amp; Cloud Sources</h2>
                  <div className="muted" style={{ marginTop: 4 }}>
                    Built-in federal law sources work automatically. All cloud sources pause automatically on matters marked{' '}
                    <strong>Local Only</strong>.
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
                        checked={c.enabled && (!c.requiresAuth || c.connected)}
                        disabled={c.requiresAuth && !c.connected}
                        aria-label={`Toggle ${c.name}`}
                        onCheckedChange={async checked => {
                          setConnectorMsg('');
                          try {
                            const updated = await client.call<ConnectorStatus>('connectors.toggle', {
                              id: c.id,
                              enabled: checked,
                            });
                            setConnectors(prev => prev.map(row => (row.id === updated.id ? updated : row)));
                          } catch (err) {
                            setConnectorMsg(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      />
                    </div>

                    {c.id === 'courtlistener' && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          aria-label="CourtListener API token"
                          className="ui-input"
                          style={{ flex: 1 }}
                          type="password"
                          placeholder="Paste your free CourtListener API token"
                          value={connectorTokens['courtlistener'] ?? ''}
                          onChange={e => setConnectorTokens(prev => ({ ...prev, courtlistener: e.target.value }))}
                        />
                        <Button size="sm" onClick={() => void handleSaveConnectorSecret('courtlistener')}>
                          Save Token
                        </Button>
                      </div>
                    )}

                    {(c.id === 'google_drive' || c.id === 'microsoft_365') && c.connected && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <Button
                            variant="primary"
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
                              try {
                                const next = await client.call<ConnectorStatus[]>('connectors.disconnect', { id: c.id });
                                setConnectors(next);
                                if (cloudBrowseId === c.id) {
                                  setCloudBrowseId(null);
                                  setCloudFiles([]);
                                }
                                setConnectorMsg(`Disconnected ${c.name}.`);
                              } catch (err) {
                                setConnectorMsg(err instanceof Error ? err.message : String(err));
                              }
                            }}
                          >
                            Disconnect Account
                          </Button>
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
                  subtitle="Google Drive / Microsoft 365 OAuth setup, optional web search keys, headless browser, and external MCP servers"
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {(['google_drive', 'microsoft_365'] as const).map(cid => {
                      const row = connectors.find(x => x.id === cid);
                      if (!row || row.connected) return null;
                      return (
                        <Card key={cid} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <strong>{row.name} — OAuth Configuration</strong>
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <input
                              aria-label={`${row.name} OAuth Client ID`}
                              className="ui-input"
                              style={{ flex: '1 1 180px' }}
                              placeholder="OAuth Client ID"
                              value={oauthClientIds[cid] ?? ''}
                              onChange={e => setOauthClientIds(prev => ({ ...prev, [cid]: e.target.value }))}
                            />
                            {cid === 'google_drive' && (
                              <input
                                aria-label="Google OAuth Client Secret"
                                className="ui-input"
                                type="password"
                                style={{ flex: '1 1 160px' }}
                                placeholder="Client Secret (optional)"
                                value={oauthClientSecrets[cid] ?? ''}
                                onChange={e => setOauthClientSecrets(prev => ({ ...prev, [cid]: e.target.value }))}
                              />
                            )}
                            {cid === 'microsoft_365' && (
                              <input
                                aria-label="Microsoft 365 Tenant"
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
                                    id: cid,
                                    ...(oauthClientIds[cid]?.trim() ? { clientId: oauthClientIds[cid]!.trim() } : {}),
                                    ...(oauthClientSecrets[cid]?.trim()
                                      ? { clientSecret: oauthClientSecrets[cid]!.trim() }
                                      : {}),
                                    ...(cid === 'microsoft_365' && oauthTenant.trim()
                                      ? { tenant: oauthTenant.trim() }
                                      : {}),
                                  });
                                  window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
                                  setConnectorMsg(`Opened sign-in flow for ${row.name}.`);
                                } catch (err) {
                                  setConnectorMsg(err instanceof Error ? err.message : String(err));
                                }
                              }}
                            >
                              Sign In…
                            </Button>
                          </div>
                        </Card>
                      );
                    })}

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
                              setConnectorMsg('');
                              try {
                                const updated = await client.call<ConnectorStatus>('connectors.toggle', {
                                  id: c.id,
                                  enabled: checked,
                                });
                                setConnectors(prev => prev.map(row => (row.id === updated.id ? updated : row)));
                              } catch (err) {
                                setConnectorMsg(err instanceof Error ? err.message : String(err));
                              }
                            }}
                          />
                        </div>
                        {c.id === 'web_search' && (
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            {(['brave', 'tavily', 'exa'] as const).map(provider => (
                              <div key={provider} style={{ display: 'flex', gap: 6, flex: '1 1 200px' }}>
                                <input
                                  aria-label={`${provider} API key`}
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
                        Connect QMD, Slack, Gmail, NetDocuments, iManage, or any MCP server. Remote MCP tools pause on Local Only matters, and mutating external tools require Review Slip approval.
                      </div>
                      <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} onSubmit={handleAddMcpServer}>
                        <input
                          aria-label="Server ID"
                          className="ui-input"
                          placeholder="ID (e.g. qmd)"
                          value={mcpId}
                          onChange={e => setMcpId(e.target.value)}
                        />
                        <input
                          aria-label="Server Display Name"
                          className="ui-input"
                          placeholder="Display Name"
                          value={mcpName}
                          onChange={e => setMcpName(e.target.value)}
                        />
                        <SelectField
                          aria-label="MCP transport"
                          value={mcpTransport}
                          onValueChange={v => setMcpTransport(v as 'http' | 'stdio')}
                          options={[
                            { value: 'http', label: 'HTTP / Streamable' },
                            { value: 'stdio', label: 'Local Command (stdio)' },
                          ]}
                        />
                        <input
                          aria-label="Server URL or command"
                          className="ui-input"
                          style={{ flex: '1 1 220px' }}
                          placeholder={mcpTransport === 'http' ? 'https://mcp.example.com/mcp' : 'npx -y @example/mcp-server'}
                          value={mcpTarget}
                          onChange={e => setMcpTarget(e.target.value)}
                        />
                        {mcpTransport === 'http' && (
                          <input
                            aria-label="Bearer token"
                            className="ui-input"
                            type="password"
                            style={{ flex: '1 1 180px' }}
                            placeholder="Bearer Token (optional)"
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
                                {!s.approved
                                  ? 'Needs approval'
                                  : s.connected
                                    ? `Connected (${s.toolCount} tools)`
                                    : s.enabled
                                      ? 'Disconnected'
                                      : 'Paused'}
                              </Badge>{' '}
                              <Badge tone={s.effectiveLocality === 'local' ? 'local' : 'enterprise'}>
                                {s.effectiveLocality}
                              </Badge>{' '}
                              <span className="muted">{mcpTargetText(s)}</span>
                              {s.lastError && <div className="muted" style={{ color: 'var(--danger)' }}>{s.lastError}</div>}
                            </div>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                              {s.approved ? (
                                <Button size="sm" onClick={() => void handleRevokeMcpServer(s)}>
                                  Revoke
                                </Button>
                              ) : (
                                <Button size="sm" variant="primary" onClick={() => setMcpApprovalTarget(s)}>
                                  Review…
                                </Button>
                              )}
                              {s.enabled && s.approved && (
                                <Button
                                  size="sm"
                                  onClick={async () => {
                                    setMcpMsg('');
                                    try {
                                      await client.call('mcp.reconnect', { id: s.id });
                                      setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                    } catch (err) {
                                      setMcpMsg(err instanceof Error ? err.message : String(err));
                                    }
                                  }}
                                >
                                  Reconnect
                                </Button>
                              )}
                              <Switch
                                checked={s.enabled}
                                aria-label={`Toggle ${s.name}`}
                                onCheckedChange={async checked => {
                                  setMcpMsg('');
                                  try {
                                    await client.call('mcp.toggle', { id: s.id, enabled: checked, connectNow: true });
                                    setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                  } catch (err) {
                                    setMcpMsg(err instanceof Error ? err.message : String(err));
                                  }
                                }}
                              />
                              <Button
                                size="sm"
                                onClick={async () => {
                                  setMcpMsg('');
                                  try {
                                    await client.call('mcp.remove', { id: s.id });
                                    setMcpServers(await client.call<ExternalMcpServerItem[]>('mcp.list'));
                                  } catch (err) {
                                    setMcpMsg(err instanceof Error ? err.message : String(err));
                                  }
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
                      Connect any cloud, enterprise, or private local AI model, and compare them on your auto-generated legal benchmark suite.{' '}
                      {secretStorage === 'keychain'
                        ? 'Keys are stored encrypted in your Mac Keychain.'
                        : secretStorage === 'libsecret'
                          ? 'Keys are stored in your system keyring.'
                          : 'Keys are stored in a local 0600 secrets file.'}
                    </div>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => setOnboardingOpen(true)}>
                    Guided Setup Wizard
                  </Button>
                </div>

                <Tabs
                  value={modelsTab}
                  onValueChange={v => setModelsTab(v as 'setup' | 'benchmarks')}
                  style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
                >
                  <TabsList>
                    <TabsTrigger value="setup">Models &amp; Setup</TabsTrigger>
                    <TabsTrigger value="benchmarks">Model Benchmarks</TabsTrigger>
                  </TabsList>

                  <TabsContent value="setup" style={{ gap: 16 }}>

                {detectedLocalProvider && (
                  <Card tone="forest" className="onboard-local-hero">
                    <div className="onboard-local-meta">
                      <div className="onboard-local-icon">
                        <Laptop size={17} />
                      </div>
                      <div>
                        <div className="onboard-card-title-row">
                          <strong>{detectedLocalProvider.name} ready on this computer</strong>
                          <Badge tone="local" dot>Local Model</Badge>
                        </div>
                        <div className="muted" style={{ marginTop: 3 }}>
                          {detectedLocalProvider.models.length} local chat{' '}
                          {detectedLocalProvider.models.length === 1 ? 'model' : 'models'} available (
                          {detectedLocalProvider.models[0]!.label}).
                        </div>
                      </div>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={async () => {
                        setCfgMessage('');
                        try {
                          const id = `${detectedLocalProvider.vendor}/${detectedLocalProvider.models[0]!.id}`;
                          const baseURL = detectedLocalProvider.baseURL;
                          const res = await client.call<{ id: string; locality: string }>('providers.configure', {
                            id,
                            ...(baseURL ? { baseURL } : {}),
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
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong>Add or Update a Model</strong>
                        {currentVendorLive && (
                          <Badge tone={currentVendorLive.source === 'live' ? 'local' : 'neutral'}>
                            {currentVendorLive.source === 'live'
                              ? `Live · ${currentVendorLive.models.length} models`
                              : 'Fallback list'}
                          </Badge>
                        )}
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={refreshingLiveModels}
                        onClick={() =>
                          void handleRefreshVendorModels(cfgVendor, {
                            apiKey: cfgApiKey.trim() || undefined,
                            baseURL: cfgBaseUrl.trim() || undefined,
                          })
                        }
                      >
                        <RefreshCw size={12} className={refreshingLiveModels ? 'spin' : undefined} />
                        {refreshingLiveModels ? 'Refreshing…' : 'Refresh Models'}
                      </Button>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <SelectField
                        aria-label="Provider Vendor"
                        value={cfgVendor}
                        onValueChange={nextVendor => {
                          setCfgVendor(nextVendor);
                          const live = liveModelsByVendor[nextVendor];
                          const report = probeReports.find(r => r.vendor === nextVendor);
                          setCfgModel(live?.models[0]?.id ?? report?.models[0]?.id ?? '');
                          const nextBaseUrl = report?.baseURL ?? '';
                          setCfgBaseUrl(nextBaseUrl);
                          setCfgAttestLocalOnly(
                            isLoopbackEndpointAttested(nextVendor, nextBaseUrl, attestedLoopbackUrls),
                          );
                          setCfgAttestTouched(false);
                          setCfgMessage('');
                          if (report?.configured && !live) {
                            void handleRefreshVendorModels(nextVendor, { baseURL: report.baseURL });
                          }
                        }}
                        options={VENDOR_PRESETS.map(v => ({ value: v.prefix, label: v.label }))}
                      />

                      {currentVendorModels.length > 0 && (
                        <SelectField
                          aria-label="Available Models"
                          placeholder="Pick a model…"
                          value={currentVendorModels.some(m => m.id === cfgModel) ? cfgModel : ''}
                          onValueChange={setCfgModel}
                          options={currentVendorModels.map(m => ({ value: m.id, label: m.id }))}
                        />
                      )}

                      <input
                        aria-label="Model ID"
                        className="ui-input"
                        style={{ flex: 1, minWidth: 180 }}
                        placeholder="Custom or selected model ID"
                        value={cfgModel}
                        onChange={e => setCfgModel(e.target.value)}
                      />
                    </div>
                    {currentVendorLive?.warning && !currentVendorLive.authError && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {currentVendorLive.warning}
                      </div>
                    )}

                    {cfgVendor === 'azure' && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          aria-label="Azure Resource Name"
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="Azure Resource Name"
                          value={cfgAzureResource}
                          onChange={e => setCfgAzureResource(e.target.value)}
                        />
                        <input
                          aria-label="Azure API Version"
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
                          aria-label="AWS Region"
                          className="ui-input"
                          placeholder="AWS Region (e.g. us-east-1)"
                          value={cfgBedrockRegion}
                          onChange={e => setCfgBedrockRegion(e.target.value)}
                        />
                        <input
                          aria-label="AWS Access Key ID"
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="AWS Access Key ID"
                          value={cfgBedrockAccessKey}
                          onChange={e => setCfgBedrockAccessKey(e.target.value)}
                        />
                        <input
                          aria-label="AWS Secret Access Key"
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
                          aria-label="GCP Project ID"
                          className="ui-input"
                          style={{ flex: 1 }}
                          placeholder="GCP Project ID"
                          value={cfgVertexProject}
                          onChange={e => setCfgVertexProject(e.target.value)}
                        />
                        <input
                          aria-label="GCP Location"
                          className="ui-input"
                          placeholder="Location (default: us-central1)"
                          value={cfgVertexLocation}
                          onChange={e => setCfgVertexLocation(e.target.value)}
                        />
                      </div>
                    )}

                    {cfgVendor !== 'ollama' && cfgVendor !== 'lmstudio' && cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                      <input
                        aria-label="API Key"
                        className="ui-input"
                        type="password"
                        placeholder="API Key"
                        value={cfgApiKey}
                        onChange={e => setCfgApiKey(e.target.value)}
                      />
                    )}

                    {cfgVendor !== 'bedrock' && cfgVendor !== 'vertex' && (
                      <input
                        aria-label="Custom Base URL"
                        className="ui-input"
                        placeholder={
                          cfgVendor === 'ollama'
                            ? 'Custom Base URL (optional, default: http://127.0.0.1:11434)'
                            : cfgVendor === 'lmstudio'
                              ? 'Custom Base URL (optional, default: http://127.0.0.1:1234/v1)'
                              : 'Custom Base URL (optional, e.g. firm private gateway)'
                        }
                        value={cfgBaseUrl}
                        onChange={e => {
                          const nextUrl = e.target.value;
                          setCfgBaseUrl(nextUrl);
                          setCfgAttestLocalOnly(
                            isLoopbackEndpointAttested(cfgVendor, nextUrl, attestedLoopbackUrls),
                          );
                          setCfgAttestTouched(false);
                        }}
                      />
                    )}

                    {isCustomLoopbackEndpoint(cfgVendor, cfgBaseUrl) && (
                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 8,
                          padding: '9px 11px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-subtle, rgba(0,0,0,0.02))',
                          fontSize: 12.5,
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label="Attest local-only loopback gateway"
                          checked={cfgAttestLocalOnly}
                          onChange={e => {
                            setCfgAttestLocalOnly(e.target.checked);
                            setCfgAttestTouched(true);
                          }}
                          style={{ marginTop: 2 }}
                        />
                        <span>
                          <strong>Attest this local endpoint stays on this computer</strong> (allow for{' '}
                          <em>Local Only</em> matters)
                          <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                            Saved only on this computer (never inside vault files). Check only if this
                            loopback server runs weights locally and does not forward prompts to a cloud API.
                          </div>
                        </span>
                      </label>
                    )}

                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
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

                {providers.some(p => p.localityReason) && (
                  <Card style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <strong>Configured Models with Restricted Local-Only Status</strong>
                    {providers
                      .filter(p => p.localityReason)
                      .map(p => (
                        <div
                          key={p.id}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 10,
                            fontSize: 13,
                            padding: '6px 0',
                            borderBottom: '1px solid var(--border)',
                            flexWrap: 'wrap',
                          }}
                        >
                          <div>
                            <strong>{p.id}</strong>{' '}
                            <Badge tone="neutral">{p.locality}</Badge>
                            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                              {p.localityReason}
                            </div>
                          </div>
                          {p.baseURL && isCustomLoopbackEndpoint(p.vendor, p.baseURL) && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                const slash = p.id.indexOf('/');
                                setCfgVendor(p.vendor);
                                setCfgModel(slash !== -1 ? p.id.slice(slash + 1) : '');
                                setCfgBaseUrl(p.baseURL ?? '');
                                setCfgAttestLocalOnly(false);
                                setCfgMessage('');
                              }}
                            >
                              Configure &amp; Attest
                            </Button>
                          )}
                        </div>
                      ))}
                  </Card>
                )}

                <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                      <strong>Reasoning Effort</strong>
                      <div className="muted" style={{ marginTop: 3 }}>
                        Vault default reasoning depth for reasoning-capable models (OpenAI, Anthropic, Gemini, Bedrock, xAI, DeepSeek, Groq, OpenRouter). Safely ignored on models without reasoning controls.
                      </div>
                    </div>
                    <SelectField
                      aria-label="Vault default reasoning effort"
                      value={vaultReasoningEffort}
                      onValueChange={v => void handleVaultReasoningChange(v as ReasoningEffort)}
                      options={REASONING_EFFORT_OPTIONS.map(o => ({ value: o.value, label: o.label }))}
                    />
                  </div>
                  {effortSaveMsg && (
                    <div className="muted" style={{ fontSize: 12, color: 'var(--forest)' }}>
                      {effortSaveMsg}
                    </div>
                  )}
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
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                          <span className="muted">{r.statusMessage}</span>
                          {r.vendor === 'ollama' &&
                            r.available &&
                            r.locality === 'cloud' &&
                            r.baseURL &&
                            isCustomLoopbackEndpoint('ollama', r.baseURL) && (
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setCfgVendor('ollama');
                                  setCfgBaseUrl(r.baseURL ?? '');
                                  setCfgModel(r.models[0]?.id ?? '');
                                  setCfgAttestLocalOnly(false);
                                  setCfgMessage('');
                                }}
                              >
                                Configure &amp; Attest
                              </Button>
                            )}
                        </span>
                      </div>
                    ))}
                  </div>
                </Disclosure>
                  </TabsContent>

                  <TabsContent value="benchmarks" style={{ gap: 16 }}>
                    <ModelBenchmarks
                      client={client}
                      providers={providers}
                      defaultProviderId={defaultProviderId}
                      friendlyLabel={friendlyProviderLabel}
                      onDefaultChanged={async nextDefaultId => {
                        setDefaultProviderId(nextDefaultId);
                        setSelectedProvider(nextDefaultId);
                        await refreshAll();
                      }}
                      onScoresUpdated={async () => {
                        const res = await client
                          .call<{ rows: ScoreboardRow[] }>('evals.scoreboard')
                          .catch(() => ({ rows: [] as ScoreboardRow[] }));
                        setScoreboard(res.rows);
                      }}
                    />
                  </TabsContent>
                </Tabs>
              </div>
            )}
          </main>

          {showStudioPane && (
            <section className={`studio-pane ${studioOpen ? 'studio-open' : ''}`}>
              <div className="pane-header">
                <h2>Document Studio</h2>
                <div style={{ display: 'flex', gap: 6 }}>
                  {selectedDocPath && window.counselDesktop?.revealInFolder && (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Reveal in Finder"
                      onClick={async () => {
                        const res = await window.counselDesktop?.revealInFolder?.(selectedDocPath);
                        if (res && !res.ok && res.error) setActionError(res.error);
                      }}
                    >
                      <FolderOpen size={13} />
                    </Button>
                  )}
                  {selectedDocPath && (
                    <Button size="sm" onClick={() => void handleOpenOrDownload(selectedDocPath)}>
                      {window.counselDesktop ? (selectedIsWord ? 'Open in Word' : 'Open') : 'Download'}
                    </Button>
                  )}
                  <Button size="sm" className="studio-toggle" onClick={() => setStudioOpen(false)}>
                    Close
                  </Button>
                </div>
              </div>
              <div className="studio-body">
                {/* Ambient Round & Word Edit Signals — only shown when relevant (zero clutter!) */}
                {wordEditedBanners
                  .filter(b => b.matterId === activeMatterId)
                  .map(banner => (
                    <Card key={`${banner.matterId}::${banner.path}`} tone="forest" className="studio-signal-card">
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Edits saved in Word</div>
                      <div className="muted" style={{ marginTop: 2 }}>
                        Detected changes in <strong>{banner.path.split('/').pop()}</strong>. Learn your edits into Your Practice &amp; Benchmarks?
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={learningWordEdit === banner.path}
                          onClick={async () => {
                            const targetMatter = banner.matterId;
                            const targetPath = banner.path;
                            setLearningWordEdit(targetPath);
                            setStudioNotice(null);
                            try {
                              const res = await client.call<{
                                report: { overrideCount: number; practiceBlockedReason?: string };
                                approval: ApprovalRequest | null;
                                benchmarkSaved: boolean;
                              }>('matters.learnFromEdit', {
                                matterId: targetMatter,
                                lawyerFinalPath: targetPath,
                                ...(activeThreadIdRef.current ? { threadId: activeThreadIdRef.current } : {}),
                                proposePracticeUpdate: true,
                                saveToBenchmarks: true,
                              });
                              dismissedWordBannerKeysRef.current.add(`${targetMatter}::${targetPath}`);
                              if (activeMatterIdRef.current !== targetMatter) return;
                              setWordEditedBanners(prev => prev.filter(x => !(x.matterId === targetMatter && x.path === targetPath)));
                              if (res.report.overrideCount === 0) {
                                setStudioNotice('No substantive text overrides detected.');
                              } else {
                                setStudioNotice(
                                  `Captured ${res.report.overrideCount} edit${res.report.overrideCount === 1 ? '' : 's'}` +
                                    (res.approval ? ' · Review Slip ready' : '') +
                                    (res.report.practiceBlockedReason ? ' · Kept off standard Practice (Local Only)' : '') +
                                    (res.benchmarkSaved ? ' · Added to Model Benchmarks' : '') +
                                    '.',
                                );
                              }
                              void refreshMatterFilesOnly(targetMatter);
                            } catch (err) {
                              if (activeMatterIdRef.current === targetMatter) {
                                setActionError(err instanceof Error ? err.message : String(err));
                              }
                            } finally {
                              setLearningWordEdit(cur => (cur === targetPath ? null : cur));
                            }
                          }}
                        >
                          {learningWordEdit === banner.path ? 'Learning…' : 'Review & Learn'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={learningWordEdit === banner.path}
                          onClick={async () => {
                            const targetMatter = banner.matterId;
                            const targetPath = banner.path;
                            try {
                              await client.call('matters.learnFromEdit', {
                                matterId: targetMatter,
                                lawyerFinalPath: targetPath,
                                dismissOnly: true,
                              });
                              dismissedWordBannerKeysRef.current.add(`${targetMatter}::${targetPath}`);
                              if (activeMatterIdRef.current === targetMatter) {
                                setWordEditedBanners(prev => prev.filter(x => !(x.matterId === targetMatter && x.path === targetPath)));
                              }
                            } catch (err) {
                              if (activeMatterIdRef.current === targetMatter) {
                                setActionError(err instanceof Error ? err.message : 'Failed to dismiss Word edit notice.');
                              }
                            }
                          }}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </Card>
                  ))}

                {studioNotice && (
                  <Card tone="subtle" style={{ padding: '9px 12px', fontSize: 12.5 }}>
                    {studioNotice}
                  </Card>
                )}

                {matterRounds && (matterRounds.convergence || matterRounds.totalOpenBrackets > 0) && (
                  <Card tone="subtle" className="studio-signal-card">
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      {matterRounds.convergence && (
                        <Badge
                          tone={
                            matterRounds.convergence.status === 'converging'
                              ? 'local'
                              : matterRounds.convergence.status === 'diverging'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {matterRounds.convergence.headline}
                        </Badge>
                      )}
                      {matterRounds.totalOpenBrackets > 0 && (
                        <Badge tone="warning">
                          {matterRounds.totalOpenBrackets} open [bracket{matterRounds.totalOpenBrackets === 1 ? '' : 's'}]
                        </Badge>
                      )}
                    </div>
                  </Card>
                )}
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
                          Stop Review
                        </Button>
                      ) : (
                        <Button size="sm" disabled={matterBlockedByNoAllowedModel} onClick={() => void handleBatchTriageMatterFiles()}>
                          Review All
                        </Button>
                      )
                    )}
                  </div>

                  {batchProgress && <div className="muted" style={{ marginBottom: 8 }}>{batchProgress}</div>}
                  {batchSummary && (
                    <Card tone="subtle" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', marginBottom: 10 }}>
                      <strong>Parallel Document Review</strong>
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
                            title={fmt.label}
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
                            title={fmt.label}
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
                        Check Definitions &amp; Refs
                      </Button>
                    </div>
                    {qaSummary && (
                      <Card tone="subtle" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
                        {qaSummary}
                      </Card>
                    )}
                    {studioHighlight && studioHighlight.path === selectedDocPath && (() => {
                      const located = Boolean(findQuoteRangeInPreview(docPreview, studioHighlight.quote));
                      return (
                        <div className={`studio-highlight-bar ${located ? '' : 'is-unmatched'}`}>
                          <span>
                            {located
                              ? `Highlighted citation${studioHighlight.location ? ` · ${studioHighlight.location}` : ''}`
                              : `Passage not located in preview${studioHighlight.location ? ` · ${studioHighlight.location}` : ''}`}
                          </span>
                          <Button size="sm" variant="ghost" onClick={() => setStudioHighlight(null)}>
                            Clear
                          </Button>
                        </div>
                      );
                    })()}
                    <RedlinePreview
                      text={docPreview}
                      highlightQuote={
                        studioHighlight && studioHighlight.path === selectedDocPath
                          ? studioHighlight.quote
                          : null
                      }
                      highlightNonce={studioHighlight?.nonce ?? 0}
                    />
                  </>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      {/* A vault file can name any command, so the user must examine it before it can run (C1) */}
      <ConfirmDialog
        open={mcpApprovalTarget !== null}
        onOpenChange={open => {
          if (!open) setMcpApprovalTarget(null);
        }}
        title="Approve this MCP server?"
        description={
          mcpApprovalTarget && (
            <>
              {mcpApprovalTarget.transport === 'http'
                ? 'Counsel OS will send data to this address:'
                : 'Counsel OS will run this command on your computer with your permissions:'}
              <code className="ext-link-url">{mcpTargetText(mcpApprovalTarget)}</code>
              Configuration SHA-256:
              <code className="ext-link-url">{mcpApprovalTarget.configHash}</code>
              Approve it only if you know this server. It counts as a cloud service, so it stays blocked for Local
              Only matters. A change to the configuration needs a new approval.
            </>
          )
        }
        confirmLabel="Approve Server"
        confirmVariant="danger"
        onConfirm={async () => {
          if (mcpApprovalTarget) await handleApproveMcpServer(mcpApprovalTarget);
        }}
      />

      {/* Accessible Radix Dialog for confirming target matter when opening a file from Finder (H6) */}
      <ConfirmDialog
        open={pendingFinderFiles.length > 0}
        onOpenChange={open => {
          if (!open && !importingFinderFile) {
            setPendingFinderFiles(prev => prev.slice(1));
          }
        }}
        title={
          pendingFinderFiles[0]
            ? `Import "${pendingFinderFiles[0].name}"`
            : 'Import Document'
        }
        description={
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span>
              Choose which matter should receive this file so confidential documents never land in the wrong matter:
            </span>
            <SelectField
              aria-label="Destination matter"
              value={finderTargetMatterId}
              onValueChange={setFinderTargetMatterId}
              options={[
                { value: '__new__', label: 'Create a new matter from filename' },
                ...matters.map(m => ({
                  value: m.id,
                  label: `${m.title}${m.locality === 'local_only' ? ' (Local Only)' : m.locality === 'enterprise_only' ? ' (Enterprise)' : ''}`,
                })),
              ]}
            />
          </div>
        }
        confirmLabel={importingFinderFile ? 'Importing…' : 'Import File'}
        onConfirm={async () => {
          const item = pendingFinderFiles[0];
          if (!item || importingFinderFile) return;
          setImportingFinderFile(true);
          try {
            const bin = atob(item.base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const file = new File([bytes], item.name);

            let targetId = finderTargetMatterId;
            if (targetId === '__new__') {
              const title = item.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Imported Document';
              const created = await client.call<MatterSummary>('matters.create', { title });
              targetId = created.id;
              setMatters(prev => dedupeMatters([created, ...prev]));
            }
            selectMatter(targetId, 'matter');
            const uploaded = await client.uploadFile(targetId, file);
            setOnboardingOpen(false);
            if (activeMatterIdRef.current === targetId) {
              await loadMatterDetail(targetId);
              if (activeMatterIdRef.current === targetId) {
                setStudioOpen(true);
                await loadDocumentPreview(uploaded.path);
              }
            }
          } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Failed to import document from Finder.');
          } finally {
            setImportingFinderFile(false);
            setPendingFinderFiles(prev => prev.slice(1));
          }
        }}
      />

      {/* Accessible Radix Dialog for lowering Local Only matter policy */}
      <ConfirmDialog
        open={pendingPolicyConfirm !== null}
        onOpenChange={open => {
          if (!open) setPendingPolicyConfirm(null);
        }}
        title="Allow cloud models for this matter?"
        description={
          pendingPolicyConfirm
            ? `Moving this matter off Local Only allows future messages to be sent to ${
                pendingPolicyConfirm.locality === 'enterprise_only' ? 'Enterprise Cloud' : 'Standard Cloud'
              } models.`
            : ''
        }
        confirmLabel="Confirm Privacy Change"
        confirmVariant="danger"
        onConfirm={async () => {
          if (pendingPolicyConfirm) {
            await applyMatterLocality(pendingPolicyConfirm.matterId, pendingPolicyConfirm.locality);
          }
        }}
      />

      {/* Accessible Radix Dialog for replacing Practice document with a starter template (M5) */}
      <ConfirmDialog
        open={pendingTemplateReplace !== null}
        onOpenChange={open => {
          if (!open) setPendingTemplateReplace(null);
        }}
        title={pendingTemplateReplace ? `Load "${pendingTemplateReplace.title}" template?` : ''}
        description="This will replace the current text in the editor with the starter template. Click Save Practice afterward if you want to save it to disk."
        confirmLabel="Load Template"
        confirmVariant="danger"
        onConfirm={() => {
          if (pendingTemplateReplace) {
            setPracticeText(buildPracticeMarkdown({ template: pendingTemplateReplace }));
            setPracticeTab('edit');
            setPracticeStatus(`Loaded "${pendingTemplateReplace.title}" starter — click Save Practice to keep it.`);
            setPendingTemplateReplace(null);
          }
        }}
      />
    </div>
  );
}
