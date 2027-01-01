// This module has no imports, so that the web bundle can use it without the schemas.

/** Longest source text before and after a citation quote. A shorter text starts or ends the file. */
export const CITATION_CONTEXT_CHARS = 240;

/**
 * How much of a finding's check ran.
 * - `complete`: the check ran.
 * - `partial`: one part of the check found a problem, but another part did not run.
 * - `not_run`: the check did not run.
 * - `error`: the model was called, but it gave no usable result.
 */
export type FindingCoverage = 'complete' | 'partial' | 'not_run' | 'error';

/** Reads the coverage markers that LawPack verifiers put in `finding.evidence`. */
export function findingCoverage(finding: {
  status: string;
  evidence?: Record<string, unknown>;
}): FindingCoverage {
  const ev = finding.evidence ?? {};
  const semantic = ev['semanticAnalysisStatus'];
  const failed = semantic === 'semantic_analysis_error';
  const missing =
    failed ||
    semantic === 'semantic_analysis_not_run' ||
    ev['analysisRun'] === false ||
    ev['qaRun'] === false;
  if (!missing) return 'complete';
  if (finding.status === 'fail') return 'partial';
  return failed ? 'error' : 'not_run';
}
