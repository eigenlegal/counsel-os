import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { EvalCase, EvalSuite, type MatterLocality } from '@counsel-os/contracts';
import {
  analyzeRedlineRestraint,
  diffRounds,
  openDocx,
  scanDocxBrackets,
  type RestraintReport,
  type RoundsResult,
} from '@counsel-os/documents';
import { sha256Bytes, type StateDb, type WorkspaceStore } from '@counsel-os/storage';
import { EVAL_SUITE_PATH, generateEvalSuite, loadEvalSuite } from './evals';
import { resolveMatterPolicyLive } from './tools';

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
  originalSha256: string;
  snapshotFile: string;
  createdAt: string;
}

interface SnapshotManifest {
  version: 1;
  entries: Record<string, DraftSnapshotEntry>;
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
  opts: { matterId: string; basePath?: string | null },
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
  const entry: DraftSnapshotEntry = {
    path: normalized,
    matterId: opts.matterId,
    basePath: opts.basePath ?? null,
    originalSha256: sha,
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

/** Updates a snapshot's baseline hash after the lawyer has reviewed/learned or dismissed Word edits. */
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
    if (matterId && entry.matterId.toLowerCase() !== matterId.toLowerCase()) continue;
    if (!workspace.exists(entry.path)) continue;
    try {
      const curSha = sha256Bytes(workspace.readBytes(entry.path));
      if (curSha !== entry.originalSha256) {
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

function classifyRoundRole(relPath: string, indexAmongOriginals: number, hasPriorRedline: boolean): RoundDocRole {
  const lower = relPath.toLowerCase();
  const base = basename(lower);
  const isRedlineName = /-redline-|-compare-|redline-demo|\bredline\b/i.test(base);
  const isCleanExecution = !isRedlineName && /\b(clean|execution|executed|signed|final)\b/i.test(base);
  if (isCleanExecution) return 'clean_execution';
  if (isRedlineName) return 'our_redline';
  if (lower.includes('/originals/')) {
    if (indexAmongOriginals === 0 && !hasPriorRedline) return 'original';
    return 'counterparty_return';
  }
  if (/\b(return|counterparty|cp|opposing|their)\b/i.test(base)) return 'counterparty_return';
  if (lower.includes('/drafts/')) return 'draft';
  return hasPriorRedline ? 'counterparty_return' : 'original';
}

function summarizeConvergence(
  oursPath: string,
  theirsPath: string,
  basePath: string | null,
  diff: RoundsResult,
): ConvergenceSummary {
  const { accepted, reverted, modified, new: newInserts, unmatched_change: unmatched } = diff.summary;
  const pushback = reverted + newInserts;

  let status: ConvergenceSummary['status'];
  if (diff.summary.findings === 0) {
    status = 'converging';
  } else if (accepted >= pushback && reverted === 0 && newInserts <= 1) {
    status = 'converging';
  } else if (pushback > Math.max(accepted, 1)) {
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
      : `${label}: no substantive textual changes detected`;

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

/**
 * Analyzes all `.docx` files inside a matter to build an ordered Round Timeline,
 * lock the recommended base version for new redlines, scan open `[brackets]`,
 * detect in-place Word edits, and compute 3-way convergence via `diffRounds`.
 */
export function analyzeMatterRounds(workspace: WorkspaceStore, matterId: string): MatterRoundsReport {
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
    .filter(e => e.kind === 'file' && e.path.toLowerCase().endsWith('.docx'))
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

  const manifest = loadSnapshotManifest(workspace);
  const docs: MatterRoundDoc[] = [];
  const loadedPkgs = new Map<string, ReturnType<typeof openDocx>>();
  let originalsSeen = 0;
  let sawOurRedline = false;

  for (const file of allFiles) {
    try {
      const bytes = workspace.readBytes(file.path);
      const sha = sha256Bytes(bytes);
      const pkg = openDocx(bytes);
      loadedPkgs.set(file.path, pkg);
      const brackets = scanDocxBrackets(pkg, file.path);
      const isOrigDir = file.path.toLowerCase().includes('/originals/');
      const role = classifyRoundRole(file.path, isOrigDir ? originalsSeen : 1, sawOurRedline);
      if (isOrigDir) originalsSeen += 1;
      if (role === 'our_redline') sawOurRedline = true;

      const snap = manifest.entries[file.path];
      const editedInWord = Boolean(snap && snap.originalSha256 !== sha);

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
      const baseDoc = [...docs.slice(0, ourIdx)].reverse().find(d => d.role === 'original' || d.role === 'counterparty_return') ?? null;
      const oursPkg = loadedPkgs.get(latestOurRedline.path)!;
      const theirsPkg = loadedPkgs.get(latestCounterparty.path)!;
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

  // Bracket count across the latest active documents (prefer latest redline or counterparty doc to avoid double-counting historical copies)
  const activeDoc = latestOurRedline ?? latestCounterparty ?? latestOriginal ?? docs[docs.length - 1];
  const totalOpenBrackets = activeDoc?.bracketCount ?? 0;

  return {
    matterId,
    roundCount: docs.length,
    docs,
    recommendedBasePath,
    latestOurRedlinePath: latestOurRedline?.path ?? null,
    totalOpenBrackets,
    editedInWordPaths: docs.filter(d => d.editedInWord).map(d => d.path),
    convergence,
  };
}

export interface LawyerOverrideItem {
  classification: string;
  section: string;
  aiProposed: string;
  lawyerFinal: string;
  detail: string;
}

export interface SentDocLearningReport {
  matterId: string;
  locality: MatterLocality;
  aiDraftLabel: string;
  lawyerFinalPath: string;
  basePath: string | null;
  overrideCount: number;
  overrides: LawyerOverrideItem[];
  practiceBulletSuggestion: string;
  goldenEvalCase: EvalCase | null;
  restraint: RestraintReport;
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
 * Compares Counsel OS's AI-generated redline (from `.counsel/snapshots/` or an explicit path)
 * against the lawyer's edited/sent final `.docx` to extract the lawyer's real overrides,
 * propose a concise Practice/Counterparty memory update, and synthesize a privacy-tagged
 * Golden Benchmark Case for `evals/suite.json`.
 */
export function analyzeSentDocDelta(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  matterId: string;
  lawyerFinalPath: string;
  aiDraftPath?: string;
  basePath?: string | null;
  workspaceLocality?: MatterLocality;
}): SentDocLearningReport {
  const { workspace, db, matterId, lawyerFinalPath } = opts;
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const livePolicy = resolveMatterPolicyLive(db, workspace, matterId, wsLocality);

  const finalBytes = workspace.readBytes(lawyerFinalPath);
  const finalPkg = openDocx(finalBytes);

  let aiBytes: Uint8Array | null = null;
  let aiLabel = '';
  let resolvedBasePath: string | null = opts.basePath ?? null;

  if (opts.aiDraftPath) {
    aiBytes = workspace.readBytes(opts.aiDraftPath);
    aiLabel = basename(opts.aiDraftPath);
  } else {
    const snap = getRedlineSnapshot(workspace, lawyerFinalPath);
    if (snap) {
      aiBytes = snap.bytes;
      aiLabel = `${basename(lawyerFinalPath)} (AI draft snapshot)`;
      if (!resolvedBasePath) resolvedBasePath = snap.entry.basePath;
    }
  }

  if (!aiBytes) {
    throw new Error(
      `No AI draft snapshot found for "${lawyerFinalPath}". Pass aiDraftPath explicitly to compare two documents.`,
    );
  }

  const aiPkg = openDocx(aiBytes);
  const basePkg =
    resolvedBasePath && workspace.exists(resolvedBasePath)
      ? openDocx(workspace.readBytes(resolvedBasePath))
      : null;

  const diff = diffRounds({
    ours: aiPkg,
    theirs: finalPkg,
    base: basePkg,
    names: {
      ours: aiLabel,
      theirs: basename(lawyerFinalPath),
      base: resolvedBasePath ? basename(resolvedBasePath) : null,
    },
  });

  // Overrides are paragraphs where the lawyer departed from the AI draft (REVERTED, MODIFIED, NEW, UNMATCHED_CHANGE)
  const overrides: LawyerOverrideItem[] = diff.findings
    .filter(f => f.classification !== 'ACCEPTED')
    .slice(0, 15)
    .map(f => ({
      classification: f.classification,
      section: f.section_context || 'General',
      aiProposed: f.our_text.slice(0, 320),
      lawyerFinal: f.their_revised.slice(0, 320),
      detail: f.detail,
    }));

  const restraint = analyzeRedlineRestraint(finalPkg, lawyerFinalPath);

  const matter = db.getMatter(matterId);
  const matterTitle = matter?.title ?? matterId;
  const dateStr = new Date().toISOString().slice(0, 10);

  const practiceBulletSuggestion =
    overrides.length === 0
      ? `No manual overrides detected between the AI draft and ${basename(lawyerFinalPath)}.`
      : [
          `## Learned from ${matterTitle} (${dateStr})`,
          ...overrides.slice(0, 5).map(o => {
            const action =
              o.classification === 'REVERTED'
                ? 'Kept counterparty/original wording instead of AI edit'
                : o.classification === 'MODIFIED'
                  ? 'Refined AI counter-proposal'
                  : 'Added manual lawyer edit';
            return `- **${o.section}** (${action}): Final sent text: "${o.lawyerFinal.slice(0, 180)}"`;
          }),
        ].join('\n');

  // Synthesize a privacy-tagged Golden Eval Case from the top substantive override
  let goldenEvalCase: EvalCase | null = null;
  const topOverride = overrides.find(o => o.lawyerFinal.trim().length >= 30 && (o.aiProposed.trim().length >= 20 || o.classification === 'NEW'));
  if (topOverride) {
    const cues = extractDistinctiveTerms(topOverride.lawyerFinal);
    if (cues.length > 0) {
      goldenEvalCase = {
        id: `learned-${matterId.slice(0, 18)}-${randomUUID().slice(0, 6)}`,
        title: `Golden Override — ${matterTitle} (${topOverride.section})`.slice(0, 100),
        task: 'redline',
        source: 'custom',
        sourceLabel: `Learned from Sent Doc (${matterTitle})`,
        // Strictly inherit the matter's live locality so local_only overrides NEVER reach cloud models!
        locality: livePolicy.locality,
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
    matterId,
    locality: livePolicy.locality,
    aiDraftLabel: aiLabel,
    lawyerFinalPath,
    basePath: resolvedBasePath,
    overrideCount: overrides.length,
    overrides,
    practiceBulletSuggestion,
    goldenEvalCase,
    restraint,
  };
}

/**
 * Adds or updates a validated custom/golden EvalCase in `evals/suite.json` (preserving all other cases).
 */
export async function addCustomEvalCase(opts: {
  workspace: WorkspaceStore;
  db: StateDb;
  workspaceLocality?: MatterLocality;
  evalCase: EvalCase;
}): Promise<EvalSuite> {
  const validated = EvalCase.parse({ ...opts.evalCase, source: 'custom' });
  let suite = loadEvalSuite(opts.workspace).suite;
  if (!suite) {
    const generated = await generateEvalSuite({
      workspace: opts.workspace,
      db: opts.db,
      workspaceLocality: opts.workspaceLocality,
    });
    const { modelCasesAdded: _, ...clean } = generated;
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
