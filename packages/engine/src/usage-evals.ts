import { extname } from 'node:path';
import type { EvalCase, EvalCheck, MatterLocality, TaskId } from '@counsel-os/contracts';
import {
  parseFrontmatter,
  sha256Bytes,
  sha256Text,
  stricterLocality,
  WorkspaceStore,
  type RunRecord,
  type StateDb,
  type StoredThreadEvent,
} from '@counsel-os/storage';
import { resolveCaseSources, type CaseSources } from './case-sources';
import { termMatches } from './evals';
import {
  resolveCounterpartyLocality,
  resolveMatterPolicyLive,
  resolvePracticePathLocality,
  resolveSourcePathLocality,
} from './locality';
import { analyzeSentDocDelta, resolveRedlineSnapshotSources } from './rounds';

/** Newest captured corrections that stay in the suite. Edited and disabled cases do not count. */
export const MAX_DISENGAGEMENT_CASES = 20;
/** Newest captured runs that stay in the suite, and the limit for one task type. */
export const MAX_USAGE_RUN_CASES = 10;
export const MAX_USAGE_RUN_CASES_PER_TASK = 3;

const MAX_JUDGMENTS_SCANNED = 200;
const MAX_CONTEXT_CHARS = 3000;
const MAX_TERM_CHARS = 200;
/** Word-by-word comparison is quadratic. A longer text is compared only on its first words. */
const MAX_DIFF_WORDS = 600;

/** The part of `KernelStore` that this module reads. The engine does not depend on the kernel package. */
export interface UsageKernelSource {
  listJudgments(filter: { limit?: number }): UsageJudgment[];
  getJudgment(id: string): UsageJudgment | null;
  listActs(filter: { matterId?: string }): Array<{ artifactPaths: string[]; disengagementRef?: string }>;
}

export interface UsageJudgment {
  id: string;
  proposalId: string;
  runId?: string;
  matterId?: string;
  taskClass: string;
  outcome: 'accepted_as_is' | 'edited' | 'rejected';
  disengagementCategory?: string;
  diffSummary?: string;
  artifactPath?: string;
  createdAt: string;
}

export interface SynthesizeUsageOptions {
  workspaceLocality?: MatterLocality;
  /** Reads only these judgments and runs. Without it, all recent usage is read. */
  only?: { judgmentIds?: string[]; runIds?: string[] };
}

export interface SynthesizeUsageResult {
  cases: EvalCase[];
  /** Edits and rejections whose before/after text is not available, so no honest check can be made. */
  skippedNoEvidence: number;
}

export const judgmentOriginId = (judgmentId: string): string => `judgment:${judgmentId}`;
export const runOriginId = (runId: string): string => `run:${runId}`;
export const approvalOriginId = (approvalId: string): string => `approval:${approvalId}`;

// ── Mechanical text comparison (no legal reading: only which words changed) ──

const STOP_WORDS = new Set(
  (
    'about above after again against agreement another because before being below between could during either every ' +
    'from further having herein hereof hereto hereunder including into itself might neither other ought party parties ' +
    'section shall should such than that their them then there thereof these they this those through under until upon ' +
    'were what when where whether which while whose will with within without would your'
  ).split(' '),
);

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);
const stripEdges = (word: string): string => word.replace(/^[^\p{L}\p{N}$§]+|[^\p{L}\p{N}%]+$/gu, '');
const wordKey = (word: string): string => stripEdges(word).toLowerCase();
const hasDigit = (word: string): boolean => /\d/.test(word);

function isDistinctive(word: string): boolean {
  const core = stripEdges(word);
  if (hasDigit(core) || STOP_WORDS.has(core.toLowerCase())) return false;
  return core.length >= 6 || (core.length >= 4 && /^\p{Lu}/u.test(core));
}

/** A term that starts with `re:` runs as a regex in the scorer. Captured text must never become one. */
function cleanTerms(terms: string[], max: number): string[] {
  const seen = new Map<string, string>();
  for (const t of terms) {
    const term = t.replace(/\s+/g, ' ').trim().slice(0, MAX_TERM_CHARS).trim();
    if (term && !/^re:/i.test(term) && !seen.has(term.toLowerCase())) seen.set(term.toLowerCase(), term);
  }
  return [...seen.values()].slice(0, max);
}

const appearsIn = (text: string, term: string): boolean => termMatches(text, term).matched;

const REFERENCE_WORD_RE = /^(?:section|sec\.?|§|article|clause|exhibit|schedule|paragraph)$/i;

/** Ways to write one figure: `(12) months` -> `12 months`, `12-month`, `(12) months`. */
function figureVariants(list: string[], index: number): string[] {
  const core = stripEdges(list[index]!);
  const previous = list[index - 1];
  if (previous && REFERENCE_WORD_RE.test(previous)) return [`${previous} ${core}`];
  const nextRaw = list[index + 1];
  // Punctuation after the figure ends the phrase: in "$500, provided" the unit is not "provided".
  const unit = nextRaw && !/[,.;:]$/.test(list[index]!) ? stripEdges(nextRaw) : '';
  // An amount, a percentage, a date, or a long number is specific without its unit.
  const alone = /[$€£%]|\d{3}|\d[-/]\d/.test(core);
  if (/^\p{L}{2,}$/u.test(unit)) {
    const withUnit = [`${core} ${unit}`, `${core}-${unit.replace(/s$/i, '')}`, `(${core}) ${unit}`];
    return alone ? [core, ...withUnit] : withUnit;
  }
  return alone || core.length >= 2 ? [core] : [];
}

interface Hunk {
  removed: [number, number];
  added: [number, number];
}

function diffWords(a: string[], b: string[]): Hunk[] {
  const ka = a.map(wordKey);
  const kb = b.map(wordKey);
  const lcs: Uint16Array[] = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = ka[i] === kb[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && ka[i] === kb[j]) {
      i++;
      j++;
      continue;
    }
    const start: [number, number] = [i, j];
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && ka[i] === kb[j])) {
      if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) i++;
      else j++;
    }
    hunks.push({ removed: [start[0], i], added: [start[1], j] });
  }
  return hunks;
}

/** Reduces two versions of a file to the lines that differ. */
export function changedLines(before: string, after: string): { removed: string; added: string } {
  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
  const a = lines(before);
  const b = lines(after);
  const inA = new Set(a);
  const inB = new Set(b);
  return {
    removed: a.filter(l => !inB.has(l)).join('\n'),
    added: b.filter(l => !inA.has(l)).join('\n'),
  };
}

/**
 * Turns a correction into checks: the terms that the lawyer put in are required, and the terms that the
 * lawyer took out are forbidden. A term that is in both versions is in neither list.
 */
export function buildCorrectionChecks(rejectedText: string, correctedText: string): EvalCheck[] {
  const allBefore = words(rejectedText);
  const allAfter = words(correctedText);
  const before = allBefore.slice(0, MAX_DIFF_WORDS);
  const after = allAfter.slice(0, MAX_DIFF_WORDS);
  const cut = allBefore.length > before.length || allAfter.length > after.length;
  const figures: string[][] = [];
  const requiredWords: string[] = [];
  const forbidden: string[] = [];

  for (const hunk of diffWords(before, after)) {
    // After a cut, the words at the end differ only because the texts stop at different places.
    if (cut && (hunk.removed[1] === before.length || hunk.added[1] === after.length)) continue;
    for (let j = hunk.added[0]; j < hunk.added[1]; j++) {
      if (hasDigit(after[j]!)) {
        const variants = cleanTerms(figureVariants(after, j), 4);
        if (variants.length > 0 && !variants.some(v => appearsIn(rejectedText, v))) figures.push(variants);
      } else if (isDistinctive(after[j]!)) {
        requiredWords.push(stripEdges(after[j]!));
      }
    }
    const [from, to] = hunk.removed;
    for (let i = from; i < to; i++) {
      if (hasDigit(before[i]!)) forbidden.push(...figureVariants(before, i));
    }
    if (to - from === 1 && isDistinctive(before[from]!)) {
      forbidden.push(stripEdges(before[from]!));
    } else if (to - from > 1 && before.slice(from, to).some(isDistinctive)) {
      forbidden.push(stripEdges(before.slice(from, Math.min(to, from + 8)).join(' ')));
    }
  }

  const checks: EvalCheck[] = [];
  const seenFigures = new Set<string>();
  for (const variants of figures) {
    if (checks.length >= 3 || seenFigures.has(variants[0]!.toLowerCase())) continue;
    seenFigures.add(variants[0]!.toLowerCase());
    checks.push({
      id: `corrected-figure-${checks.length + 1}`,
      label: `Uses the corrected figure "${variants[0]}"`,
      kind: 'any_of_terms',
      terms: variants,
      weight: 2.5,
    });
  }
  const required = cleanTerms(
    requiredWords.filter(t => !appearsIn(rejectedText, t)),
    6,
  );
  if (required.length > 0) {
    checks.push({
      id: 'corrected-terms',
      label: `Uses the lawyer's corrected terms (${required.slice(0, 3).join(', ')})`.slice(0, 240),
      kind: 'any_of_terms',
      terms: required,
      weight: 2,
    });
  }
  const rejected = cleanTerms(
    forbidden.filter(t => !appearsIn(correctedText, t)),
    12,
  );
  if (rejected.length > 0) {
    checks.push({
      id: 'rejected-terms',
      label: 'Does not repeat the terms that the lawyer removed',
      kind: 'forbidden_terms',
      terms: rejected,
      weight: 2,
    });
  }
  return checks;
}

/** Checks for a draft that the lawyer rejected in full: stay on the topic, and do not repeat its wording. */
function buildRejectionChecks(rejectedText: string): EvalCheck[] {
  const list = words(rejectedText).slice(0, MAX_DIFF_WORDS);
  const phrases: string[] = [];
  for (let i = 0; i < list.length; i++) {
    // A bare figure can be correct in a new draft. The same figure in the same words repeats the rejected one.
    if (hasDigit(list[i]!) && i >= 2) phrases.push(stripEdges(list.slice(i - 2, i + 2).join(' ')));
  }
  for (const line of rejectedText.split(/\r?\n/)) {
    const lineWords = words(line.replace(/^[\s#>*-]+/, ''));
    if (lineWords.length >= 6) phrases.push(stripEdges(lineWords.slice(0, 8).join(' ')));
  }
  const terms = cleanTerms(
    phrases.filter(p => words(p).length >= 3),
    12,
  );
  const topic = cleanTerms(list.filter(isDistinctive).map(stripEdges), 8);
  if (terms.length === 0 || topic.length === 0) return [];
  return [
    {
      id: 'rejected-terms',
      label: 'Does not repeat the wording that the lawyer rejected',
      kind: 'forbidden_terms',
      terms,
      weight: 2.5,
    },
    {
      id: 'on-topic',
      label: `Addresses the same subject (${topic.slice(0, 3).join(', ')})`.slice(0, 240),
      kind: 'any_of_terms',
      terms: topic,
      weight: 1,
    },
  ];
}

// ── Sources and privacy ─────────────────────────────────────────────────────

function buildUsageCase(
  db: StateDb,
  workspace: WorkspaceStore,
  wsLocality: MatterLocality,
  sources: CaseSources,
  draft: Pick<EvalCase, 'title' | 'task' | 'source' | 'sourceLabel' | 'prompt' | 'contextDocument' | 'checks'> & {
    originId: string;
    capturedAt: string;
  },
): EvalCase {
  // No source matter means that no later policy change can be followed -> fail closed.
  let locality = sources.matterIds.length === 0 ? 'local_only' : stricterLocality(sources.floor, wsLocality);
  for (const id of sources.matterIds) {
    locality = stricterLocality(locality, resolveMatterPolicyLive(db, workspace, id, wsLocality).locality);
  }
  for (const path of sources.paths) {
    locality = stricterLocality(locality, resolveSourcePathLocality(workspace, db, path, wsLocality));
  }
  const { originId, capturedAt, contextDocument, ...rest } = draft;
  const evalCase: EvalCase = {
    id: `usage-${sha256Text(originId).slice(0, 16)}`,
    ...rest,
    title: rest.title.slice(0, 120),
    ...(contextDocument ? { contextDocument: contextDocument.slice(0, MAX_CONTEXT_CHARS) } : {}),
    sourceMatterIds: sources.matterIds,
    ...(sources.paths.length > 0 ? { sourcePaths: sources.paths } : {}),
    locality,
    originId,
    capturedAt,
    enabled: true,
  };
  return { ...evalCase, captureHash: contentHash(evalCase) };
}

function contentHash(c: EvalCase): string {
  const checks = c.checks.map(k => [k.id, k.label, k.kind, k.terms, k.weight]);
  return sha256Text(JSON.stringify([c.title, c.task, c.prompt, c.contextDocument ?? null, checks])).slice(0, 16);
}

/**
 * Keeps the newest usage cases within the caps. A case that the user edited or disabled always stays. The
 * order depends only on the cases, so a repeated sync gives the same suite.
 */
export function selectUsageCases(cases: EvalCase[]): EvalCase[] {
  const sorted = [...cases].sort(
    (a, b) => (b.capturedAt ?? '').localeCompare(a.capturedAt ?? '') || a.id.localeCompare(b.id),
  );
  let disengagements = 0;
  let runs = 0;
  const perTask = new Map<string, number>();
  const seenContent = new Set<string>();
  return sorted.filter(c => {
    if (!c.enabled || c.captureHash !== contentHash(c)) return true;
    if (c.source === 'disengagement') return ++disengagements <= MAX_DISENGAGEMENT_CASES;
    const content = sha256Text(`${c.prompt}\n${c.contextDocument ?? ''}`);
    const taskCount = perTask.get(c.task) ?? 0;
    if (seenContent.has(content) || runs >= MAX_USAGE_RUN_CASES || taskCount >= MAX_USAGE_RUN_CASES_PER_TASK) {
      return false;
    }
    seenContent.add(content);
    perTask.set(c.task, taskCount + 1);
    runs += 1;
    return true;
  });
}

// ── Disengagements ──────────────────────────────────────────────────────────

interface Correction {
  rejectedText: string;
  /** `null` when the lawyer rejected the draft and gave no replacement. */
  correctedText: string | null;
  subject: string;
  sources: CaseSources;
}

const bodyOf = (path: string | undefined, text: string): string =>
  path && extname(path).toLowerCase() === '.md' ? parseFrontmatter(text).body : text;

function resolveApprovalSlipSources(
  db: StateDb,
  workspace: WorkspaceStore,
  slip: NonNullable<ReturnType<StateDb['getApprovalEvidence']>>,
  wsLocality: MatterLocality,
  opts: { rejected: boolean; extraMatterIds?: readonly string[] },
): CaseSources {
  const { approval, baseContent } = slip;
  const extraSources = slip.sourceContext;
  if (!approval.targetPath) {
    return resolveCaseSources({
      db,
      workspace,
      wsLocality,
      threadId: approval.threadId,
      requireThread: true,
      matterIds: [...(opts.extraMatterIds ?? []), ...(extraSources?.matterIds ?? [])],
      paths: [...(extraSources?.paths ?? [])],
      ...(extraSources?.floor ? { floor: extraSources.floor } : {}),
    });
  }
  const targetInfo = workspace.classifyPath(approval.targetPath);
  const rejectedNewFile = opts.rejected && baseContent === null && !workspace.exists(approval.targetPath);
  const targetFloor: MatterLocality = rejectedNewFile
    ? targetInfo.kind === 'practice'
      ? resolvePracticePathLocality(workspace, approval.targetPath, wsLocality)
      : targetInfo.kind === 'counterparty'
        ? resolveCounterpartyLocality(workspace, db, approval.targetPath, wsLocality)
        : 'local_only'
    : wsLocality;
  const mergedFloor = stricterLocality(targetFloor, extraSources?.floor ?? 'standard');
  return resolveCaseSources({
    db,
    workspace,
    wsLocality,
    threadId: approval.threadId,
    requireThread: true,
    matterIds: [...(opts.extraMatterIds ?? []), ...(extraSources?.matterIds ?? [])],
    paths: [...(rejectedNewFile ? [] : [approval.targetPath]), ...(extraSources?.paths ?? [])],
    floor: mergedFloor,
  });
}

/**
 * Re-resolves live origin provenance for a usage-derived EvalCase so cases captured before
 * a provenance fix (e.g. a legacy `runs.batch` summary in the parent thread) cannot retain a stale
 * weaker locality until a manual Refresh from Usage.
 */
export function resolveUsageOriginLiveSources(
  db: StateDb,
  workspace: WorkspaceStore,
  originId: string,
  wsLocality: MatterLocality,
  kernel?: UsageKernelSource | null,
): CaseSources | null {
  if (originId.startsWith('run:')) {
    const runId = originId.slice('run:'.length);
    const run = db.getRun(runId);
    if (!run) return null;
    return resolveCaseSources({
      db,
      workspace,
      wsLocality,
      threadId: run.threadId,
      requireThread: true,
      floor: run.policyLocality,
    });
  }
  if (originId.startsWith('approval:')) {
    const approvalId = originId.slice('approval:'.length);
    const slip = db.getApprovalEvidence(approvalId);
    if (!slip) return null;
    return resolveApprovalSlipSources(db, workspace, slip, wsLocality, { rejected: false });
  }
  if (originId.startsWith('judgment:')) {
    if (!kernel) return null;
    const judgmentId = originId.slice('judgment:'.length);
    const judgment = kernel.getJudgment(judgmentId);
    if (!judgment) return null;
    const judgmentMatters = judgment.matterId ? [judgment.matterId] : [];
    const slip = db.getApprovalEvidence(judgment.proposalId);
    if (slip) {
      return resolveApprovalSlipSources(db, workspace, slip, wsLocality, {
        rejected: judgment.outcome === 'rejected',
        extraMatterIds: judgmentMatters,
      });
    }
    if (judgment.taskClass === 'redline' && judgment.artifactPath) {
      return resolveRedlineSnapshotSources({
        workspace,
        db,
        artifactPath: judgment.artifactPath,
        wsLocality,
        matterIds: judgmentMatters,
      });
    }
    if (judgment.artifactPath) {
      const act =
        judgment.outcome === 'edited'
          ? kernel.listActs({ matterId: judgment.matterId }).find(a => a.disengagementRef === judgment.id)
          : undefined;
      const draftPath = act?.artifactPaths[0];
      const artifactPaths = [
        judgment.artifactPath,
        ...(draftPath && draftPath !== judgment.artifactPath ? [draftPath] : []),
      ];
      return resolveCaseSources({
        db,
        workspace,
        wsLocality,
        matterIds: judgmentMatters,
        paths: artifactPaths,
        processRun: {
          matterId: judgment.matterId,
          runId: judgment.runId,
          proposalId: judgment.proposalId,
          artifactPaths,
        },
      });
    }
  }
  return null;
}

/** Reads the lawyer's correction behind a judgment. Returns `null` when its text is not available. */
function readCorrection(
  db: StateDb,
  workspace: WorkspaceStore,
  kernel: UsageKernelSource,
  judgment: UsageJudgment,
  wsLocality: MatterLocality,
): Correction | null {
  const rejected = judgment.outcome === 'rejected';
  const judgmentMatters = judgment.matterId ? [judgment.matterId] : [];

  // 1. Review Slip on a Practice or counterparty file.
  const slip = db.getApprovalEvidence(judgment.proposalId);
  if (slip) {
    const { approval, baseContent, proposedContent, finalContent } = slip;
    if (!approval.targetPath || proposedContent === null) return null;
    const proposed = bodyOf(approval.targetPath, proposedContent);
    const change = rejected
      ? changedLines(bodyOf(approval.targetPath, baseContent ?? ''), proposed)
      : changedLines(proposed, bodyOf(approval.targetPath, finalContent ?? ''));
    const targetInfo = workspace.classifyPath(approval.targetPath);
    const sources = resolveApprovalSlipSources(db, workspace, slip, wsLocality, {
      rejected,
      extraMatterIds: judgmentMatters,
    });
    return {
      rejectedText: rejected ? change.added : change.removed,
      correctedText: rejected ? null : change.added,
      subject: targetInfo.kind === 'practice' ? 'a Your Practice entry' : 'a counterparty file entry',
      sources,
    };
  }

  if (!judgment.artifactPath || !workspace.exists(judgment.artifactPath)) return null;

  // 2. Word redline that the lawyer changed. The snapshot holds the AI draft and its source thread.
  if (judgment.taskClass === 'redline') {
    const fileHash = sha256Bytes(workspace.readBytes(judgment.artifactPath));
    // The judgment id ends with the file hash. A newer file has edits that this judgment did not record.
    if (judgment.id.startsWith('jdg:redline:') && !fileHash.startsWith(judgment.id.split(':').pop()!)) return null;
    const report = analyzeSentDocDelta({
      workspace,
      db,
      lawyerFinalPath: judgment.artifactPath,
      workspaceLocality: wsLocality,
      maxOverrideChars: 8000,
    });
    if (report.overrides.length === 0) return null;
    const sources = resolveCaseSources({
      db,
      workspace,
      wsLocality,
      ...(report.snapshotThreadIds && report.snapshotThreadIds.length > 0
        ? { threadIds: report.snapshotThreadIds }
        : { threadId: report.snapshotThreadId ?? null }),
      // Older snapshots, MCP redlines, or UI/RPC redlines without complete thread records fail closed.
      requireThread: true,
      matterIds: [...report.sourceMatterIds, ...judgmentMatters],
      paths: [judgment.artifactPath, ...(report.basePath ? [report.basePath] : []), ...(report.sourcePaths ?? [])],
      floor: report.benchmarkLocality,
    });
    return {
      rejectedText: report.overrides.map(o => o.aiProposed).filter(Boolean).join('\n'),
      correctedText: report.overrides.map(o => o.lawyerFinal).filter(Boolean).join('\n'),
      subject: `contract language (${[...new Set(report.overrides.map(o => o.section))].slice(0, 3).join(', ')})`,
      sources,
    };
  }

  // 3. Text draft from a process gate. The act links the draft and the lawyer's version.
  const isText = (path: string) => ['.md', '.txt'].includes(extname(path).toLowerCase()) && workspace.exists(path);
  if (!isText(judgment.artifactPath)) return null;
  const artifactText = bodyOf(judgment.artifactPath, workspace.readText(judgment.artifactPath));
  const subject = 'a remediation draft';
  if (rejected) {
    const sources = resolveCaseSources({
      db,
      workspace,
      wsLocality,
      matterIds: judgmentMatters,
      paths: [judgment.artifactPath],
      processRun: {
        matterId: judgment.matterId,
        runId: judgment.runId,
        proposalId: judgment.proposalId,
        artifactPaths: [judgment.artifactPath],
      },
    });
    return { rejectedText: artifactText, correctedText: null, subject, sources };
  }
  const act = kernel.listActs({ matterId: judgment.matterId }).find(a => a.disengagementRef === judgment.id);
  const draftPath = act?.artifactPaths[0];
  if (!draftPath || draftPath === judgment.artifactPath || !isText(draftPath)) return null;
  const change = changedLines(bodyOf(draftPath, workspace.readText(draftPath)), artifactText);
  const sources = resolveCaseSources({
    db,
    workspace,
    wsLocality,
    matterIds: judgmentMatters,
    paths: [judgment.artifactPath, draftPath],
    processRun: {
      matterId: judgment.matterId,
      runId: judgment.runId,
      proposalId: judgment.proposalId,
      artifactPaths: [judgment.artifactPath, draftPath],
    },
  });
  return { rejectedText: change.removed, correctedText: change.added, subject, sources };
}

function buildDisengagementCase(
  db: StateDb,
  workspace: WorkspaceStore,
  kernel: UsageKernelSource,
  judgment: UsageJudgment,
  wsLocality: MatterLocality,
): EvalCase | null {
  const correction = readCorrection(db, workspace, kernel, judgment, wsLocality);
  if (!correction) return null;
  const { rejectedText, correctedText, subject, sources } = correction;
  const checks =
    correctedText === null ? buildRejectionChecks(rejectedText) : buildCorrectionChecks(rejectedText, correctedText);
  if (checks.length === 0) return null;

  const reason = judgment.disengagementCategory?.replace(/_/g, ' ');
  const verb = correctedText === null ? 'rejected' : 'corrected';
  const prompt = [
    rejectedText
      ? `The lawyer ${verb} the draft below, which is ${subject}.`
      : `The lawyer added language that was missing from ${subject}.`,
    ...(reason ? [`Type of correction: ${reason}.`] : []),
    // The note can state the answer for an edit, so only a rejection shows it.
    ...(correctedText === null && judgment.diffSummary ? [`Note from the review: ${judgment.diffSummary.slice(0, 600)}`] : []),
    "Write the version that the lawyer will accept under Your Practice standards. Return only the final wording. Do not quote or describe the earlier draft.",
  ].join(' ');

  return buildUsageCase(db, workspace, wsLocality, sources, {
    title: `${correctedText === null ? 'Rejected draft' : 'Your correction'} — ${subject}`,
    task: judgment.taskClass.includes('redline') ? 'redline' : 'draft',
    source: 'disengagement',
    sourceLabel: correctedText === null ? 'You rejected an AI draft' : 'You corrected an AI draft',
    prompt,
    ...(rejectedText ? { contextDocument: rejectedText } : {}),
    checks,
    originId: judgmentOriginId(judgment.id),
    capturedAt: judgment.createdAt,
  });
}

// ── Completed runs and accepted Review Slips ────────────────────────────────

const RUN_TASKS: ReadonlySet<TaskId> = new Set<TaskId>([
  'review',
  'redline',
  'draft',
  'research',
  'extract',
  'summarize',
  'compare',
]);
const READ_TOOLS = new Set(['document_read', 'workspace_read', 'docx_read']);
const SECTION_RE = /(?:\bSection|\bSec\.|§)\s*(\d+(?:\.\d+)*)/gi;

function readToolText(output: unknown): string {
  if (typeof output === 'string') return output;
  const o = (output ?? {}) as { text?: unknown; content?: unknown };
  return typeof o.text === 'string' ? o.text : typeof o.content === 'string' ? o.content : '';
}

/** Keeps the paragraphs that hold the most expected terms, in document order. */
function distillContext(text: string, terms: string[]): string {
  const paragraphs = text.split(/\n\s*\n|\r?\n/).map(p => p.trim()).filter(p => p.length >= 20);
  const ranked = paragraphs
    .map((p, index) => ({ p, index, hits: terms.filter(t => appearsIn(p, t)).length }))
    .sort((a, b) => b.hits - a.hits || a.index - b.index);
  const kept: typeof ranked = [];
  let size = 0;
  for (const item of ranked) {
    if (size + item.p.length + 1 > MAX_CONTEXT_CHARS) continue;
    kept.push(item);
    size += item.p.length + 1;
  }
  return kept
    .sort((a, b) => a.index - b.index)
    .map(k => k.p)
    .join('\n');
}

/** Checks that keep the grounded points of an answer: each term is in the answer and in its source text. */
function buildGroundedChecks(answer: string, source: string): EvalCheck[] {
  const list = words(answer);
  const checks: EvalCheck[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length && checks.length < 3; i++) {
    if (!hasDigit(list[i]!)) continue;
    const variants = cleanTerms(figureVariants(list, i), 4);
    const key = variants[0]?.toLowerCase();
    // A section number has its own check below, and a bare number says nothing.
    const isReference = i > 0 && REFERENCE_WORD_RE.test(list[i - 1]!);
    if (!key || isReference || /^[\d.]+$/.test(key) || seen.has(key) || !variants.some(v => appearsIn(source, v))) continue;
    seen.add(key);
    checks.push({
      id: `key-figure-${checks.length + 1}`,
      label: `Reports the figure "${variants[0]}"`,
      kind: 'any_of_terms',
      terms: variants,
      weight: 2,
    });
  }
  const sourceSections = new Set([...source.matchAll(SECTION_RE)].map(m => m[1]!));
  const sections = [...new Set([...answer.matchAll(SECTION_RE)].map(m => m[1]!))].filter(s => sourceSections.has(s));
  if (sections.length > 0) {
    checks.push({
      id: 'cites-sections',
      label: 'Cites the sections that matter',
      kind: 'section_reference',
      terms: sections.slice(0, 4).flatMap(s => [`Section ${s}`, `§ ${s}`, `§${s}`, `Sec. ${s}`]),
      weight: 1.5,
    });
  }
  const counts = new Map<string, number>();
  for (const w of list.filter(isDistinctive).map(stripEdges)) {
    counts.set(w.toLowerCase(), (counts.get(w.toLowerCase()) ?? 0) + 1);
  }
  const keyTerms = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([w]) => w)
    .filter(w => appearsIn(source, w));
  // Each term is its own requirement: one common word must not satisfy the check for all of them.
  const terms = cleanTerms(keyTerms, 3);
  if (terms.length >= 2) {
    checks.push({
      id: 'key-terms',
      label: `Covers the key points (${terms.join(', ')})`.slice(0, 240),
      kind: 'all_of_terms',
      terms,
      weight: 1,
    });
  }
  return checks;
}

function buildRunCase(
  db: StateDb,
  workspace: WorkspaceStore,
  run: RunRecord,
  wsLocality: MatterLocality,
  unacceptedRunIds: ReadonlySet<string>,
): EvalCase | null {
  if (run.status !== 'completed' || !RUN_TASKS.has(run.task) || unacceptedRunIds.has(run.id)) return null;
  const events = db.listEvents(run.threadId).filter((e: StoredThreadEvent) => e.runId === run.id);
  const contentOf = (type: string): string => {
    const payload = events.find(e => e.type === type)?.payload as { content?: unknown } | undefined;
    return typeof payload?.content === 'string' ? payload.content.trim() : '';
  };
  const request = contentOf('user');
  const answer = contentOf('assistant');
  if (request.length < 20 || answer.length < 200) return null;

  let readText = '';
  for (const ev of events) {
    if (ev.type !== 'tool_result') continue;
    const p = ev.payload as { name?: string; output?: unknown; isError?: boolean };
    if (!p?.name || !READ_TOOLS.has(p.name) || p.isError) continue;
    readText += `${readToolText(p.output)}\n`;
  }

  const source = `${request}\n${readText}`;
  const checks = buildGroundedChecks(answer, source);
  // One weak check cannot tell two models apart.
  if (checks.length < 2) return null;

  const sources = resolveCaseSources({
    db,
    workspace,
    wsLocality,
    threadId: run.threadId,
    requireThread: true,
    floor: run.policyLocality,
  });
  const context = distillContext(
    readText,
    checks.flatMap(c => c.terms),
  );
  return buildUsageCase(
    db,
    workspace,
    wsLocality,
    sources,
    {
      title: `Your work — ${request.replace(/\s+/g, ' ').slice(0, 80)}`,
      task: run.task,
      source: 'usage_run',
      sourceLabel: 'From your completed work',
      prompt: request.slice(0, 2000),
      ...(context ? { contextDocument: context } : {}),
      checks,
      originId: runOriginId(run.id),
      capturedAt: run.finishedAt ?? run.startedAt,
    },
  );
}

/** Tests whether a model applies a position that the lawyer accepted, with its exact figures. */
function buildAcceptedSlipCase(
  db: StateDb,
  workspace: WorkspaceStore,
  approvalId: string,
  wsLocality: MatterLocality,
): EvalCase | null {
  const slip = db.getApprovalEvidence(approvalId);
  if (!slip?.approval.targetPath || slip.approval.status !== 'approved' || slip.finalContent === null) return null;
  // An edited slip is a correction, and the Disengagement Ledger covers it.
  if (slip.proposedContent !== slip.finalContent) return null;
  // Without the earlier text, old entries of the file look new.
  if (slip.baseContent === null && slip.approval.expectedVersion) return null;
  const { targetPath } = slip.approval;
  const { added } = changedLines(bodyOf(targetPath, slip.baseContent ?? ''), bodyOf(targetPath, slip.finalContent));
  if (added.length < 30) return null;
  const checks = buildGroundedChecks(added, added);
  if (checks.length < 2) return null;
  const sources = resolveApprovalSlipSources(db, workspace, slip, wsLocality, { rejected: false });
  return buildUsageCase(
    db,
    workspace,
    wsLocality,
    sources,
    {
      title: `Accepted entry — ${targetPath}`,
      task: 'review',
      source: 'usage_run',
      sourceLabel: 'From an accepted Review Slip',
      prompt:
        'The lawyer accepted the entry below. Explain to a colleague how to apply it to a new draft: state the position, each figure and limit, and what to do when the other side refuses. Keep every figure exact.',
      contextDocument: added,
      checks,
      originId: approvalOriginId(approvalId),
      capturedAt: slip.approval.decidedAt ?? slip.approval.createdAt,
    },
  );
}

/**
 * Builds benchmark cases from the user's own work: human edits and rejections in the Disengagement Ledger,
 * completed runs, and accepted Review Slips. It reads local files and databases only and calls no model.
 *
 * Privacy: each case names its source matters, so the runner can read their live locality before each
 * dispatch. Work without a source matter becomes `local_only`.
 */
export function synthesizeUsageEvalCases(
  workspace: WorkspaceStore,
  db: StateDb,
  kernel: UsageKernelSource | null,
  opts: SynthesizeUsageOptions = {},
): SynthesizeUsageResult {
  const wsLocality = opts.workspaceLocality ?? 'standard';
  const { only } = opts;
  const cases: EvalCase[] = [];
  let skippedNoEvidence = 0;
  /** One unreadable record must not stop the capture of the others. */
  const attempt = (build: () => EvalCase | null): EvalCase | null => {
    try {
      return build();
    } catch {
      return null;
    }
  };

  const judgments = !kernel
    ? []
    : only
      ? (only.judgmentIds ?? []).map(id => kernel.getJudgment(id)).filter((j): j is UsageJudgment => j !== null)
      : kernel.listJudgments({ limit: MAX_JUDGMENTS_SCANNED });
  for (const judgment of judgments) {
    if (judgment.outcome === 'accepted_as_is') {
      const accepted = attempt(() => buildAcceptedSlipCase(db, workspace, judgment.proposalId, wsLocality));
      if (accepted) cases.push(accepted);
      continue;
    }
    const built = attempt(() => buildDisengagementCase(db, workspace, kernel!, judgment, wsLocality));
    if (built) cases.push(built);
    else skippedNoEvidence += 1;
  }

  // A run waits for the decision on its Review Slip, so the slip's judgment also brings its run.
  const slipRunIds = judgments.flatMap(j => db.getApproval(j.proposalId)?.runId ?? []);
  const runs = only
    ? [...new Set([...(only.runIds ?? []), ...slipRunIds])]
        .map(id => db.getRun(id))
        .filter((r): r is RunRecord => r !== null)
    : db.listRuns();
  if (runs.length > 0) {
    // The lawyer corrected or rejected the output of these runs, or did not decide yet.
    const unacceptedRunIds = new Set(
      db.listApprovals().flatMap(a => {
        if (!a.runId) return [];
        const evidence = db.getApprovalEvidence(a.id);
        return evidence && evidence.finalContent === evidence.proposedContent ? [] : [a.runId];
      }),
    );
    for (const run of runs) {
      const built = attempt(() => buildRunCase(db, workspace, run, wsLocality, unacceptedRunIds));
      if (built) cases.push(built);
    }
  }
  return { cases: selectUsageCases(cases), skippedNoEvidence };
}
