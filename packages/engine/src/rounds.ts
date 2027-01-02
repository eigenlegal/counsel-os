import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { EvalCase, EvalSuite, type MatterLocality } from '@counsel-os/contracts';
import {
  analyzeRedlineRestraint,
  diffRounds,
  norm,
  openDocx,
  paragraphViews,
  scanDocxBrackets,
  type RestraintReport,
  type RoundsResult,
} from '@counsel-os/documents';
import {
  foldSegment,
  sha256Bytes,
  type ApprovalSourceContext,
  type StateDb,
  type WorkspaceStore,
} from '@counsel-os/storage';
import { resolveCaseSources, type CaseSources } from './case-sources';
import { EVAL_SUITE_PATH, generateEvalSuite, loadEvalSuite, resolvePracticeLocality } from './evals';
import { resolveMatterPolicyLive, resolveSourcePathLocality } from './locality';

export type RoundDocRole =
  | 'original'
  | 'our_redline'
  | 'counterparty_return'
  | 'clean_execution'
  | 'draft';

export interface MatterRoundDoc {
  path: string;
  name: string;
  role: RoundDocRole;
  mtimeMs: number;
  size: number;
  sha256: string;
  bracketCount: number;
  editedInWord: boolean;
}

export interface ConvergenceSummary {
  status: 'converging' | 'mixed' | 'diverging' | 'initial';
  headline: string;
  oursPath: string;
  theirsPath: string;
  basePath: string | null;
  accepted: number;
  reverted: number;
  modified: number;
  newInserts: number;
  unmatched: number;
  findings: Array<{
    classification: string;
    section: string;
    detail: string;
    ourText: string;
    theirRevised: string;
    authors: string[];
  }>;
}

export interface MatterRoundsReport {
  matterId: string;
  roundCount: number;
  docs: MatterRoundDoc[];
  /** Locked recommended base for any new redline (latest counterparty return or original). */
  recommendedBasePath: string | null;
  latestOurRedlinePath: string | null;
  totalOpenBrackets: number;
  editedInWordPaths: string[];
  convergence: ConvergenceSummary | null;
}

export interface DraftSnapshotEntry {
  path: string;
  matterId: string;
  basePath: string | null;
  /** Thread whose tool call created this redline, when generated inside a chat turn. */
  threadId?: string | null;
  originalSha256: string;
  /** Last Word-edited hash that the lawyer explicitly dismissed (preserves originalSha256 baseline — M2). */
  dismissedSha256?: string | null;
  snapshotFile: string;
  createdAt: string;
}

interface SnapshotManifest {
  version: 1;
  entries: Record<string, DraftSnapshotEntry>;
}

const LOCALITY_RANK: Readonly<Record<MatterLocality, number>> = {
  standard: 0,
  enterprise_only: 1,
  local_only: 2,
};

function stricterLocality(a: MatterLocality, b: MatterLocality): MatterLocality {
  return LOCALITY_RANK[a] >= LOCALITY_RANK[b] ? a : b;
}

/**
 * Validates that `rawMatterId` is strictly a single safe matter folder segment
 * (rejecting `.`, `..`, slashes, backslashes, or traversal paths — C1).
 */
export function assertCanonicalMatterId(workspace: WorkspaceStore, rawMatterId: string): string {
  const trimmed = rawMatterId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\0]/.test(trimmed)) {
    throw new Error(`Invalid matterId: "${rawMatterId}" must be a single matter identifier.`);
  }
  const { normalized } = workspace.resolveSafe(`matters/${trimmed}`);
  const parts = normalized.split('/');
  if (parts.length !== 2 || parts[0] !== 'matters' || !parts[1] || parts[1] === '.' || parts[1] === '..') {
    throw new Error(`Invalid matterId: "${rawMatterId}" does not resolve to a single matter directory.`);
  }
  return parts[1];
}

function snapshotsDir(workspace: WorkspaceStore): string {
  return join(workspace.root, '.counsel', 'snapshots');
}

function manifestPath(workspace: WorkspaceStore): string {
  return join(snapshotsDir(workspace), 'index.json');
}

function loadSnapshotManifest(workspace: WorkspaceStore): SnapshotManifest {
  const mp = manifestPath(workspace);
  if (!existsSync(mp)) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(mp, 'utf8')) as SnapshotManifest;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    /* ignore corrupt manifest */
  }
  return { version: 1, entries: {} };
}

function saveSnapshotManifest(workspace: WorkspaceStore, manifest: SnapshotManifest): void {
  const dir = snapshotsDir(workspace);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = manifestPath(workspace);
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  renameSync(tmp, target);
}

/**
 * Stores an immutable pre-edit copy of a Counsel OS-generated `.docx` redline inside
 * `.counsel/snapshots/` (mode 0600, invisible to workspace tools/search) so that if the
 * lawyer opens it in Microsoft Word, tweaks it, and presses Cmd+S, we can diff
 * `(AI Draft -> Lawyer Final)` automatically with zero extra files in their folder.
 */
export function recordGeneratedRedlineSnapshot(
  workspace: WorkspaceStore,
  relPath: string,
  bytes: Uint8Array,
  opts: { matterId: string; basePath?: string | null; threadId?: string | null },
): DraftSnapshotEntry {
  const { normalized } = workspace.resolveSafe(relPath);
  const sha = sha256Bytes(bytes);
  const dir = snapshotsDir(workspace);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const snapshotFile = `${sha.slice(0, 24)}.docx`;
  const absSnap = join(dir, snapshotFile);
  if (!existsSync(absSnap)) {
    writeFileSync(absSnap, bytes, { mode: 0o600 });
  }
  const normalizedBasePath = opts.basePath ? workspace.resolveSafe(opts.basePath).normalized : null;
  const normalizedThreadId = opts.threadId?.trim() || null;
  const entry: DraftSnapshotEntry = {
    path: normalized,
    matterId: opts.matterId,
    basePath: normalizedBasePath,
    ...(normalizedThreadId ? { threadId: normalizedThreadId } : {}),
    originalSha256: sha,
    dismissedSha256: null,
    snapshotFile,
    createdAt: new Date().toISOString(),
  };
  const manifest = loadSnapshotManifest(workspace);
  manifest.entries[normalized] = entry;
  saveSnapshotManifest(workspace, manifest);
  return entry;
}

export function getRedlineSnapshot(
  workspace: WorkspaceStore,
  relPath: string,
): { entry: DraftSnapshotEntry; bytes: Uint8Array } | null {
  const { normalized } = workspace.resolveSafe(relPath);
  const manifest = loadSnapshotManifest(workspace);
  const entry = manifest.entries[normalized];
  if (!entry) return null;
  const absSnap = join(snapshotsDir(workspace), entry.snapshotFile);
  if (!existsSync(absSnap)) return null;
  return { entry, bytes: new Uint8Array(readFileSync(absSnap)) };
}

/**
 * Dismisses the Word-edit notification for the current file hash WITHOUT destroying
 * the original pre-edit snapshot baseline (M2). If the lawyer makes further edits in Word,
 * the hash changes again and the banner re-appears.
 */
export function dismissWordEditBanner(workspace: WorkspaceStore, relPath: string): void {
  const { normalized } = workspace.resolveSafe(relPath);
  if (!workspace.exists(normalized)) return;
  const manifest = loadSnapshotManifest(workspace);
  const entry = manifest.entries[normalized];
  if (!entry) return;
  entry.dismissedSha256 = sha256Bytes(workspace.readBytes(normalized));
  saveSnapshotManifest(workspace, manifest);
}

/** Updates a snapshot's baseline hash ONLY after a learned edit is explicitly approved or committed. */
export function acknowledgeWordEditSnapshot(workspace: WorkspaceStore, relPath: string): void {
  const { normalized } = workspace.resolveSafe(relPath);
  if (!workspace.exists(normalized)) return;
  const manifest = loadSnapshotManifest(workspace);
  const entry = manifest.entries[normalized];
  if (!entry) return;
  const bytes = workspace.readBytes(normalized);
  recordGeneratedRedlineSnapshot(workspace, normalized, bytes, {
    matterId: entry.matterId,
    basePath: entry.basePath,
    ...(entry.threadId ? { threadId: entry.threadId } : {}),
  });
}

export interface DetectedWordEdit {
  path: string;
  matterId: string;
  basePath: string | null;
  originalSha256: string;
  currentSha256: string;
}

/** Checks tracked Counsel OS redlines in a matter (or whole workspace) for in-place Word edits. */
export function detectWordEdits(workspace: WorkspaceStore, matterId?: string): DetectedWordEdit[] {
  const manifest = loadSnapshotManifest(workspace);
  const out: DetectedWordEdit[] = [];
  for (const entry of Object.values(manifest.entries)) {
    if (matterId && foldSegment(entry.matterId) !== foldSegment(matterId)) continue;
    if (!workspace.exists(entry.path)) continue;
    try {
      const curSha = sha256Bytes(workspace.readBytes(entry.path));
      if (curSha !== entry.originalSha256 && curSha !== entry.dismissedSha256) {
        out.push({
          path: entry.path,
          matterId: entry.matterId,
          basePath: entry.basePath,
          originalSha256: entry.originalSha256,
          currentSha256: curSha,
        });
      }
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

/**
 * Provenance-first role classification (H2, M4):
 * 1. Snapshot manifest match -> `our_redline` (authoritative provenance!).
 * 2. Referenced as `basePath` of one of our redlines -> `original` (or `counterparty_return` if a later round).
 * 3. Inside `originals/` (where all user uploads land!) -> NEVER `our_redline` or `clean_execution`
 *    merely because a counterparty named their file `MSA (JW REDLINE) SWA Legal.docx` or `MSA v2 - Final.docx`!
 *    First uploaded file before our redline is `original`; any subsequent upload is `counterparty_return`.
 * 4. Outside `originals/` -> filename heuristics (`-redline-` / `-compare-` vs `clean`/`execution` vs `draft`).
 */
function classifyRoundRole(opts: {
  relPath: string;
  isTrackedOurRedline: boolean;
  isKnownBaseOfFirstRedline: boolean;
  indexAmongOriginals: number;
  hasPriorRedline: boolean;
}): RoundDocRole {
  if (opts.isTrackedOurRedline) return 'our_redline';
  const lower = opts.relPath.toLowerCase();
  const base = basename(lower);
  const inOriginals = lower.includes('/originals/');

  if (inOriginals) {
    if (opts.isKnownBaseOfFirstRedline && opts.indexAmongOriginals === 0) return 'original';
    if (opts.indexAmongOriginals === 0 && !opts.hasPriorRedline) return 'original';
    return 'counterparty_return';
  }

  const isRedlineName = /-redline-|-compare-|redline-demo/i.test(base);
  const isCleanExecution = !isRedlineName && /\b(clean|execution|executed|signed|final)\b/i.test(base);
  if (isCleanExecution) return 'clean_execution';
  if (isRedlineName) return 'our_redline';
  if (/\b(return|counterparty|cp|opposing|their)\b/i.test(base)) return 'counterparty_return';
  if (lower.includes('/drafts/')) return 'draft';
  return opts.hasPriorRedline ? 'counterparty_return' : 'original';
}

function summarizeConvergence(
  oursPath: string,
  theirsPath: string,
  basePath: string | null,
  diff: RoundsResult,
): ConvergenceSummary {
  const { accepted, reverted, modified, new: newInserts, unmatched_change: unmatched } = diff.summary;
  const pushback = reverted + newInserts + unmatched;

  // H3: Strictly require positive acceptance (or 0 differences) for 'converging';
  // 0 accepted with modified/reverted/new changes is 'diverging', never green 'converging'!
  let status: ConvergenceSummary['status'];
  if (diff.summary.findings === 0) {
    status = 'converging';
  } else if (accepted > 0 && reverted === 0 && newInserts === 0 && unmatched === 0 && modified <= accepted) {
    status = 'converging';
  } else if (pushback > accepted || (accepted === 0 && diff.summary.findings > 0)) {
    status = 'diverging';
  } else {
    status = 'mixed';
  }

  const label = status === 'converging' ? 'Converging' : status === 'diverging' ? 'Diverging' : 'Mixed';
  const parts: string[] = [];
  if (accepted > 0) parts.push(`${accepted} accepted`);
  if (modified > 0) parts.push(`${modified} modified`);
  if (reverted > 0) parts.push(`${reverted} reverted`);
  if (newInserts > 0) parts.push(`${newInserts} new`);
  if (unmatched > 0) parts.push(`${unmatched} unmatched`);
  const headline =
    parts.length > 0
      ? `${label}: ${parts.join(' · ')}`
      : `${label}: all edits accepted unchanged`;

  return {
    status,
    headline,
    oursPath,
    theirsPath,
    basePath,
    accepted,
    reverted,
    modified,
    newInserts,
    unmatched,
    findings: diff.findings.slice(0, 25).map(f => ({
      classification: f.classification,
      section: f.section_context,
      detail: f.detail,
      ourText: f.our_text.slice(0, 260),
      theirRevised: f.their_revised.slice(0, 260),
      authors: f.authors,
    })),
  };
}

// LRU cache for analyzeMatterRounds keyed by workspace root + matterId + file fingerprint (M5)
const roundsCache = new Map<string, { fingerprint: string; report: MatterRoundsReport }>();
const MAX_ROUNDS_CACHE = 40;

/**
 * Analyzes all `.docx` files inside a matter to build an ordered Round Timeline,
 * lock the recommended base version for new redlines, scan open `[brackets]`,
 * detect in-place Word edits, and compute 3-way convergence via `diffRounds`.
 *
 * Strictly validates `matterId` as a single canonical segment (C1) and caches
 * results by file-set fingerprint to avoid blocking the daemon on large docs (M5).
 */
export function analyzeMatterRounds(workspace: WorkspaceStore, rawMatterId: string): MatterRoundsReport {
  const matterId = assertCanonicalMatterId(workspace, rawMatterId);
  const matterDir = `matters/${matterId}`;
  if (!workspace.exists(matterDir)) {
    return {
      matterId,
      roundCount: 0,
      docs: [],
      recommendedBasePath: null,
      latestOurRedlinePath: null,
      totalOpenBrackets: 0,
      editedInWordPaths: [],
      convergence: null,
    };
  }

  const allFiles = workspace
    .walkFiles(matterDir)
    .filter(e => e.kind === 'file' && e.path.toLowerCase().endsWith('.docx'));

  const mp = manifestPath(workspace);
  const manifestMtime = existsSync(mp) ? statSync(mp).mtimeMs : 0;
  const cacheKey = `${workspace.root}::${foldSegment(matterId)}`;
  const fingerprint =
    `${manifestMtime}|` +
    allFiles
      .map(f => `${f.path}:${f.size}:${f.mtimeMs}`)
      .sort()
      .join('|');

  const hit = roundsCache.get(cacheKey);
  if (hit && hit.fingerprint === fingerprint) {
    return hit.report;
  }

  const manifest = loadSnapshotManifest(workspace);
  const knownBasePaths = new Set<string>(
    Object.values(manifest.entries)
      .filter(e => foldSegment(e.matterId) === foldSegment(matterId) && e.basePath)
      .map(e => e.basePath!),
  );

  // Sort chronologically while ensuring any recorded `basePath` precedes the redline derived from it (M4)
  const orderedFiles = [...allFiles].sort((a, b) => {
    const aSnap = manifest.entries[a.path];
    const bSnap = manifest.entries[b.path];
    if (aSnap?.basePath === b.path) return 1;
    if (bSnap?.basePath === a.path) return -1;
    const aTime = aSnap ? Math.min(a.mtimeMs, Date.parse(aSnap.createdAt) || a.mtimeMs) : a.mtimeMs;
    const bTime = bSnap ? Math.min(b.mtimeMs, Date.parse(bSnap.createdAt) || b.mtimeMs) : b.mtimeMs;
    return aTime - bTime || a.path.localeCompare(b.path);
  });

  const docs: MatterRoundDoc[] = [];
  const loadedPkgs = new Map<string, ReturnType<typeof openDocx>>();
  let originalsSeen = 0;
  let sawOurRedline = false;

  for (const file of orderedFiles) {
    try {
      const bytes = workspace.readBytes(file.path);
      const sha = sha256Bytes(bytes);
      const pkg = openDocx(bytes);
      loadedPkgs.set(file.path, pkg);
      const brackets = scanDocxBrackets(pkg, file.path);
      const isOrigDir = file.path.toLowerCase().includes('/originals/');
      const snap = manifest.entries[file.path];
      const role = classifyRoundRole({
        relPath: file.path,
        isTrackedOurRedline: Boolean(snap),
        isKnownBaseOfFirstRedline: knownBasePaths.has(file.path),
        indexAmongOriginals: isOrigDir ? originalsSeen : 1,
        hasPriorRedline: sawOurRedline,
      });
      if (isOrigDir) originalsSeen += 1;
      if (role === 'our_redline') sawOurRedline = true;

      const editedInWord = Boolean(snap && snap.originalSha256 !== sha && snap.dismissedSha256 !== sha);

      docs.push({
        path: file.path,
        name: basename(file.path),
        role,
        mtimeMs: file.mtimeMs,
        size: file.size,
        sha256: sha,
        bracketCount: brackets.count,
        editedInWord,
      });
    } catch {
      /* skip corrupt/non-docx file cleanly */
    }
  }

  const latestCounterparty = [...docs].reverse().find(d => d.role === 'counterparty_return') ?? null;
  const latestOriginal = [...docs].reverse().find(d => d.role === 'original') ?? null;
  const latestOurRedline = [...docs].reverse().find(d => d.role === 'our_redline') ?? null;
  const recommendedBasePath = latestCounterparty?.path ?? latestOriginal?.path ?? docs[docs.length - 1]?.path ?? null;

  // Compute 3-way convergence when we have an `our_redline` followed by a `counterparty_return`
  let convergence: ConvergenceSummary | null = null;
  if (latestCounterparty && latestOurRedline) {
    const ourIdx = docs.findIndex(d => d.path === latestOurRedline.path);
    const theirIdx = docs.findIndex(d => d.path === latestCounterparty.path);
    if (theirIdx > ourIdx) {
      const snapBase = manifest.entries[latestOurRedline.path]?.basePath ?? null;
      const baseDoc =
        (snapBase ? docs.find(d => d.path === snapBase) : null) ??
        [...docs.slice(0, ourIdx)].reverse().find(d => d.role === 'original' || d.role === 'counterparty_return') ??
        null;
      const oursPkg = loadedPkgs.get(latestOurRedline.path)!;
      const theirsPkg = loadedPkgs.get(latestCounterparty.path)!;

      // H1: If counterparty returned identical accepted text to our redline (including our own untouched tracked changes),
      // do not let diffRounds misclassify retained edits as REVERTED!
      const oursAccepted = paragraphViews(oursPkg).map(v => norm(v.revised));
      const theirsAccepted = paragraphViews(theirsPkg).map(v => norm(v.revised));
      const identicalAccepted =
        oursAccepted.length === theirsAccepted.length &&
        oursAccepted.every((line, idx) => line === theirsAccepted[idx]);

      if (identicalAccepted) {
        const ourChangedCount = paragraphViews(oursPkg).filter(v => v.changed).length;
        convergence = {
          status: 'converging',
          headline:
            ourChangedCount > 0
              ? `Converging: ${ourChangedCount} accepted`
              : 'Converging: all edits accepted unchanged',
          oursPath: latestOurRedline.path,
          theirsPath: latestCounterparty.path,
          basePath: baseDoc?.path ?? null,
          accepted: ourChangedCount,
          reverted: 0,
          modified: 0,
          newInserts: 0,
          unmatched: 0,
          findings: [],
        };
      } else {
        const basePkg = baseDoc ? loadedPkgs.get(baseDoc.path) ?? null : null;
        const diff = diffRounds({
          ours: oursPkg,
          theirs: theirsPkg,
          base: basePkg,
          names: {
            ours: latestOurRedline.name,
            theirs: latestCounterparty.name,
            base: baseDoc?.name ?? null,
          },
        });
        convergence = summarizeConvergence(latestOurRedline.path, latestCounterparty.path, baseDoc?.path ?? null, diff);
      }
    }
  }

  const activeDoc = latestCounterparty ?? latestOurRedline ?? latestOriginal ?? docs[docs.length - 1];
  const totalOpenBrackets = activeDoc?.bracketCount ?? 0;

  const report: MatterRoundsReport = {
    matterId,
    roundCount: docs.length,
    docs,
    recommendedBasePath,
    latestOurRedlinePath: latestOurRedline?.path ?? null,
    totalOpenBrackets,
    editedInWordPaths: docs.filter(d => d.editedInWord).map(d => d.path),
    convergence,
  };

  if (roundsCache.size >= MAX_ROUNDS_CACHE) {
    const firstKey = roundsCache.keys().next().value;
    if (firstKey) roundsCache.delete(firstKey);
  }
  roundsCache.set(cacheKey, { fingerprint, report });
  return report;
}

export interface LawyerOverrideItem {
  classification: 'MODIFIED' | 'REVERTED' | 'NEW' | 'DELETED';
  section: string;
  aiProposed: string;
  lawyerFinal: string;
  detail: string;
}

export interface SentDocLearningReport {
  matterId: string;
  sourceMatterIds: string[];
  sourcePaths?: string[];
  snapshotThreadId?: string | null;
  /** All thread IDs along the redline snapshot ancestry chain (leaf first, deduplicated). */
  snapshotThreadIds?: string[];
  locality: MatterLocality;
  /**
   * Fail-closed locality for benchmark cases and Review Slip provenance derived from this report.
   * When the AI draft has no snapshot `threadId` (older snapshots, direct RPC redlines, or un-tracked `aiDraftPath`),
   * this is `'local_only'` so benchmark cases never leak untracked source matters, while `locality` /
   * `canProposePracticeUpdate` stays based on the known files.
   */
  benchmarkLocality: MatterLocality;
  /** False when the source matter is stricter than Practice (e.g. local_only -> standard practice.md) (C2). */
  canProposePracticeUpdate: boolean;
  practiceBlockedReason?: string;
  aiDraftLabel: string;
  lawyerFinalPath: string;
  basePath: string | null;
  overrideCount: number;
  overrides: LawyerOverrideItem[];
  practiceBulletSuggestion: string;
  goldenEvalCase: EvalCase | null;
  restraint: RestraintReport;
}

/** Builds the approval source context to persist on a Review Slip created from a Word edit report. */
export function sentDocApprovalSourceContext(report: SentDocLearningReport): ApprovalSourceContext {
  return {
    matterIds: report.sourceMatterIds,
    paths: [
      report.lawyerFinalPath,
      ...(report.basePath ? [report.basePath] : []),
      ...(report.sourcePaths ?? []),
    ],
    floor: report.benchmarkLocality,
  };
}

function extractDistinctiveTerms(text: string): string[] {
  const cleaned = text
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, ' ')
    .replace(/[^A-Za-z0-9$%'-]+/g, ' ')
    .trim();
  const stop = new Set([
    'the', 'and', 'for', 'that', 'with', 'from', 'this', 'shall', 'party', 'parties',
    'agreement', 'under', 'any', 'all', 'not', 'are', 'have', 'has', 'been', 'will',
    'such', 'other', 'section', 'thereof', 'herein', 'which', 'their', 'into', 'upon',
  ]);
  const words = cleaned.split(/\s+/).filter(w => w.length >= 4 && !stop.has(w.toLowerCase()));
  const prioritized = [
    ...words.filter(w => /[\d$%]/.test(w)),
    ...words.filter(w => !/[\d$%]/.test(w) && w.length >= 6),
    ...words,
  ];
  return [...new Set(prioritized.map(w => w.replace(/^['-]+|['-]+$/g, '')).filter(w => w.length >= 3))].slice(0, 5);
}

/**
 * Compares the **accepted (`revised`) text** of Counsel OS's AI-generated redline
 * against the **accepted (`revised`) text** of the lawyer's final edited `.docx` (H1),
 * so comparing an untouched redline with itself always yields 0 overrides.
 *
 * Security invariants enforced:
 * - C3: Derives matter IDs directly from EVERY input path (never trusts caller's `matterId`),
 *   computes strictest live locality across all sources, and records `sourceMatterIds` on the golden eval case.
 * - C2: Blocks proposing `practice.md` updates when the source locality is stricter than `practice.md`,
 *   and strips client names / matter titles from generic Practice suggestions.
 */
interface SnapshotChainInfo {
  threadIds: string[];
  paths: string[];
  matterIds: string[];
  /**
   * True when provenance along the redline chain is incomplete: starting doc has no snapshot,
   * any ancestor snapshot lacks a `threadId`, a cycle exists, or a `basePath` is invalid.
   */
  incomplete: boolean;
}

function findSnapshotEntry(manifest: SnapshotManifest, normalizedPath: string): DraftSnapshotEntry | null {
  const direct = manifest.entries[normalizedPath];
  if (direct) return direct;
  const folded = normalizedPath.normalize('NFKC').toLowerCase();
  for (const entry of Object.values(manifest.entries)) {
    if (entry.path.normalize('NFKC').toLowerCase() === folded) return entry;
  }
  return null;
}

/**
 * Walks a redline snapshot's `basePath` chain back to its root document (with a cycle guard),
 * collecting every ancestor snapshot's `threadId`, paths, and `matterId` (P1-K).
 * Any link missing a `threadId`, any cycle, or any unparseable `basePath` marks the chain
 * incomplete so downstream benchmark cases fail closed to `local_only`.
 */
function collectSnapshotChain(
  workspace: WorkspaceStore,
  manifest: SnapshotManifest,
  startPath: string,
  extraBasePath?: string | null,
): SnapshotChainInfo {
  const threadIds: string[] = [];
  const seenThreads = new Set<string>();
  const paths = new Set<string>();
  const matterIds = new Set<string>();
  const allVisited = new Set<string>();
  let incomplete = false;

  const walkFrom = (rawPath: string, requireEntry: boolean): void => {
    let curPath: string;
    try {
      curPath = workspace.resolveSafe(rawPath).normalized;
    } catch {
      incomplete = true;
      return;
    }
    paths.add(curPath);
    const chainVisited = new Set<string>();
    let isFirst = true;
    while (true) {
      const key = curPath.normalize('NFKC').toLowerCase();
      if (chainVisited.has(key)) {
        // Cycle in snapshot manifest -> fail closed.
        incomplete = true;
        return;
      }
      if (allVisited.has(key)) {
        return;
      }
      const entry = findSnapshotEntry(manifest, curPath);
      if (!entry) {
        if (isFirst && requireEntry) incomplete = true;
        return;
      }
      chainVisited.add(key);
      allVisited.add(key);
      isFirst = false;
      paths.add(entry.path);
      if (entry.matterId) {
        try {
          matterIds.add(assertCanonicalMatterId(workspace, entry.matterId));
        } catch {
          incomplete = true;
        }
      }
      const tid = entry.threadId?.trim() || '';
      if (!tid) {
        incomplete = true;
      } else if (!seenThreads.has(tid)) {
        seenThreads.add(tid);
        threadIds.push(tid);
      }
      if (!entry.basePath) return;
      try {
        curPath = workspace.resolveSafe(entry.basePath).normalized;
      } catch {
        incomplete = true;
        return;
      }
      paths.add(curPath);
    }
  };

  walkFrom(startPath, true);
  if (extraBasePath) {
    let normExtra: string | null = null;
    try {
      normExtra = workspace.resolveSafe(extraBasePath).normalized;
    } catch {
      incomplete = true;
    }
    if (normExtra) {
      paths.add(normExtra);
      const extraKey = normExtra.normalize('NFKC').toLowerCase();
      if (!allVisited.has(extraKey)) {
        walkFrom(normExtra, false);
      }
    }
  }

  return {
    threadIds,
    paths: [...paths],
    matterIds: [...matterIds],
    incomplete,
  };
}

/**
 * Lightweight provenance check for a saved redline judgment without re-parsing `.docx` bytes.
 * Walks the snapshot chain and resolves all contributing threads with fail-closed rules.
 */
export function resolveRedlineSnapshotSources(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  artifactPath: string;
  wsLocality: MatterLocality;
  matterIds?: readonly string[];
}): CaseSources {
  const { workspace, db, wsLocality } = opts;
  const manifest = loadSnapshotManifest(workspace);
  const chain = collectSnapshotChain(workspace, manifest, opts.artifactPath, null);
  const floor: MatterLocality =
    !chain.incomplete && chain.threadIds.length > 0 ? wsLocality : 'local_only';
  return resolveCaseSources({
    db,
    workspace,
    wsLocality,
    ...(chain.threadIds.length > 0 ? { threadIds: chain.threadIds } : { threadId: null }),
    requireThread: true,
    matterIds: [...chain.matterIds, ...(opts.matterIds ?? [])],
    paths: [opts.artifactPath, ...chain.paths],
    floor,
  });
}

export function analyzeSentDocDelta(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  matterId?: string;
  lawyerFinalPath: string;
  aiDraftPath?: string;
  basePath?: string | null;
  workspaceLocality?: MatterLocality;
  /** Longest paragraph text in each override. The default fits the review UI. */
  maxOverrideChars?: number;
}): SentDocLearningReport {
  const { workspace, db } = opts;
  const maxChars = opts.maxOverrideChars ?? 320;
  const wsLocality = opts.workspaceLocality ?? 'standard';

  const finalNorm = workspace.resolveSafe(opts.lawyerFinalPath).normalized;
  const aiNorm = opts.aiDraftPath ? workspace.resolveSafe(opts.aiDraftPath).normalized : undefined;

  let aiBytes: Uint8Array | null = null;
  let aiLabel = '';
  let resolvedBasePath: string | null = opts.basePath ? workspace.resolveSafe(opts.basePath).normalized : null;

  if (aiNorm) {
    aiBytes = workspace.readBytes(aiNorm);
    aiLabel = basename(aiNorm);
    const aiSnap = getRedlineSnapshot(workspace, aiNorm);
    if (aiSnap && !resolvedBasePath && aiSnap.entry.basePath) {
      resolvedBasePath = workspace.resolveSafe(aiSnap.entry.basePath).normalized;
    }
  } else {
    const snap = getRedlineSnapshot(workspace, finalNorm);
    if (snap) {
      aiBytes = snap.bytes;
      aiLabel = `${basename(finalNorm)} (AI draft snapshot)`;
      if (!resolvedBasePath && snap.entry.basePath) {
        resolvedBasePath = workspace.resolveSafe(snap.entry.basePath).normalized;
      }
    }
  }

  if (!aiBytes) {
    throw new Error(
      `No AI draft snapshot found for "${finalNorm}". Pass aiDraftPath explicitly to compare two documents.`,
    );
  }

  // P1-K: Walk the entire snapshot chain (redline -> ancestor redline -> ... -> original) so
  // chained redlines inherit every ancestor thread's source matters/files and fail closed on untracked links.
  const manifest = loadSnapshotManifest(workspace);
  const chain = collectSnapshotChain(workspace, manifest, aiNorm ?? finalNorm, resolvedBasePath);
  const snapshotThreadIds = chain.threadIds;
  const snapshotThreadId = snapshotThreadIds[0] ?? null;

  // C3: Derive source matter IDs from ALL involved file paths — never trust caller-supplied matterId alone!
  const involvedPaths = [
    ...new Set([
      finalNorm,
      ...(aiNorm ? [aiNorm] : []),
      ...(resolvedBasePath ? [resolvedBasePath] : []),
      ...chain.paths,
    ]),
  ];
  const sourceMatterSet = new Set<string>(chain.matterIds);
  const sourcePathSet = new Set<string>();
  for (const p of involvedPaths) {
    const info = workspace.classifyPath(p);
    if (info.kind === 'matter' && info.matterId) {
      sourceMatterSet.add(assertCanonicalMatterId(workspace, info.matterId));
    } else {
      sourcePathSet.add(p);
    }
  }
  if (sourceMatterSet.size === 0 && opts.matterId) {
    sourceMatterSet.add(assertCanonicalMatterId(workspace, opts.matterId));
  }
  let sourceMatterIds = [...sourceMatterSet];
  let sourcePaths = [...sourcePathSet];
  const primaryMatterId = sourceMatterIds[0] ?? '';

  // Compute strictest live locality across ALL source matters (fail closed to local_only if no source matter!)
  let strictest: MatterLocality = sourceMatterIds.length === 0 ? 'local_only' : wsLocality;
  if (snapshotThreadIds.length > 0) {
    const threadSources = resolveCaseSources({
      db,
      workspace,
      wsLocality,
      threadIds: snapshotThreadIds,
      requireThread: true,
      matterIds: sourceMatterIds,
      paths: involvedPaths,
      floor: strictest,
    });
    sourceMatterIds = threadSources.matterIds;
    sourcePaths = threadSources.paths;
    strictest = stricterLocality(strictest, threadSources.floor);
  }
  for (const mid of sourceMatterIds) {
    const live = resolveMatterPolicyLive(db, workspace, mid, wsLocality);
    strictest = stricterLocality(strictest, live.locality);
  }
  for (const p of sourcePaths) {
    strictest = stricterLocality(strictest, resolveSourcePathLocality(workspace, db, p, wsLocality));
  }
  // Without complete thread provenance across the entire snapshot chain (older snapshots, MCP redlines,
  // direct RPC/UI redlines, un-tracked aiDraftPath, or cyclic/corrupt chain), we cannot prove which other
  // matters or dossiers contributed -> benchmark cases fail closed to local_only, while `locality` /
  // `canProposePracticeUpdate` stays based on the known files.
  const benchmarkLocality: MatterLocality = !chain.incomplete && snapshotThreadIds.length > 0 ? strictest : 'local_only';

  // C2: Never allow a stricter-locality matter to propose edits into a weaker-locality `practice/practice.md`!
  const practiceLocality = resolvePracticeLocality(workspace, wsLocality);
  const canProposePracticeUpdate = LOCALITY_RANK[strictest] <= LOCALITY_RANK[practiceLocality];
  const practiceBlockedReason = canProposePracticeUpdate
    ? undefined
    : `This matter is "${strictest}", which is stricter than Your Practice ("${practiceLocality}"). To prevent leaking privileged text to cloud models, edits are not proposed into practice.md — they can still be saved as a "${strictest}" Golden Benchmark case.`;

  const finalBytes = workspace.readBytes(finalNorm);
  const finalPkg = openDocx(finalBytes);
  const aiPkg = openDocx(aiBytes);
  const basePkg =
    resolvedBasePath && workspace.exists(resolvedBasePath)
      ? openDocx(workspace.readBytes(resolvedBasePath))
      : null;

  const aiViews = paragraphViews(aiPkg).filter(v => norm(v.revised) !== '');
  const finalViews = paragraphViews(finalPkg).filter(v => norm(v.revised) !== '');
  const baseTexts = new Set(basePkg ? paragraphViews(basePkg).map(v => norm(v.original)) : []);

  // H1: Compare accepted (`revised`) views paragraph-by-paragraph (same document -> 0 overrides!)
  const overrides: LawyerOverrideItem[] = [];
  const maxLen = Math.max(aiViews.length, finalViews.length);
  for (let i = 0; i < maxLen && overrides.length < 15; i++) {
    const aiP = aiViews[i];
    const finP = finalViews[i];
    const aiText = aiP ? norm(aiP.revised) : '';
    const finText = finP ? norm(finP.revised) : '';
    if (aiText === finText) continue;

    if (aiP && finP) {
      const revertedToBase = baseTexts.has(finText) && aiText !== finText;
      overrides.push({
        classification: revertedToBase ? 'REVERTED' : 'MODIFIED',
        section: finP.section_context || aiP.section_context || `Paragraph ${i + 1}`,
        aiProposed: aiText.slice(0, maxChars),
        lawyerFinal: finText.slice(0, maxChars),
        detail: revertedToBase
          ? 'Lawyer kept original wording instead of AI edit'
          : 'Lawyer revised AI proposed language',
      });
    } else if (finP && !aiP) {
      overrides.push({
        classification: 'NEW',
        section: finP.section_context || `Paragraph ${i + 1}`,
        aiProposed: '',
        lawyerFinal: finText.slice(0, maxChars),
        detail: 'Lawyer added a new paragraph',
      });
    } else if (aiP && !finP) {
      overrides.push({
        classification: 'DELETED',
        section: aiP.section_context || `Paragraph ${i + 1}`,
        aiProposed: aiText.slice(0, maxChars),
        lawyerFinal: '',
        detail: 'Lawyer removed an AI-drafted paragraph',
      });
    }
  }

  const restraint = analyzeRedlineRestraint(finalPkg, finalNorm);
  const dateStr = new Date().toISOString().slice(0, 10);

  // C2: Never embed client names or matter titles in Practice suggestions!
  const practiceBulletSuggestion =
    overrides.length === 0
      ? `No manual overrides detected between the AI draft and ${basename(finalNorm)}.`
      : [
          `## Learned Negotiation Preference (${dateStr})`,
          ...overrides.slice(0, 5).map(o => {
            const action =
              o.classification === 'REVERTED'
                ? 'Kept original clause posture instead of over-redlining'
                : o.classification === 'MODIFIED'
                  ? 'Preferred refined counter-language'
                  : o.classification === 'DELETED'
                    ? 'Omitted unnecessary proposed clause'
                    : 'Added manual clause refinement';
            const snippet = o.lawyerFinal ? ` — Preferred wording: "${o.lawyerFinal.slice(0, 160)}"` : '';
            return `- **${o.section}** (${action})${snippet}`;
          }),
        ].join('\n');

  // Synthesize a strictly privacy-tagged Golden Eval Case referencing all sourceMatterIds (C3)
  let goldenEvalCase: EvalCase | null = null;
  const topOverride = overrides.find(
    o => o.lawyerFinal.trim().length >= 30 && (o.aiProposed.trim().length >= 20 || o.classification === 'NEW'),
  );
  if (topOverride) {
    const cues = extractDistinctiveTerms(topOverride.lawyerFinal);
    if (cues.length > 0) {
      goldenEvalCase = {
        id: `learned-${primaryMatterId.slice(0, 18) || 'doc'}-${randomUUID().slice(0, 6)}`,
        title: `Golden Override — ${topOverride.section}`.slice(0, 100),
        task: 'redline',
        source: 'custom',
        sourceLabel: 'Learned from Sent Doc',
        sourceMatterIds,
        ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
        locality: benchmarkLocality,
        prompt: `Propose surgical counter-language for ${topOverride.section} aligned with our negotiation posture on this type of agreement. Focus on commercial precision without over-redlining.`,
        contextDocument: (topOverride.aiProposed || topOverride.lawyerFinal).slice(0, 1200),
        checks: [
          {
            id: 'matches-lawyer-override',
            label: `Aligns with lawyer's final sent terms (${cues.slice(0, 3).join(', ')})`,
            kind: 'any_of_terms',
            terms: cues,
            weight: 2.5,
          },
          {
            id: 'structured-counter',
            label: 'Provides concrete replacement clause or targeted recommendation',
            kind: 'structured_output',
            terms: ['section', 'propose', 'replace', 'revised', 'counter', 'redline', ...cues.slice(0, 2)],
            weight: 1,
          },
        ],
        enabled: true,
      };
    }
  }

  return {
    matterId: primaryMatterId,
    sourceMatterIds,
    ...(sourcePaths.length > 0 ? { sourcePaths } : {}),
    snapshotThreadId,
    ...(snapshotThreadIds.length > 0 ? { snapshotThreadIds } : {}),
    locality: strictest,
    benchmarkLocality,
    canProposePracticeUpdate,
    ...(practiceBlockedReason ? { practiceBlockedReason } : {}),
    aiDraftLabel: aiLabel,
    lawyerFinalPath: finalNorm,
    basePath: resolvedBasePath,
    overrideCount: overrides.length,
    overrides,
    practiceBulletSuggestion,
    goldenEvalCase,
    restraint,
  };
}

/**
 * Adds or updates a validated custom/golden EvalCase in `evals/suite.json` (preserving all other cases),
 * re-enforcing live locality across `sourceMatterIds` before persisting (C3, L3).
 */
export async function addCustomEvalCase(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  workspaceLocality?: MatterLocality;
  evalCase: EvalCase;
}): Promise<EvalSuite> {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const parsed = EvalCase.parse({ ...opts.evalCase, source: 'custom' });

  // Enforce strictest locality across wsLocality + declared locality + every sourceMatterId and sourcePath (C3, L3)
  let enforcedLocality = stricterLocality(parsed.locality, wsLocality);
  if (parsed.sourceMatterIds && parsed.sourceMatterIds.length > 0) {
    for (const mid of parsed.sourceMatterIds) {
      const live = resolveMatterPolicyLive(opts.db, opts.workspace, mid, wsLocality);
      enforcedLocality = stricterLocality(enforcedLocality, live.locality);
    }
  }
  for (const sp of parsed.sourcePaths ?? []) {
    enforcedLocality = stricterLocality(
      enforcedLocality,
      resolveSourcePathLocality(opts.workspace, opts.db, sp, wsLocality),
    );
  }
  const validated: EvalCase = { ...parsed, locality: enforcedLocality };

  let suite = loadEvalSuite(opts.workspace).suite;
  if (!suite) {
    const generated = await generateEvalSuite({
      workspace: opts.workspace,
      db: opts.db,
      workspaceLocality: wsLocality,
    });
    const { modelCasesAdded: _m, restoredCount: _r, ...clean } = generated;
    suite = clean;
  }
  const nextCases = suite.cases.filter(c => c.id !== validated.id);
  nextCases.push(validated);
  const updated: EvalSuite = {
    ...suite,
    cases: nextCases,
  };
  opts.workspace.writeText(EVAL_SUITE_PATH, JSON.stringify(updated, null, 2));
  return updated;
}
