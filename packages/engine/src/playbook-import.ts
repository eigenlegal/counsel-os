import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import {
  PLAYBOOK_IMPORT_MAX_BATCH_BYTES,
  PLAYBOOK_IMPORT_MAX_FILE_BYTES,
  PLAYBOOK_IMPORT_MAX_FILES,
  PrivacyViolationError,
  type ApprovalRequest,
  type EvalCase,
  type MatterLocality,
  type PlaybookAuthorStat,
  type PlaybookCandidatePosition,
  type PlaybookConfidence,
  type PlaybookEditableCandidate,
  type PlaybookImportConfig,
  type PlaybookImportProgress,
  type PlaybookImportSessionView,
  type PlaybookImportStatus,
  type PlaybookLocalityResolution,
  type PlaybookRedlineSnippet,
  type PlaybookScannedFile,
} from '@counsel-os/contracts';
import {
  createSampleRedlinePack,
  extractRedlines,
  openDocx,
  type CommentRecord,
} from '@counsel-os/documents';
import {
  DirectDriver,
  isProviderAllowedByLocality,
  refreshOllamaDriversLocality,
  runVerifiedDriverTurn,
  verifyDriverLocality,
  type ProviderDriver,
  type ProviderRouter,
} from '@counsel-os/providers';
import {
  parseDocumentPrivacyPolicy,
  parseFrontmatter,
  withoutPolicyKeys,
  sha256Bytes,
  type StateDb,
  type WorkspaceStore,
} from '@counsel-os/storage';
import { resolvePracticeLocality } from './evals';
import { addCustomEvalCase, assertCanonicalMatterId } from './rounds';
import { parseDocLocalityFromFrontmatter, resolveMatterPolicyLive } from './locality';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CHANGES_PER_DOC = 60;
const MAX_COMMENTS_PER_DOC = 40;
const MAX_SNIPPET_CHARS = 1_200;
const MAX_PRACTICE_CONTEXT_CHARS = 8_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const LOCALITY_RANK: Readonly<Record<MatterLocality, number>> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};

function stricterLocality(a: MatterLocality, b: MatterLocality): MatterLocality {
  return LOCALITY_RANK[a] >= LOCALITY_RANK[b] ? a : b;
}

interface StoredFileRecord {
  meta: PlaybookScannedFile;
  stagedFile?: string;
  snippets: PlaybookRedlineSnippet[];
  authorEditCounts: Record<string, number>;
  authorCommentCounts: Record<string, number>;
  extractedEntities: string[];
}

interface StoredPlaybookSession {
  version: 1;
  sessionId: string;
  status: PlaybookImportStatus;
  createdAt: string;
  updatedAt: string;
  files: StoredFileRecord[];
  config: PlaybookImportConfig;
  providerUsed?: string;
  candidates: PlaybookCandidatePosition[];
  draftingVoiceNote?: string;
  draftingVoiceLeakWarnings?: string[];
  fileIssues: Array<{ fileId: string; fileName: string; issue: string }>;
  approvalId?: string;
  error?: string;
}

const PhaseAObservationSchema = z.object({
  topic: z.string().min(1).max(80),
  clauseTitle: z.string().min(1).max(160),
  ourPosture: z.string().min(1).max(800),
  counterpartyAsk: z.string().max(600).optional().default(''),
  tierSignal: z.enum(['green', 'yellow', 'red', 'escalation']).default('green'),
  preferredLanguage: z.string().max(1200).optional(),
  rationale: z.string().max(600).optional().default(''),
  refIds: z.array(z.string().min(1)).min(1).max(20),
});

const PhaseAResponseSchema = z.object({
  observations: z.array(PhaseAObservationSchema).max(30),
});

type PhaseAObservation = z.infer<typeof PhaseAObservationSchema> & {
  fileId: string;
  fileName: string;
};

const PhaseBCandidateSchema = z.object({
  topic: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  action: z.enum(['add', 'update_existing']).default('add'),
  existingHeading: z.string().max(160).optional(),
  green: z.string().min(1).max(1200),
  yellow: z.string().min(1).max(1200),
  red: z.string().min(1).max(1200),
  preferredClause: z.string().max(1600).optional(),
  conflictNote: z.string().max(600).optional(),
  evidenceRefIds: z.array(z.string().min(1)).min(1).max(30),
});

const PhaseBResponseSchema = z.object({
  candidates: z.array(PhaseBCandidateSchema).max(20),
  draftingVoiceNote: z.string().max(500).optional(),
});

// ── Staging Path Safety ─────────────────────────────────────────────────────

function importsRootDir(workspace: WorkspaceStore): string {
  return join(workspace.root, '.counsel', 'playbook-imports');
}

export function assertValidSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new Error('Invalid playbook import session ID.');
  }
  return trimmed;
}

function sessionDir(workspace: WorkspaceStore, sessionId: string): string {
  const valid = assertValidSessionId(sessionId);
  return join(importsRootDir(workspace), valid);
}

function sessionJsonPath(workspace: WorkspaceStore, sessionId: string): string {
  return join(sessionDir(workspace, sessionId), 'session.json');
}

function sanitizeDisplayFilename(raw: string): string {
  const base = basename(raw).replace(/[\0/\\:<>|?*"]/g, '_').trim();
  return (base || 'document.docx').slice(0, 140);
}

const discardedSessionIds = new Set<string>();

function isSessionDiscardedOrMissing(workspace: WorkspaceStore, sessionId: string): boolean {
  return discardedSessionIds.has(sessionId) || !existsSync(sessionDir(workspace, sessionId));
}

function saveSession(
  workspace: WorkspaceStore,
  session: StoredPlaybookSession,
  opts: { create?: boolean } = {},
): boolean {
  const dir = sessionDir(workspace, session.sessionId);
  if (opts.create) {
    discardedSessionIds.delete(session.sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* ignore on non-POSIX */
    }
  } else if (isSessionDiscardedOrMissing(workspace, session.sessionId)) {
    // F3: Never recreate a missing or discarded session directory after discard.
    return false;
  }

  session.updatedAt = new Date().toISOString();
  const target = sessionJsonPath(workspace, session.sessionId);
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    if (!opts.create && isSessionDiscardedOrMissing(workspace, session.sessionId)) {
      rmSync(tmp, { force: true });
      return false;
    }
    renameSync(tmp, target);
    return true;
  } catch (err) {
    rmSync(tmp, { force: true });
    if (!opts.create && isSessionDiscardedOrMissing(workspace, session.sessionId)) {
      return false;
    }
    throw err;
  }
}

function loadSession(workspace: WorkspaceStore, sessionId: string): StoredPlaybookSession {
  const path = sessionJsonPath(workspace, sessionId);
  if (!existsSync(path)) {
    throw new Error(`Playbook import session not found: ${sessionId}`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as StoredPlaybookSession;
  if (!raw || raw.version !== 1 || raw.sessionId !== sessionId) {
    throw new Error(`Corrupted playbook import session: ${sessionId}`);
  }
  return raw;
}

// ── Entity & Leak Scanner ───────────────────────────────────────────────────

const ENTITY_SUFFIX_RE =
  /\b([A-Z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*){0,4}\s+(?:Inc\.|LLC|Ltd\.|Corp\.|Corporation|Company|L\.P\.|LLP|PLC|GmbH|Co\.))\b/g;

const COMMON_IGNORE_TOKENS = new Set([
  'agreement',
  'contract',
  'redline',
  'draft',
  'sample',
  'mutual',
  'master',
  'services',
  'subscription',
  'enterprise',
  'platform',
  'cloud',
  'vendor',
  'customer',
  'client',
  'provider',
  'processor',
  'controller',
  'confidential',
  'company',
  'party',
  'parties',
  'addendum',
  'amendment',
  'final',
  'clean',
  'review',
  'version',
]);

function extractCandidateEntities(fileName: string, snippets: PlaybookRedlineSnippet[], bodyLeadText: string): string[] {
  const entities = new Set<string>();

  // Extract entity names with corporate suffixes from lead text and snippets
  const scanText = [bodyLeadText, ...snippets.slice(0, 12).flatMap(s => [s.original, s.revised])].join('\n');
  for (const match of scanText.matchAll(ENTITY_SUFFIX_RE)) {
    const full = match[1]?.trim();
    if (full && full.length >= 4) {
      entities.add(full);
      // Also capture the distinctive leading brand word (e.g. "Vertex" from "Vertex Analytics Corp.")
      const lead = full.split(/\s+/)[0]?.replace(/[^A-Za-z0-9]/g, '');
      if (lead && lead.length >= 5 && !COMMON_IGNORE_TOKENS.has(lead.toLowerCase())) {
        entities.add(lead);
      }
    }
  }

  // Extract distinctive filename stem tokens (skipping generic contract words & numbers)
  const stem = basename(fileName, extname(fileName));
  for (const tok of stem.split(/[^A-Za-z0-9]+/)) {
    if (tok.length >= 5 && !/^\d+$/.test(tok) && !COMMON_IGNORE_TOKENS.has(tok.toLowerCase())) {
      entities.add(tok);
    }
  }

  return [...entities].slice(0, 24);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scanTextForLeaks(
  text: string,
  sensitiveTerms: string[],
): string[] {
  if (!text.trim() || sensitiveTerms.length === 0) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const term of sensitiveTerms) {
    const clean = term.trim();
    if (clean.length < 4) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    const re = new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i');
    if (re.test(text)) {
      seen.add(key);
      hits.push(`Contains source identifier "${clean}" — generalize before saving to Practice.`);
    }
  }
  return hits;
}

function collectSensitiveTerms(session: StoredPlaybookSession): string[] {
  const terms = new Set<string>();
  for (const f of session.files) {
    for (const ent of f.extractedEntities) terms.add(ent);
    for (const a of f.meta.authors) {
      if (a.trim().length >= 4) terms.add(a.trim());
    }
  }
  return [...terms];
}

// ── Deterministic Redline Scanner ───────────────────────────────────────────

export interface RedlineScanOutput {
  meta: Omit<PlaybookScannedFile, 'fileId' | 'sourceKind' | 'workspacePath' | 'matterId' | 'matterLocality'>;
  snippets: PlaybookRedlineSnippet[];
  authorEditCounts: Record<string, number>;
  authorCommentCounts: Record<string, number>;
  extractedEntities: string[];
}

export function scanRedlineDocx(
  bytes: Uint8Array,
  rawFileName: string,
  fileId: string,
): RedlineScanOutput {
  const fileName = sanitizeDisplayFilename(rawFileName);
  if (extname(fileName).toLowerCase() !== '.docx') {
    throw new Error(`Unsupported file "${fileName}": only Word (.docx) files are supported.`);
  }
  if (bytes.byteLength === 0) {
    throw new Error(`File "${fileName}" is empty.`);
  }
  if (bytes.byteLength > PLAYBOOK_IMPORT_MAX_FILE_BYTES) {
    throw new Error(`File "${fileName}" exceeds the 25 MB safety limit.`);
  }

  const pkg = openDocx(bytes);
  const parts = pkg.partNames();
  if (parts.some(p => /^word\/vba/i.test(p) || (/vbaProject/i.test(p) && p.endsWith('.bin')))) {
    throw new Error(`File "${fileName}" contains embedded VBA macros and was rejected for safety.`);
  }

  const extracted = extractRedlines(pkg, fileName);
  const warnings = [...extracted.warnings];
  const snippets: PlaybookRedlineSnippet[] = [];
  const authorEditCounts: Record<string, number> = {};
  const authorCommentCounts: Record<string, number> = {};

  const realComments = extracted.comments.filter((c): c is CommentRecord => !('error' in c));
  const commentsById = new Map<string, CommentRecord>();
  for (const c of realComments) {
    commentsById.set(c.id, c);
    const author = c.author.trim();
    if (author) {
      authorCommentCounts[author] = (authorCommentCounts[author] ?? 0) + 1;
    }
  }

  const allAuthors = new Set<string>(extracted.summary.authors.map(a => a.trim()).filter(Boolean));
  for (const a of Object.keys(authorCommentCounts)) allAuthors.add(a);

  for (let i = 0; i < extracted.changes.length; i++) {
    const ch = extracted.changes[i]!;
    const refId =
      ch.location === 'body' && ch.paragraph_index !== null
        ? `${fileId}:p${ch.paragraph_index}:${i}`
        : `${fileId}:nb:${i}`;

    for (const a of ch.authors) {
      const clean = a.trim();
      if (clean) {
        authorEditCounts[clean] = (authorEditCounts[clean] ?? 0) + 1;
      }
    }

    const anchoredComments = ch.comment_ids
      .map(id => commentsById.get(id))
      .filter((c): c is CommentRecord => Boolean(c));
    const commentText = anchoredComments
      .map(c => (c.author ? `${c.author}: ${c.text}` : c.text))
      .join(' | ');

    snippets.push({
      refId,
      fileId,
      fileName,
      kind: ch.kind,
      location: ch.location,
      paragraphIndex: ch.paragraph_index,
      section: ch.section_context || (ch.location === 'body' ? 'Document body' : ch.location),
      original: ch.original.slice(0, MAX_SNIPPET_CHARS),
      revised: ch.revised.slice(0, MAX_SNIPPET_CHARS),
      authors: ch.authors,
      ...(commentText ? { commentText: commentText.slice(0, MAX_SNIPPET_CHARS) } : {}),
    });
  }

  for (const c of realComments) {
    const refId = `${fileId}:c${c.id}`;
    snippets.push({
      refId,
      fileId,
      fileName,
      kind: 'comment',
      location: 'comments',
      paragraphIndex: c.paragraph_index,
      section: c.paragraph_index !== null ? `Paragraph ${c.paragraph_index}` : 'Margin comment',
      original: c.anchor_excerpt.slice(0, MAX_SNIPPET_CHARS),
      revised: '',
      authors: c.author ? [c.author] : [],
      commentText: c.text.slice(0, MAX_SNIPPET_CHARS),
    });
  }

  if (extracted.summary.changed_paragraphs === 0 && extracted.summary.non_body_insertions === 0 && extracted.summary.non_body_deletions === 0 && realComments.length === 0) {
    warnings.push('No tracked changes or margin comments were detected in this .docx file.');
  }

  // Extract lead body text for entity leak-scanning (first 3 paragraphs from word/document.xml)
  let bodyLeadText = '';
  try {
    const rawDocXml = pkg.partText('word/document.xml');
    bodyLeadText = rawDocXml
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .slice(0, 1200);
  } catch {
    /* non-fatal */
  }

  const extractedEntities = extractCandidateEntities(fileName, snippets, bodyLeadText);

  return {
    meta: {
      name: fileName,
      sha256: sha256Bytes(bytes),
      bytes: bytes.byteLength,
      changedParagraphs: extracted.summary.changed_paragraphs,
      insertedFragments: extracted.summary.inserted_fragments,
      deletedFragments: extracted.summary.deleted_fragments,
      commentCount: realComments.length,
      authors: [...allAuthors].sort(),
      warnings,
      truncated:
        extracted.changes.length > MAX_CHANGES_PER_DOC || realComments.length > MAX_COMMENTS_PER_DOC,
    },
    snippets,
    authorEditCounts,
    authorCommentCounts,
    extractedEntities,
  };
}

// ── Locality & View Computation ─────────────────────────────────────────────

export function computeEffectiveSessionLocality(
  workspace: WorkspaceStore,
  db: StateDb,
  session: StoredPlaybookSession,
  workspaceLocality: MatterLocality = 'standard',
): {
  effectiveLocality: MatterLocality;
  practiceLocality: MatterLocality;
  requiresLocalityDecision: boolean;
  sourceMatterIds: string[];
} {
  const practiceLocality = resolvePracticeLocality(workspace, workspaceLocality);
  let effective: MatterLocality = stricterLocality(workspaceLocality, practiceLocality);

  if (session.config.keepLocalOnly) {
    effective = 'local_only';
  }

  const matterIds = new Set<string>();
  for (const file of session.files) {
    if (file.meta.sourceKind === 'workspace') {
      if (!file.meta.workspacePath) {
        effective = 'local_only';
        continue;
      }
      try {
        const info = workspace.classifyPath(file.meta.workspacePath);
        if (info.kind === 'matter' && info.matterId) {
          const mid = assertCanonicalMatterId(workspace, info.matterId);
          matterIds.add(mid);
          const live = resolveMatterPolicyLive(db, workspace, mid, workspaceLocality);
          effective = stricterLocality(effective, live.locality);
        }
      } catch {
        // Fail closed if workspace file policy cannot be resolved cleanly
        effective = 'local_only';
      }
    }
  }

  return {
    effectiveLocality: effective,
    practiceLocality,
    requiresLocalityDecision: LOCALITY_RANK[effective] > LOCALITY_RANK[practiceLocality],
    sourceMatterIds: [...matterIds],
  };
}

function aggregateAuthors(session: StoredPlaybookSession): PlaybookAuthorStat[] {
  const map = new Map<string, { edits: number; comments: number; files: Set<string> }>();
  for (const f of session.files) {
    for (const [name, count] of Object.entries(f.authorEditCounts)) {
      const cur = map.get(name) ?? { edits: 0, comments: 0, files: new Set<string>() };
      cur.edits += count;
      cur.files.add(f.meta.fileId);
      map.set(name, cur);
    }
    for (const [name, count] of Object.entries(f.authorCommentCounts)) {
      const cur = map.get(name) ?? { edits: 0, comments: 0, files: new Set<string>() };
      cur.comments += count;
      cur.files.add(f.meta.fileId);
      map.set(name, cur);
    }
  }
  return [...map.entries()]
    .map(([name, st]) => ({
      name,
      edits: st.edits,
      comments: st.comments,
      fileCount: st.files.size,
    }))
    .sort((a, b) => b.edits + b.comments - (a.edits + a.comments) || a.name.localeCompare(b.name));
}

function toSessionView(
  workspace: WorkspaceStore,
  db: StateDb,
  session: StoredPlaybookSession,
  workspaceLocality: MatterLocality,
): PlaybookImportSessionView {
  const loc = computeEffectiveSessionLocality(workspace, db, session, workspaceLocality);
  return {
    sessionId: session.sessionId,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    files: session.files.map(f => f.meta),
    authors: aggregateAuthors(session),
    config: session.config,
    effectiveLocality: loc.effectiveLocality,
    practiceLocality: loc.practiceLocality,
    requiresLocalityDecision: loc.requiresLocalityDecision,
    ...(session.providerUsed ? { providerUsed: session.providerUsed } : {}),
    candidates: session.candidates,
    ...(session.draftingVoiceNote ? { draftingVoiceNote: session.draftingVoiceNote } : {}),
    draftingVoiceLeakWarnings: session.draftingVoiceLeakWarnings ?? [],
    fileIssues: session.fileIssues,
    ...(session.approvalId ? { approvalId: session.approvalId } : {}),
    ...(session.error ? { error: session.error } : {}),
  };
}

// ── Public Session Lifecycle API ────────────────────────────────────────────

export function createPlaybookImportSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  workspaceLocality?: MatterLocality;
  defaultKeepLocalOnly?: boolean;
}): PlaybookImportSessionView {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const practiceLoc = resolvePracticeLocality(opts.workspace, wsLocality);
  const keepLocalOnly =
    opts.defaultKeepLocalOnly ??
    (wsLocality === 'local_only' || practiceLoc === 'local_only');

  const now = new Date().toISOString();
  const session: StoredPlaybookSession = {
    version: 1,
    sessionId: randomUUID(),
    status: 'staging',
    createdAt: now,
    updatedAt: now,
    files: [],
    config: {
      ourAuthors: [],
      includeAllAuthors: false,
      side: 'both',
      agreementFocus: 'Mixed',
      keepLocalOnly,
    },
    candidates: [],
    fileIssues: [],
  };
  saveSession(opts.workspace, session, { create: true });
  return toSessionView(opts.workspace, opts.db, session, wsLocality);
}

export function getPlaybookImportSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  workspaceLocality?: MatterLocality;
}): PlaybookImportSessionView {
  const session = loadSession(opts.workspace, opts.sessionId);
  return toSessionView(opts.workspace, opts.db, session, opts.workspaceLocality ?? 'standard');
}

function addBytesToSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  session: StoredPlaybookSession;
  bytes: Uint8Array;
  fileName: string;
  sourceKind: 'upload' | 'workspace' | 'sample';
  workspacePath?: string;
  matterId?: string;
  matterLocality?: MatterLocality;
  workspaceLocality: MatterLocality;
}): { session: PlaybookImportSessionView; duplicate: boolean; addedFileId: string } {
  const { session, bytes } = opts;
  if (session.status === 'running') {
    throw new Error('Cannot modify files while extraction is running.');
  }

  const displayName = sanitizeDisplayFilename(opts.fileName);
  if (extname(displayName).toLowerCase() !== '.docx') {
    throw new Error(`Unsupported file "${displayName}": only Word (.docx) files are supported.`);
  }

  const sha = sha256Bytes(bytes);
  const existing = session.files.find(f => f.meta.sha256 === sha);
  if (existing) {
    return {
      session: toSessionView(opts.workspace, opts.db, session, opts.workspaceLocality),
      duplicate: true,
      addedFileId: existing.meta.fileId,
    };
  }

  if (session.files.length >= PLAYBOOK_IMPORT_MAX_FILES) {
    throw new Error(`Maximum of ${PLAYBOOK_IMPORT_MAX_FILES} files per playbook import session.`);
  }

  const currentBatchBytes = session.files.reduce((sum, f) => sum + f.meta.bytes, 0);
  if (currentBatchBytes + bytes.byteLength > PLAYBOOK_IMPORT_MAX_BATCH_BYTES) {
    throw new Error('Batch exceeds the 100 MB total safety limit.');
  }

  const fileId = `doc${session.files.length + 1}-${randomUUID().slice(0, 6)}`;
  const scan = scanRedlineDocx(bytes, opts.fileName, fileId);

  let stagedFile: string | undefined;
  if (opts.sourceKind !== 'workspace') {
    const dir = sessionDir(opts.workspace, session.sessionId);
    if (isSessionDiscardedOrMissing(opts.workspace, session.sessionId)) {
      throw new Error(`Playbook import session not found: ${session.sessionId}`);
    }
    stagedFile = `${fileId}.docx`;
    writeFileSync(join(dir, stagedFile), bytes, { mode: 0o600 });
  }

  const record: StoredFileRecord = {
    meta: {
      ...scan.meta,
      fileId,
      sourceKind: opts.sourceKind,
      ...(opts.workspacePath ? { workspacePath: opts.workspacePath } : {}),
      ...(opts.matterId ? { matterId: opts.matterId } : {}),
      ...(opts.matterLocality ? { matterLocality: opts.matterLocality } : {}),
    },
    ...(stagedFile ? { stagedFile } : {}),
    snippets: scan.snippets,
    authorEditCounts: scan.authorEditCounts,
    authorCommentCounts: scan.authorCommentCounts,
    extractedEntities: scan.extractedEntities,
  };

  session.files.push(record);
  if (session.status !== 'staging') {
    session.status = 'staging';
    session.candidates = [];
    session.fileIssues = [];
    session.error = undefined;
  }
  saveSession(opts.workspace, session);

  return {
    session: toSessionView(opts.workspace, opts.db, session, opts.workspaceLocality),
    duplicate: false,
    addedFileId: fileId,
  };
}

export function addUploadedDocxToSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  fileName: string;
  bytes: Uint8Array;
  workspaceLocality?: MatterLocality;
}): { session: PlaybookImportSessionView; duplicate: boolean; addedFileId: string } {
  const session = loadSession(opts.workspace, opts.sessionId);
  return addBytesToSession({
    workspace: opts.workspace,
    db: opts.db,
    session,
    bytes: opts.bytes,
    fileName: opts.fileName,
    sourceKind: 'upload',
    workspaceLocality: opts.workspaceLocality ?? 'standard',
  });
}

export function addWorkspaceDocxToSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  workspacePath: string;
  workspaceLocality?: MatterLocality;
}): { session: PlaybookImportSessionView; duplicate: boolean; addedFileId: string } {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const session = loadSession(opts.workspace, opts.sessionId);
  const { normalized } = opts.workspace.resolveSafe(opts.workspacePath);
  if (!opts.workspace.exists(normalized)) {
    throw new Error(`Workspace file not found: ${normalized}`);
  }
  const info = opts.workspace.classifyPath(normalized);
  let matterId: string | undefined;
  let matterLocality: MatterLocality | undefined;
  if (info.kind === 'matter' && info.matterId) {
    matterId = assertCanonicalMatterId(opts.workspace, info.matterId);
    matterLocality = resolveMatterPolicyLive(opts.db, opts.workspace, matterId, wsLocality).locality;
  }
  const bytes = opts.workspace.readBytes(normalized);
  return addBytesToSession({
    workspace: opts.workspace,
    db: opts.db,
    session,
    bytes,
    fileName: basename(normalized),
    sourceKind: 'workspace',
    workspacePath: normalized,
    matterId,
    matterLocality,
    workspaceLocality: wsLocality,
  });
}

export function loadSampleRedlinesIntoSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  workspaceLocality?: MatterLocality;
}): PlaybookImportSessionView {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const session = loadSession(opts.workspace, opts.sessionId);
  const samples = createSampleRedlinePack();
  for (const sample of samples) {
    addBytesToSession({
      workspace: opts.workspace,
      db: opts.db,
      session,
      bytes: sample.bytes,
      fileName: sample.name,
      sourceKind: 'sample',
      workspaceLocality: wsLocality,
    });
  }
  return toSessionView(opts.workspace, opts.db, session, wsLocality);
}

export function removeFileFromPlaybookSession(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  fileId: string;
  workspaceLocality?: MatterLocality;
}): PlaybookImportSessionView {
  const session = loadSession(opts.workspace, opts.sessionId);
  if (session.status === 'running') {
    throw new Error('Cannot remove files while extraction is running.');
  }
  const idx = session.files.findIndex(f => f.meta.fileId === opts.fileId);
  if (idx !== -1) {
    const [removed] = session.files.splice(idx, 1);
    if (removed?.stagedFile) {
      rmSync(join(sessionDir(opts.workspace, session.sessionId), removed.stagedFile), { force: true });
    }
    session.status = 'staging';
    session.candidates = [];
    session.fileIssues = [];
    session.error = undefined;
    saveSession(opts.workspace, session);
  }
  return toSessionView(opts.workspace, opts.db, session, opts.workspaceLocality ?? 'standard');
}

export function discardPlaybookImportSession(workspace: WorkspaceStore, sessionId: string): boolean {
  const validId = assertValidSessionId(sessionId);
  discardedSessionIds.add(validId);
  const dir = sessionDir(workspace, validId);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

export function cleanupExpiredPlaybookImports(
  workspace: WorkspaceStore,
  maxAgeMs = DEFAULT_TTL_MS,
): number {
  const root = importsRootDir(workspace);
  if (!existsSync(root)) return 0;
  let removed = 0;
  const now = Date.now();
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const metaPath = join(full, 'session.json');
      let mtimeMs = st.mtimeMs;
      if (existsSync(metaPath)) {
        mtimeMs = statSync(metaPath).mtimeMs;
      }
      if (now - mtimeMs >= maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      /* ignore individual cleanup failures */
    }
  }
  return removed;
}

/** Wipes any ephemeral import staging folder linked to an approved Review Slip. */
export function cleanupPlaybookImportForApproval(workspace: WorkspaceStore, approvalId: string): boolean {
  const root = importsRootDir(workspace);
  if (!existsSync(root)) return false;
  for (const entry of readdirSync(root)) {
    const metaPath = join(root, entry, 'session.json');
    if (!existsSync(metaPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<StoredPlaybookSession>;
      if (parsed.approvalId === approvalId && parsed.sessionId && UUID_RE.test(parsed.sessionId)) {
        rmSync(join(root, entry), { recursive: true, force: true });
        return true;
      }
    } catch {
      /* skip corrupt files */
    }
  }
  return false;
}

/** Returns all active session IDs referencing a given workspace matterId (for abort on policy tightening). */
export function sessionReferencesMatter(workspace: WorkspaceStore, sessionId: string, matterId: string): boolean {
  try {
    const session = loadSession(workspace, sessionId);
    return session.files.some(f => f.meta.matterId === matterId);
  } catch {
    return false;
  }
}

// ── Bounded Model Invocation Helpers ────────────────────────────────────────

function nextWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('extraction cancelled'));
  }
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('extraction cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      res => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function runJsonTurn<T>(opts: {
  driver: ProviderDriver;
  locality: MatterLocality;
  system: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeCall?: () => void | Promise<void>;
}): Promise<T> {
  const callOnce = async (prompt: string): Promise<string> => {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('extraction cancelled');
    }
    await opts.beforeCall?.();
    const ac = new AbortController();
    const onParentAbort = () => ac.abort(opts.signal?.reason ?? new Error('extraction cancelled'));
    if (opts.signal) {
      if (opts.signal.aborted) onParentAbort();
      else opts.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(
      () => ac.abort(new Error('Model call timed out during playbook extraction.')),
      opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    );

    let raw = '';
    try {
      const stream = runVerifiedDriverTurn(opts.driver, opts.locality, {
        system: opts.system,
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        enableWebSearch: false,
        signal: ac.signal,
      });
      const iter = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await nextWithAbort(iter, ac.signal);
        if (next.done) break;
        if (next.value.type === 'text') raw += next.value.text;
        else if (next.value.type === 'error') {
          throw new Error(next.value.message || 'Provider returned an error.');
        } else if (next.value.type === 'done') {
          if (!raw && typeof next.value.output === 'string') raw = next.value.output;
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    }
    return raw;
  };

  const extractAndParse = (raw: string): { ok: true; data: T } | { ok: false; err: string } => {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start === -1 || end <= start) {
      return { ok: false, err: 'Response did not contain a JSON object.' };
    }
    try {
      const json = JSON.parse(raw.slice(start, end + 1));
      const parsed = opts.schema.safeParse(json);
      if (!parsed.success) {
        return { ok: false, err: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') };
      }
      return { ok: true, data: parsed.data };
    } catch (err) {
      return { ok: false, err: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  };

  const firstRaw = await callOnce(opts.userPrompt);
  const first = extractAndParse(firstRaw);
  if (first.ok) return first.data;

  // 1 isolated JSON repair retry
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('extraction cancelled');
  }
  const repairPrompt = [
    'Your previous response failed strict JSON validation.',
    `Validation error: ${first.err}`,
    'Return ONLY a single valid JSON object matching the requested schema (no markdown fences, no commentary).',
    'Previous output to repair:',
    firstRaw.slice(0, 6000),
  ].join('\n\n');

  const secondRaw = await callOnce(repairPrompt);
  const second = extractAndParse(secondRaw);
  if (second.ok) return second.data;
  throw new Error(`Model returned invalid structured JSON after retry: ${second.err}`);
}

// ── Two-Phase Extraction Pipeline ───────────────────────────────────────────

function selectBoundedFileSnippets(
  file: StoredFileRecord,
  ourAuthorsLower: Set<string>,
  includeAllAuthors: boolean,
): {
  selected: Array<PlaybookRedlineSnippet & { authorRole: 'ours' | 'other' | 'all' }>;
  truncated: boolean;
} {
  const classifyAuthor = (authors: string[]): 'ours' | 'other' | 'all' => {
    if (includeAllAuthors) return 'all';
    if (authors.some(a => ourAuthorsLower.has(a.trim().toLowerCase()))) return 'ours';
    return 'other';
  };

  const changes = file.snippets
    .filter(s => s.kind !== 'comment')
    .map(s => ({ ...s, authorRole: classifyAuthor(s.authors) }));
  const comments = file.snippets
    .filter(s => s.kind === 'comment')
    .map(s => ({ ...s, authorRole: classifyAuthor(s.authors) }));

  // Prioritize our authors + anchored comments before capping
  const scoreChange = (c: (typeof changes)[number]): number =>
    (c.authorRole === 'ours' ? 4 : c.authorRole === 'all' ? 2 : 0) +
    (c.commentText ? 2 : 0) +
    (c.location === 'body' ? 1 : 0);

  const scoreComment = (c: (typeof comments)[number]): number =>
    (c.authorRole === 'ours' ? 4 : c.authorRole === 'all' ? 2 : 0) +
    (c.paragraphIndex !== null ? 1 : 0);

  const keptChanges = [...changes].sort((a, b) => scoreChange(b) - scoreChange(a)).slice(0, MAX_CHANGES_PER_DOC);
  const keptComments = [...comments].sort((a, b) => scoreComment(b) - scoreComment(a)).slice(0, MAX_COMMENTS_PER_DOC);

  return {
    selected: [...keptChanges, ...keptComments],
    truncated: changes.length > MAX_CHANGES_PER_DOC || comments.length > MAX_COMMENTS_PER_DOC,
  };
}

function computeConfidence(docCount: number, conflictNote?: string): PlaybookConfidence {
  if (docCount <= 1) return 'low';
  if (docCount >= 3 && !conflictNote?.trim()) return 'high';
  return 'moderate';
}

export async function runPlaybookExtraction(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  router: ProviderRouter;
  sessionId: string;
  config: Partial<PlaybookImportConfig>;
  workspaceLocality?: MatterLocality | (() => MatterLocality);
  signal?: AbortSignal;
  callTimeoutMs?: number;
  onProgress?: (progress: PlaybookImportProgress) => void;
}): Promise<PlaybookImportSessionView> {
  const getWorkspaceLocality = (): MatterLocality =>
    typeof opts.workspaceLocality === 'function'
      ? opts.workspaceLocality()
      : (opts.workspaceLocality ?? 'standard');
  const session = loadSession(opts.workspace, opts.sessionId);

  if (session.files.length === 0) {
    throw new Error('Upload or select at least one redlined .docx file before extracting.');
  }

  const filesWithRedlines = session.files.filter(
    f => f.meta.changedParagraphs > 0 || f.meta.commentCount > 0 || f.snippets.length > 0,
  );
  if (filesWithRedlines.length === 0) {
    throw new Error('None of the supplied .docx files contain tracked changes or margin comments.');
  }

  const mergedConfig: PlaybookImportConfig = {
    ourAuthors: opts.config.ourAuthors ?? session.config.ourAuthors,
    includeAllAuthors: opts.config.includeAllAuthors ?? session.config.includeAllAuthors,
    side: opts.config.side ?? session.config.side,
    agreementFocus: (opts.config.agreementFocus ?? session.config.agreementFocus).trim() || 'Mixed',
    keepLocalOnly: opts.config.keepLocalOnly ?? session.config.keepLocalOnly,
    ...(opts.config.providerId ?? session.config.providerId
      ? { providerId: opts.config.providerId ?? session.config.providerId }
      : {}),
  };

  if (!mergedConfig.includeAllAuthors && mergedConfig.ourAuthors.length === 0) {
    throw new Error(
      'Select at least one Word author representing your team, or explicitly toggle "Include all authors".',
    );
  }

  session.config = mergedConfig;

  // Fail-closed locality check BEFORE Phase A (refreshing late-starting Ollama before refusing)
  const preLoc = computeEffectiveSessionLocality(opts.workspace, opts.db, session, getWorkspaceLocality());
  let routed;
  try {
    routed = opts.router.route({
      requestedId: mergedConfig.providerId,
      locality: preLoc.effectiveLocality,
      task: 'extract',
    });
  } catch (routeErr) {
    const hasRefreshableDriver = opts.router
      .list()
      .some(
        d =>
          d instanceof DirectDriver &&
          (d.vendor === 'ollama' || Boolean(d.checkLoopbackAttestation)),
      );
    if (routeErr instanceof PrivacyViolationError && hasRefreshableDriver) {
      const changed = await refreshOllamaDriversLocality(opts.router);
      if (changed) {
        routed = opts.router.route({
          requestedId: mergedConfig.providerId,
          locality: preLoc.effectiveLocality,
          task: 'extract',
        });
      } else {
        throw routeErr;
      }
    } else {
      throw routeErr;
    }
  }
  const driver = routed.driver;
  if (!isProviderAllowedByLocality(driver, preLoc.effectiveLocality)) {
    throw new PrivacyViolationError(
      `Session locality is "${preLoc.effectiveLocality}", so "${driver.id}" cannot be used.`,
    );
  }
  try {
    await verifyDriverLocality(driver, preLoc.effectiveLocality);
  } catch (err) {
    if (err instanceof PrivacyViolationError && driver instanceof DirectDriver) {
      opts.router.register(driver.withVerifiedLocality('cloud'));
    }
    throw err;
  }

  const assertLiveDriverAllowed = async (phaseLabel: string): Promise<MatterLocality> => {
    const liveLoc = computeEffectiveSessionLocality(
      opts.workspace,
      opts.db,
      session,
      getWorkspaceLocality(),
    );
    if (!isProviderAllowedByLocality(driver, liveLoc.effectiveLocality)) {
      throw new PrivacyViolationError(
        `Privacy policy tightened to "${liveLoc.effectiveLocality}" — aborted ${phaseLabel} on "${driver.id}".`,
      );
    }
    try {
      await verifyDriverLocality(driver, liveLoc.effectiveLocality);
    } catch (err) {
      if (err instanceof PrivacyViolationError && driver instanceof DirectDriver) {
        opts.router.register(driver.withVerifiedLocality('cloud'));
      }
      throw err;
    }
    return liveLoc.effectiveLocality;
  };

  session.status = 'running';
  session.providerUsed = driver.id;
  session.candidates = [];
  session.draftingVoiceNote = undefined;
  session.draftingVoiceLeakWarnings = [];
  session.fileIssues = [];
  session.error = undefined;
  if (!saveSession(opts.workspace, session)) {
    throw new Error('Playbook import session was discarded.');
  }

  const ourAuthorsLower = new Set(mergedConfig.ourAuthors.map(a => a.trim().toLowerCase()));
  const snippetByRefId = new Map<string, PlaybookRedlineSnippet>();
  const snippetRoleByRefId = new Map<string, 'ours' | 'other' | 'all'>();
  const allObservations: PhaseAObservation[] = [];

  try {
    // ── Phase A: Per-Document Clause Normalization ──────────────────────────
    for (let i = 0; i < filesWithRedlines.length; i++) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('extraction cancelled');
      }

      // Re-verify live locality before each document in case policy tightened mid-run
      const docLocality = await assertLiveDriverAllowed('cloud model');

      const file = filesWithRedlines[i]!;
      opts.onProgress?.({
        sessionId: session.sessionId,
        phase: 'observing',
        completedFiles: i,
        totalFiles: filesWithRedlines.length,
        currentFileName: file.meta.name,
        message: `Analyzing redlines in ${file.meta.name} (${i + 1} of ${filesWithRedlines.length})…`,
      });

      const { selected, truncated } = selectBoundedFileSnippets(
        file,
        ourAuthorsLower,
        mergedConfig.includeAllAuthors,
      );
      if (truncated) file.meta.truncated = true;

      const validFileRefIds = new Set<string>();
      for (const s of selected) {
        validFileRefIds.add(s.refId);
        snippetRoleByRefId.set(s.refId, s.authorRole);
        snippetByRefId.set(s.refId, {
          refId: s.refId,
          fileId: s.fileId,
          fileName: s.fileName,
          kind: s.kind,
          location: s.location,
          paragraphIndex: s.paragraphIndex,
          section: s.section,
          original: s.original,
          revised: s.revised,
          authors: s.authors,
          authorRole: s.authorRole,
          ...(s.commentText ? { commentText: s.commentText } : {}),
        });
      }

      const phaseASystem = [
        'You are a legal playbook analyst extracting reusable negotiation positions from tracked changes and margin comments in one redlined Word contract.',
        'Return ONLY a single valid JSON object with shape: { "observations": [ { "topic": string, "clauseTitle": string, "ourPosture": string, "counterpartyAsk": string, "tierSignal": "green" | "yellow" | "red" | "escalation", "preferredLanguage": string (optional), "rationale": string, "refIds": string[] } ] }.',
        'CRITICAL RULES:',
        '1. Focus ONLY on edits/comments with authorRole === "ours" (or "all" if anonymized). Treat authorRole === "other" strictly as counterparty context — never turn counterparty demands into our standard.',
        '2. Generalize every observation into reusable clause rules. STRIP all client names, counterparty names, personal author names, and filenames.',
        '3. Every observation MUST cite 1+ exact refId values copied verbatim from the input snippets. Never invent refIds.',
        '4. Normalize topic into concise legal categories (e.g. "limitation_of_liability", "indemnification", "confidentiality", "data_privacy", "governing_law", "non_solicitation", "ip_ownership", "termination", "payment_terms", "data_residency").',
      ].join('\n');

      const phaseAUser = JSON.stringify(
        {
          documentLabel: `Document ${i + 1}`,
          side: mergedConfig.side,
          agreementFocus: mergedConfig.agreementFocus,
          snippets: selected.map(s => ({
            refId: s.refId,
            kind: s.kind,
            authorRole: s.authorRole,
            section: s.section,
            original: s.original,
            revised: s.revised,
            commentText: s.commentText ?? '',
          })),
        },
        null,
        2,
      );

      try {
        const res = await runJsonTurn({
          driver,
          locality: docLocality,
          system: phaseASystem,
          userPrompt: phaseAUser,
          schema: PhaseAResponseSchema,
          signal: opts.signal,
          timeoutMs: opts.callTimeoutMs,
          beforeCall: async () => {
            await assertLiveDriverAllowed('cloud model');
          },
        });

        for (const obs of res.observations) {
          // Deterministic refId validation: only allow refs belonging to THIS document
          const verifiedRefs = [...new Set(obs.refIds.filter(id => validFileRefIds.has(id)))];
          if (verifiedRefs.length === 0) continue;
          // F4: When includeAllAuthors is false, require at least one "ours" ref per observation
          // so counterparty-only edits can never become our standard.
          if (!mergedConfig.includeAllAuthors) {
            const hasOurs = verifiedRefs.some(id => snippetRoleByRefId.get(id) === 'ours');
            if (!hasOurs) continue;
          }
          allObservations.push({
            ...obs,
            refIds: verifiedRefs,
            fileId: file.meta.fileId,
            fileName: file.meta.name,
          });
        }
      } catch (err) {
        if (opts.signal?.aborted || err instanceof PrivacyViolationError) throw err;
        session.fileIssues.push({
          fileId: file.meta.fileId,
          fileName: file.meta.name,
          issue: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (allObservations.length === 0) {
      throw new Error(
        session.fileIssues.length > 0
          ? `Could not extract verifiable positions from the supplied redlines (${session.fileIssues[0]!.issue}).`
          : 'No verifiable team positions were found for the selected author(s). Verify your author selection and try again.',
      );
    }

    // ── Phase B: Cross-Document Playbook Synthesis ──────────────────────────
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('extraction cancelled');
    }

    // Re-verify live locality BEFORE Phase B
    const synthLocality = await assertLiveDriverAllowed('synthesis');

    opts.onProgress?.({
      sessionId: session.sessionId,
      phase: 'synthesizing',
      completedFiles: filesWithRedlines.length,
      totalFiles: filesWithRedlines.length,
      message: `Synthesizing cross-document playbook standards from ${allObservations.length} observations…`,
    });

    const currentPractice = opts.workspace.exists('practice/practice.md')
      ? opts.workspace.readText('practice/practice.md').slice(0, MAX_PRACTICE_CONTEXT_CHARS)
      : '';

    const phaseBSystem = [
      'You synthesize cross-document legal negotiation observations into concise, actionable Green / Yellow / Red playbook positions for practice/practice.md.',
      'Return ONLY a single valid JSON object with shape: { "candidates": [ { "topic": string, "title": string, "action": "add" | "update_existing", "existingHeading": string (optional), "green": string, "yellow": string, "red": string, "preferredClause": string (optional), "conflictNote": string (optional), "evidenceRefIds": string[] } ], "draftingVoiceNote": string (optional) }.',
      'CRITICAL RULES:',
      '1. Group observations by clause topic across documents. Preserve genuine contradictions across deals in "conflictNote" (e.g. "12-month cap in 2 deals vs 24-month cap exception in 1 deal") instead of averaging them away.',
      '2. NEVER fabricate market benchmarks. If a fallback (yellow) or red-line (red) tier was not observed in the redlines, write "[Not observed in supplied redlines — review and fill in]".',
      '3. NEVER include any client names, counterparty names, personal author names, or source filenames in any field.',
      '4. If a topic already appears in currentPractice, set action="update_existing" and existingHeading to the existing heading/label.',
      '5. Every candidate MUST include 1+ exact evidenceRefIds copied verbatim from the supplied observations.',
      '6. Produce at most 20 candidates, ordered from strongest multi-deal patterns to single-deal observations.',
    ].join('\n');

    const phaseBUser = JSON.stringify(
      {
        side: mergedConfig.side,
        agreementFocus: mergedConfig.agreementFocus,
        documentCount: filesWithRedlines.length,
        currentPractice,
        observations: allObservations.map((o, idx) => ({
          index: idx + 1,
          docId: o.fileId,
          topic: o.topic,
          clauseTitle: o.clauseTitle,
          ourPosture: o.ourPosture,
          counterpartyAsk: o.counterpartyAsk,
          tierSignal: o.tierSignal,
          preferredLanguage: o.preferredLanguage ?? '',
          rationale: o.rationale,
          refIds: o.refIds,
        })),
      },
      null,
      2,
    );

    const synth = await runJsonTurn({
      driver,
      locality: synthLocality,
      system: phaseBSystem,
      userPrompt: phaseBUser,
      schema: PhaseBResponseSchema,
      signal: opts.signal,
      timeoutMs: opts.callTimeoutMs,
      beforeCall: async () => {
        await assertLiveDriverAllowed('synthesis');
      },
    });

    const sensitiveTerms = collectSensitiveTerms(session);
    const verifiedCandidates: PlaybookCandidatePosition[] = [];

    for (const raw of synth.candidates) {
      const verifiedRefIds = [...new Set(raw.evidenceRefIds.filter(id => snippetByRefId.has(id)))];
      if (verifiedRefIds.length === 0) continue;

      // F4: Enforce author attribution deterministically in Phase B too.
      // When includeAllAuthors is false, drop counterparty-only candidates and compute docCount
      // strictly from "ours" evidence so opposing edits never inflate confidence or selection.
      const oursRefIds = mergedConfig.includeAllAuthors
        ? verifiedRefIds
        : verifiedRefIds.filter(id => snippetRoleByRefId.get(id) === 'ours');
      if (oursRefIds.length === 0) continue;

      const sortedRefIds = mergedConfig.includeAllAuthors
        ? verifiedRefIds
        : [
            ...oursRefIds,
            ...verifiedRefIds.filter(id => snippetRoleByRefId.get(id) !== 'ours'),
          ];
      const evidence = sortedRefIds.map(id => snippetByRefId.get(id)!).slice(0, 12);
      const distinctDocs = new Set(oursRefIds.map(id => snippetByRefId.get(id)!.fileId));
      const docCount = distinctDocs.size;
      const confidence = computeConfidence(docCount, raw.conflictNote);
      const singleDealWarning = docCount === 1;

      const combinedText = [
        raw.title,
        raw.green,
        raw.yellow,
        raw.red,
        raw.preferredClause ?? '',
        raw.conflictNote ?? '',
      ].join('\n');
      const leakWarnings = scanTextForLeaks(combinedText, sensitiveTerms);

      verifiedCandidates.push({
        id: `pos-${randomUUID().slice(0, 8)}`,
        topic: raw.topic.trim(),
        title: raw.title.trim(),
        action: raw.action,
        ...(raw.existingHeading?.trim() ? { existingHeading: raw.existingHeading.trim() } : {}),
        green: raw.green.trim(),
        yellow: raw.yellow.trim(),
        red: raw.red.trim(),
        ...(raw.preferredClause?.trim() ? { preferredClause: raw.preferredClause.trim() } : {}),
        ...(raw.conflictNote?.trim() ? { conflictNote: raw.conflictNote.trim() } : {}),
        confidence,
        docCount,
        singleDealWarning,
        selected: !singleDealWarning,
        evidenceRefIds: sortedRefIds,
        evidence,
        leakWarnings,
      });
    }

    if (verifiedCandidates.length === 0) {
      throw new Error('Model did not return any candidates backed by verifiable team redline references.');
    }

    // Sort: high -> moderate -> low, then docCount descending
    const confRank: Record<PlaybookConfidence, number> = { high: 3, moderate: 2, low: 1 };
    verifiedCandidates.sort((a, b) => confRank[b.confidence] - confRank[a.confidence] || b.docCount - a.docCount);

    const trimmedVoiceNote = synth.draftingVoiceNote?.trim() || undefined;
    session.candidates = verifiedCandidates;
    session.draftingVoiceNote = trimmedVoiceNote;
    // F2: Scan draftingVoiceNote for source identifiers just like candidates.
    session.draftingVoiceLeakWarnings = trimmedVoiceNote
      ? scanTextForLeaks(trimmedVoiceNote, sensitiveTerms)
      : [];
    session.status = 'ready';
    if (!saveSession(opts.workspace, session)) {
      throw new Error('Playbook import session was discarded.');
    }

    opts.onProgress?.({
      sessionId: session.sessionId,
      phase: 'done',
      completedFiles: filesWithRedlines.length,
      totalFiles: filesWithRedlines.length,
      message: `Extracted ${verifiedCandidates.length} candidate playbook position${verifiedCandidates.length === 1 ? '' : 's'}.`,
    });

    return toSessionView(opts.workspace, opts.db, session, getWorkspaceLocality());
  } catch (err) {
    // F3: Never recreate or write session.json back to disk if the session was discarded mid-run.
    if (!isSessionDiscardedOrMissing(opts.workspace, session.sessionId)) {
      const aborted = Boolean(opts.signal?.aborted);
      session.status = aborted ? 'cancelled' : 'failed';
      session.error = err instanceof Error ? err.message : String(err);
      saveSession(opts.workspace, session);
    }
    throw err;
  }
}

// ── Deterministic Markdown Merge ────────────────────────────────────────────

function formatCandidateMarkdownBlock(c: PlaybookEditableCandidate): string {
  const lines = [
    `### ${c.title.trim()}`,
    `- **Green (Standard):** ${c.green.trim()}`,
    `- **Yellow (Fallback):** ${c.yellow.trim()}`,
    `- **Red (Deal-Breaker / Escalate):** ${c.red.trim()}`,
  ];
  if (c.preferredClause?.trim()) {
    lines.push(`- **Preferred Clause:** ${c.preferredClause.trim()}`);
  }
  if (c.conflictNote?.trim()) {
    lines.push(`- **Cross-Deal Note:** ${c.conflictNote.trim()}`);
  }
  return lines.join('\n');
}

function serializeWithFrontmatter(frontmatter: Record<string, unknown>, body: string): string {
  const keys = Object.keys(frontmatter);
  const cleanBody = body.replace(/^\n+/, '');
  if (keys.length === 0) return `${cleanBody.trimEnd()}\n`;
  const yaml = Bun.YAML.stringify(frontmatter, null, 2).trimEnd();
  return `---\n${yaml}\n---\n\n${cleanBody.trimEnd()}\n`;
}

/**
 * Deterministically merges curated Green/Yellow/Red positions into `practice/practice.md`,
 * preserving YAML frontmatter, Role & Focus, Drafting Voice, and untouched sections.
 */
export function mergePositionsIntoPracticeMarkdown(opts: {
  existingMarkdown: string;
  candidates: PlaybookEditableCandidate[];
  upgradePracticeToLocalOnly?: boolean;
  draftingVoiceNote?: string;
}): string {
  const existingText = opts.existingMarkdown || '# Your Practice\n';
  const { frontmatter, body } = parseFrontmatter(existingText);
  const existingPolicy = parseDocumentPrivacyPolicy(existingText);
  const effectiveLocality: MatterLocality | null = opts.upgradePracticeToLocalOnly
    ? 'local_only'
    : existingPolicy.locality;
  const nextFm: Record<string, unknown> = withoutPolicyKeys(
    frontmatter,
    'locality',
    'stays_local',
    'interaction_mode',
  );
  if (effectiveLocality === 'local_only') {
    nextFm['locality'] = 'local_only';
    nextFm['stays_local'] = true;
  } else if (effectiveLocality !== null) {
    nextFm['locality'] = effectiveLocality;
  }
  if (existingPolicy.interactionMode !== null) {
    nextFm['interaction_mode'] = existingPolicy.interactionMode;
  }

  let workingBody = body.trim() ? body.replace(/\r\n/g, '\n') : '# Your Practice\n';

  const sectionHeaderRe = /^##\s+Standard Positions(?:\s*&\s*Deal-Breakers)?\s*$/im;
  const headerMatch = sectionHeaderRe.exec(workingBody);

  let beforeSection = '';
  let sectionHeader = '## Standard Positions & Deal-Breakers';
  let sectionBody = '';
  let afterSection = '';

  if (headerMatch) {
    const startIdx = headerMatch.index;
    const headerEnd = startIdx + headerMatch[0].length;
    beforeSection = workingBody.slice(0, startIdx);
    sectionHeader = headerMatch[0].trim();
    const rest = workingBody.slice(headerEnd);
    const nextH2 = /\n##\s+/.exec(rest);
    if (nextH2) {
      sectionBody = rest.slice(0, nextH2.index);
      afterSection = rest.slice(nextH2.index);
    } else {
      sectionBody = rest;
      afterSection = '';
    }
  } else {
    // Insert cleanly before `## Drafting Voice` if present, otherwise at end
    const voiceMatch = /\n##\s+Drafting Voice\b/i.exec(workingBody);
    if (voiceMatch) {
      beforeSection = `${workingBody.slice(0, voiceMatch.index).trimEnd()}\n\n`;
      afterSection = workingBody.slice(voiceMatch.index);
    } else {
      beforeSection = `${workingBody.trimEnd()}\n\n`;
      afterSection = '';
    }
  }

  let updatedSection = sectionBody.trim();
  const blocksToAppend: string[] = [];

  for (const cand of opts.candidates) {
    const block = formatCandidateMarkdownBlock(cand);
    let replaced = false;

    if (cand.action === 'update_existing') {
      const targetHeading = (cand.existingHeading || cand.title).trim();
      const escaped = escapeRegExp(targetHeading);

      // 1. Try matching an existing `### <Heading>` subsection
      const subRe = new RegExp(`(^|\\n)###\\s+${escaped}\\s*\\n[\\s\\S]*?(?=\\n###\\s+|$)`, 'i');
      if (subRe.test(updatedSection)) {
        updatedSection = updatedSection.replace(subRe, (_m, lead: string) => `${lead}${block}`);
        replaced = true;
      } else {
        // 2. Try matching a single-line bullet `- **<Heading>:** ...`, `- **<Heading>**: ...`, or `- <Heading>: ...`
        const bulletRe = new RegExp(`(^|\\n)-\\s+(?:\\*\\*)?${escaped}(?::\\*\\*|\\*\\*:|:)[^\\n]*`, 'i');
        if (bulletRe.test(updatedSection)) {
          updatedSection = updatedSection.replace(bulletRe, (_m, lead: string) => `${lead}${block}`);
          replaced = true;
        }
      }
    }

    if (!replaced) {
      blocksToAppend.push(block);
    }
  }

  const combinedSectionParts = [updatedSection, ...blocksToAppend].filter(p => p.trim().length > 0);
  const assembledBody =
    `${beforeSection}${sectionHeader}\n\n${combinedSectionParts.join('\n\n')}` +
    (afterSection ? `\n${afterSection.startsWith('\n') ? afterSection : `\n${afterSection}`}` : '');

  let finalBody = assembledBody;
  if (opts.draftingVoiceNote?.trim() && !/##\s+Drafting Voice\b/i.test(finalBody)) {
    finalBody = `${finalBody.trimEnd()}\n\n## Drafting Voice\n\n${opts.draftingVoiceNote.trim()}\n`;
  }

  return serializeWithFrontmatter(nextFm, finalBody);
}

/**
 * Builds or merges into a standalone `practice/library/<slug>.md` playbook document (F5).
 * Preserves existing frontmatter, keeps the strictest locality (`stays_local: true` / `locality`),
 * preserves existing sections, and updates matching headings or appends new blocks cleanly.
 */
export function buildPlaybookLibraryMarkdown(opts: {
  title: string;
  candidates: PlaybookEditableCandidate[];
  staysLocal: boolean;
  existingMarkdown?: string;
  minLocality?: MatterLocality;
}): string {
  const hasExisting = Boolean(opts.existingMarkdown?.trim());
  const { frontmatter, body } = hasExisting
    ? parseFrontmatter(opts.existingMarkdown!)
    : { frontmatter: {} as Record<string, unknown>, body: '' };

  const existingPolicy = hasExisting
    ? parseDocumentPrivacyPolicy(opts.existingMarkdown!)
    : { locality: null, interactionMode: null, warnings: [] };
  const existingLoc: MatterLocality = existingPolicy.locality ?? 'standard';
  const requestedLoc: MatterLocality = opts.staysLocal
    ? 'local_only'
    : (opts.minLocality ?? 'standard');
  const finalLoc = stricterLocality(existingLoc, requestedLoc);

  const nextFm: Record<string, unknown> = withoutPolicyKeys(
    frontmatter,
    'locality',
    'stays_local',
    'interaction_mode',
  );
  if (finalLoc === 'local_only') {
    nextFm['locality'] = 'local_only';
    nextFm['stays_local'] = true;
  } else if (finalLoc === 'enterprise_only') {
    nextFm['locality'] = 'enterprise_only';
  } else if (hasExisting && existingPolicy.locality === 'standard') {
    nextFm['locality'] = 'standard';
  }
  if (existingPolicy.interactionMode !== null) {
    nextFm['interaction_mode'] = existingPolicy.interactionMode;
  }

  if (!hasExisting) {
    const blocks = opts.candidates.map(formatCandidateMarkdownBlock).join('\n\n');
    const newBody = `# ${opts.title.trim()}\n\n${blocks}\n`;
    return serializeWithFrontmatter(nextFm, newBody);
  }

  let updatedBody = body.replace(/\r\n/g, '\n').trim();
  const blocksToAppend: string[] = [];

  for (const cand of opts.candidates) {
    const block = formatCandidateMarkdownBlock(cand);
    let replaced = false;
    if (cand.action === 'update_existing') {
      const targetHeading = (cand.existingHeading || cand.title).trim();
      const escaped = escapeRegExp(targetHeading);
      const subRe = new RegExp(`(^|\\n)###\\s+${escaped}\\s*\\n[\\s\\S]*?(?=\\n###\\s+|\\n##\\s+|$)`, 'i');
      if (subRe.test(updatedBody)) {
        updatedBody = updatedBody.replace(subRe, (_m, lead: string) => `${lead}${block}`);
        replaced = true;
      } else {
        const bulletRe = new RegExp(`(^|\\n)-\\s+(?:\\*\\*)?${escaped}(?::\\*\\*|\\*\\*:|:)[^\\n]*`, 'i');
        if (bulletRe.test(updatedBody)) {
          updatedBody = updatedBody.replace(bulletRe, (_m, lead: string) => `${lead}${block}`);
          replaced = true;
        }
      }
    }
    if (!replaced) {
      blocksToAppend.push(block);
    }
  }

  const parts = [updatedBody, ...blocksToAppend].filter(p => p.trim().length > 0);
  return serializeWithFrontmatter(nextFm, `${parts.join('\n\n')}\n`);
}

// ── Golden Benchmark Synthesis ──────────────────────────────────────────────

function extractCueTerms(text: string): string[] {
  const hits =
    text.match(
      /(\d+-?(?:month|year|day|hour)s?|\d+x|\$[\d,]+|\b(?:Delaware|California|New York|Texas|supercap|indemnif\w+|residual\w*|survival|subprocessor|non-solicitation|breach|trade secrets?)\b)/gi,
    ) ?? [];
  return [...new Set(hits.map(h => h.trim()).filter(Boolean))].slice(0, 5);
}

export function synthesizePlaybookEvalCases(opts: {
  candidates: PlaybookEditableCandidate[];
  locality: MatterLocality;
  sourceMatterIds: string[];
}): EvalCase[] {
  const out: EvalCase[] = [];
  for (const c of opts.candidates.slice(0, 3)) {
    const cues = extractCueTerms(`${c.green} ${c.yellow} ${c.red} ${c.preferredClause ?? ''}`);
    if (cues.length === 0) continue;
    out.push({
      id: `playbook-${c.topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)}-${randomUUID().slice(0, 6)}`,
      title: `Playbook Standard — ${c.title}`.slice(0, 100),
      task: 'review',
      source: 'custom',
      sourceLabel: 'Imported from Past Redlines',
      sourceMatterIds: opts.sourceMatterIds,
      locality: opts.locality,
      prompt: `Review a counterparty draft clause on "${c.title}" against Your Practice standards. Classify as GREEN / YELLOW / RED and propose surgical fallback or redline language.`,
      contextDocument: `Counterparty draft conflicts with our standard (${c.red.slice(0, 260)}).`,
      checks: [
        {
          id: 'aligns-playbook-terms',
          label: `Applies imported playbook standard (${cues.slice(0, 3).join(', ')})`,
          kind: 'any_of_terms',
          terms: cues,
          weight: 2.5,
        },
        {
          id: 'structured-triage',
          label: 'Provides GREEN/YELLOW/RED triage and concrete fallback guidance',
          kind: 'structured_output',
          terms: ['green', 'yellow', 'red', 'fallback', 'escalate', 'revise', 'propose'],
          weight: 1.5,
        },
      ],
      enabled: true,
    });
  }
  return out;
}

// ── Native Review Slip Creation (Zero Direct Writes) ────────────────────────

export async function createPlaybookImportSlip(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  sessionId: string;
  candidates: PlaybookEditableCandidate[];
  localityResolution: PlaybookLocalityResolution;
  acknowledgeLeakWarnings?: boolean;
  targetMode?: 'practice' | 'library';
  librarySlug?: string;
  saveToBenchmarks?: boolean;
  includeDraftingVoiceNote?: boolean;
  draftingVoiceNote?: string;
  workspaceLocality?: MatterLocality;
}): Promise<{
  approval: ApprovalRequest;
  session: PlaybookImportSessionView;
  benchmarksAdded: number;
  currentContent: string;
}> {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const session = loadSession(opts.workspace, opts.sessionId);

  if (opts.candidates.length === 0) {
    throw new Error('Select at least one candidate position to create a Review Slip.');
  }

  const loc = computeEffectiveSessionLocality(opts.workspace, opts.db, session, wsLocality);

  const effectiveVoiceNote = opts.includeDraftingVoiceNote
    ? (opts.draftingVoiceNote ?? session.draftingVoiceNote)?.trim() || undefined
    : undefined;

  // C2 Privacy Downgrade Gate
  if (loc.requiresLocalityDecision) {
    if (
      opts.localityResolution !== 'upgrade_practice_local_only' &&
      opts.localityResolution !== 'confirm_anonymized'
    ) {
      throw new PrivacyViolationError(
        `Past redlines are "${loc.effectiveLocality}" while Your Practice is "${loc.practiceLocality}". Choose either to mark the target Practice file as Local Only (stays_local: true) or explicitly confirm the generalized positions are anonymized.`,
      );
    }
  }

  // Deterministic leak check on submitted edited candidates AND draftingVoiceNote (F2) when keeping standard Practice
  if (loc.requiresLocalityDecision && opts.localityResolution === 'confirm_anonymized' && !opts.acknowledgeLeakWarnings) {
    const sensitive = collectSensitiveTerms(session);
    const leaks = opts.candidates.flatMap(c =>
      scanTextForLeaks(
        [c.title, c.green, c.yellow, c.red, c.preferredClause ?? '', c.conflictNote ?? ''].join('\n'),
        sensitive,
      ).map(w => `${c.title}: ${w}`),
    );
    if (effectiveVoiceNote) {
      for (const w of scanTextForLeaks(effectiveVoiceNote, sensitive)) {
        leaks.push(`Drafting Voice Note: ${w}`);
      }
    }
    if (leaks.length > 0) {
      throw new PrivacyViolationError(
        `Potential source identifiers detected in generalized rules (${leaks[0]}). Edit them out or explicitly acknowledge before creating a standard Review Slip.`,
      );
    }
  }

  const upgradeTargetToLocalOnly =
    loc.requiresLocalityDecision && opts.localityResolution === 'upgrade_practice_local_only';

  let targetPath = 'practice/practice.md';
  let currentContent = '';
  let proposedContent = '';
  let expectedVersion: string | null = null;
  let markedLocalOnly = false;

  if (opts.targetMode === 'library') {
    const rawSlug = (opts.librarySlug || session.config.agreementFocus || 'imported-playbook')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'imported-playbook';
    targetPath = `practice/library/${rawSlug}.md`;
    currentContent = opts.workspace.exists(targetPath) ? opts.workspace.readText(targetPath) : '';
    expectedVersion = opts.workspace.version(targetPath);
    const markLibraryLocal =
      upgradeTargetToLocalOnly ||
      (loc.effectiveLocality === 'local_only' && opts.localityResolution !== 'confirm_anonymized');
    const existingLibraryLoc = currentContent
      ? (parseDocLocalityFromFrontmatter(currentContent) ?? 'standard')
      : 'standard';
    markedLocalOnly = markLibraryLocal || existingLibraryLoc === 'local_only';
    proposedContent = buildPlaybookLibraryMarkdown({
      title: `Playbook — ${session.config.agreementFocus || 'Imported Positions'}`,
      candidates: opts.candidates,
      staysLocal: markLibraryLocal,
      existingMarkdown: currentContent,
      minLocality:
        opts.localityResolution === 'confirm_anonymized' ? 'standard' : loc.effectiveLocality,
    });
  } else {
    currentContent = opts.workspace.exists('practice/practice.md')
      ? opts.workspace.readText('practice/practice.md')
      : '# Your Practice\n';
    expectedVersion = opts.workspace.version('practice/practice.md');
    markedLocalOnly = upgradeTargetToLocalOnly;
    proposedContent = mergePositionsIntoPracticeMarkdown({
      existingMarkdown: currentContent,
      candidates: opts.candidates,
      upgradePracticeToLocalOnly: upgradeTargetToLocalOnly,
      draftingVoiceNote: effectiveVoiceNote,
    });
  }

  // Reuse or create a Practice thread (matterId: null) for the Review Slip
  const existingPracticeThread = opts.db
    .listThreads()
    .find(t => t.matterId === null && t.title === 'Playbook Import from Past Redlines');
  const threadId =
    existingPracticeThread?.id ??
    opts.db.createThread({ title: 'Playbook Import from Past Redlines' }).id;

  const rationaleParts = [
    `Import ${opts.candidates.length} Green/Yellow/Red playbook position${opts.candidates.length === 1 ? '' : 's'} extracted from ${session.files.length} past redlined Word document${session.files.length === 1 ? '' : 's'} into ${targetPath}.`,
  ];
  if (upgradeTargetToLocalOnly || (opts.targetMode === 'library' && markedLocalOnly)) {
    rationaleParts.push(`Marks ${targetPath} as Local Only (stays_local: true) to match source privacy.`);
  } else if (loc.requiresLocalityDecision && opts.localityResolution === 'confirm_anonymized') {
    rationaleParts.push(`Lawyer attested positions are generalized & anonymized for standard Practice (${targetPath}).`);
  }

  const approval = opts.db.createApproval({
    threadId,
    kind: 'practice_update',
    targetPath,
    rationale: rationaleParts.join(' '),
    proposedContent,
    expectedVersion,
  });

  let benchmarksAdded = 0;
  if (opts.saveToBenchmarks) {
    const evalCases = synthesizePlaybookEvalCases({
      candidates: opts.candidates,
      locality: loc.effectiveLocality,
      sourceMatterIds: loc.sourceMatterIds,
    });
    for (const evalCase of evalCases) {
      await addCustomEvalCase({
        workspace: opts.workspace,
        db: opts.db,
        workspaceLocality: wsLocality,
        evalCase,
      });
      benchmarksAdded += 1;
    }
  }

  session.status = 'slip_created';
  session.approvalId = approval.id;
  saveSession(opts.workspace, session);

  return {
    approval,
    session: toSessionView(opts.workspace, opts.db, session, wsLocality),
    benchmarksAdded,
    currentContent,
  };
}
