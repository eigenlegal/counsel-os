import { basename } from 'node:path';
import { scanDocxBrackets, type BracketScanReport } from './brackets';
import { checkDocx, type CheckReport } from './docx/check';
import { cleanProposal } from './docx/clean-proposal';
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
  brackets: BracketScanReport;
  qa: CheckReport;
  readyToSign: boolean;
}

/**
 * Strips internal draft noise (`v4`, `(1)`, `-redline-2026-12-25`, `draft`) from a
 * `.docx` filename so external files sent to clients or counterparties have crisp,
 * professional names.
 */
export function cleanExternalStem(rawPathOrName: string, customBaseName?: string): string {
  const source = (customBaseName?.trim() || basename(rawPathOrName)).replace(/\.docx$/i, '');
  const cleaned = source
    .replace(/\s*\(\d+\)\s*/g, ' ')
    .replace(/\s*\([^)]*(?:redline|compare|clean|draft|wip|internal|final)[^)]*\)\s*/gi, ' ')
    .replace(/[-_ ]+(?:redline|compare|draft|wip|internal)(?:[-_ ]+\d{4}-\d{2}-\d{2})?(?:[-_ ]*v\d+)?/gi, '')
    .trim()
    .replace(/[-_ ]+v\d+(?:\.\d+)?$/i, '')
    .replace(/_/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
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
 * from a revision-free original document, preserving `cleanProposal`'s strict safety
 * invariant (never silently accepts pre-existing third-party tracked revisions), and
 * runs deterministic Pre-Send Gate checks (`scanDocxBrackets` + `checkDocx`) on the
 * clean execution copy.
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

  // 1. Apply tracked-changes redlines onto a fresh copy of the original
  const redlinePkg = openDocx(originalBytes);
  const redlineRes = applyRedlines(redlinePkg, items, { track: true, defaultAuthor: author });
  if (redlineRes.applied.length === 0) {
    throw new Error(
      `No edits matched the document (${redlineRes.skipped.length} skipped). Verify verbatim text before generating an execution package.`,
    );
  }
  const redlineBytes = redlinePkg.save();

  // 2. Produce the verified clean execution version via cleanProposal (refuses pre-existing third-party revisions!)
  const cleanPkg = openDocx(redlineBytes);
  cleanProposal(openDocx(originalBytes), cleanPkg, author);
  const cleanBytes = cleanPkg.save();

  const redlineFileName = `${stem} - Redline (${dateStr}).docx`;
  const cleanFileName = `${stem} - Clean Execution (${dateStr}).docx`;

  // 3. Deterministic Pre-Send Gate checks on the clean execution document
  const verifyPkg = openDocx(cleanBytes);
  const brackets = scanDocxBrackets(verifyPkg, cleanFileName);
  const qa = checkDocx(verifyPkg, cleanFileName);
  const qaErrors = qa.findings.filter(f => f.severity === 'error').length;
  const readyToSign = brackets.count === 0 && qaErrors === 0;

  return {
    redlineBytes,
    cleanBytes,
    redlineFileName,
    cleanFileName,
    redlineStats: redlineRes.stats,
    applied: redlineRes.applied.length,
    skipped: redlineRes.skipped,
    brackets,
    qa,
    readyToSign,
  };
}
