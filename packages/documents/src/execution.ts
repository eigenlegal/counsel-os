import { basename } from 'node:path';
import { scanDocxBrackets, type BracketScanReport } from './brackets';
import { checkDocx, type CheckReport } from './docx/check';
import { cleanProposal } from './docx/clean-proposal';
import { commentCount, stripAllComments } from './docx/comments';
import { commentsOf } from './docx/model';
import { openDocx } from './docx/package';
import { applyRedlines, type RedlineItem, type RedlineResult } from './docx/redline';

export interface ExecutionPackageResult {
  redlineBytes: Uint8Array;
  cleanBytes: Uint8Array;
  redlineFileName: string;
  cleanFileName: string;
  redlineStats: RedlineResult['stats'];
  applied: number;
  skipped: RedlineResult['skipped'];
  redlineCommentsCount: number;
  cleanCommentsCount: number;
  brackets: BracketScanReport;
  qa: CheckReport;
  readyToSign: boolean;
}

/**
 * Strips trailing draft/redline noise (`-redline-2026-12-25`, `(JW REDLINE)`, `(1)`,
 * trailing `- Draft` / `_v2`) from a `.docx` filename while preserving substantive
 * middle words like `Vendor_Internal_Controls_Agreement` or `(Final Settlement)` (L1).
 */
export function cleanExternalStem(rawPathOrName: string, customBaseName?: string): string {
  const source = (customBaseName?.trim() || basename(rawPathOrName)).replace(/\.docx$/i, '');
  let cleaned = source
    .replace(/\s*\(\d+\)\s*$/g, '')
    .replace(/\s*\(\s*(?:[A-Z]{1,4}\s+)?(?:redline|compare|markup|clean|draft|wip)\s*\)\s*$/gi, '')
    .replace(/[-_ ]+(?:redline|compare|markup|draft|wip)(?:[-_ ]+\d{4}-\d{2}-\d{2})?(?:[-_ ]*v\d+)?$/gi, '')
    .trim()
    .replace(/[-_ ]+v\d+(?:\.\d+)?$/i, '')
    .replace(/_/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // One more pass in case both a trailing `(Clean)` and trailing `- Draft` were present
  cleaned = cleaned
    .replace(/\s*\(\s*(?:[A-Z]{1,4}\s+)?(?:redline|compare|markup|clean|draft|wip)\s*\)\s*$/gi, '')
    .replace(/[-_ ]+v\d+(?:\.\d+)?$/i, '')
    .trim();
  return (cleaned || 'Agreement').slice(0, 90);
}

function localDateIso(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Generates a paired **Tracked-Changes Redline `.docx`** AND **Clean Execution `.docx`**
 * from a revision-free original document:
 * - Preserves `cleanProposal`'s strict safety invariant (never silently accepts pre-existing revisions).
 * - Strips ALL margin comments (both newly added and pre-existing) from the Clean Execution copy
 *   so internal/privileged notes can NEVER leak into a signature copy (C1).
 * - Runs deterministic Pre-Send Gate checks (`scanDocxBrackets`, `checkDocx`, zero skipped edits,
 *   zero remaining comments in Clean copy) before setting `readyToSign = true` (C1, H1).
 */
export function buildExecutionPackage(
  originalBytes: Uint8Array,
  items: RedlineItem[],
  opts: {
    originalPath: string;
    author?: string;
    externalBaseName?: string;
    date?: Date;
  },
): ExecutionPackageResult {
  if (items.length === 0) {
    throw new Error('At least one redline item is required to build a paired redline + clean execution package.');
  }

  const author = (opts.author ?? 'Counsel OS').trim() || 'Counsel OS';
  const dateStr = localDateIso(opts.date ?? new Date());
  const stem = cleanExternalStem(opts.originalPath, opts.externalBaseName);

  // M2: Enforce a single consistent author across all items so cleanProposal never falsely rejects mixed authors.
  const normalizedItems: RedlineItem[] = items.map(item => {
    const { author: _ignored, ...rest } = item;
    return rest;
  });

  // 1. Apply tracked-changes redlines onto a fresh copy of the original
  const redlinePkg = openDocx(originalBytes);
  const redlineRes = applyRedlines(redlinePkg, normalizedItems, { track: true, defaultAuthor: author });
  if (redlineRes.applied.length === 0) {
    throw new Error(
      `No edits matched the document (${redlineRes.skipped.length} skipped). Verify verbatim text before generating an execution package.`,
    );
  }
  const redlineBytes = redlinePkg.save();
  const redlineCommentsCount = commentCount(openDocx(redlineBytes));

  // 2. Produce the verified clean execution version via cleanProposal (refuses pre-existing revisions!)
  const cleanPkg = openDocx(redlineBytes);
  cleanProposal(openDocx(originalBytes), cleanPkg, author);
  // C1: Strip ALL margin comments, anchors, rels, and content-types from the Clean Execution copy!
  stripAllComments(cleanPkg);
  const cleanBytes = cleanPkg.save();

  const redlineFileName = `${stem} - Redline (${dateStr}).docx`;
  const cleanFileName = `${stem} - Clean Execution (${dateStr}).docx`;

  // 3. Deterministic Pre-Send Gate checks on the clean execution document
  const verifyPkg = openDocx(cleanBytes);
  const cleanCommentsCount = commentsOf(verifyPkg).length + commentCount(verifyPkg);
  if (cleanCommentsCount > 0) {
    throw new Error('Clean execution copy failed comment-stripping verification. No file was saved.');
  }
  const brackets = scanDocxBrackets(verifyPkg, cleanFileName);
  const qa = checkDocx(verifyPkg, cleanFileName);
  const qaErrors = qa.findings.filter(f => f.severity === 'error').length;
  // C1 + H1: Ready to send ONLY when 0 skipped edits, 0 open brackets, 0 QA errors, and 0 comments in clean copy!
  const readyToSign =
    redlineRes.skipped.length === 0 &&
    brackets.count === 0 &&
    qaErrors === 0 &&
    cleanCommentsCount === 0;

  return {
    redlineBytes,
    cleanBytes,
    redlineFileName,
    cleanFileName,
    redlineStats: redlineRes.stats,
    applied: redlineRes.applied.length,
    skipped: redlineRes.skipped,
    redlineCommentsCount,
    cleanCommentsCount,
    brackets,
    qa,
    readyToSign,
  };
}
