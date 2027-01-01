import { findingCoverage } from '@counsel-os/contracts/process-coverage';
import type {
  ProcessClockView,
  ProcessFindingView,
  ProcessPreflightView,
  ProofGapCitationView,
} from '../useProcessRunner';

export type BadgeTone = 'local' | 'danger' | 'warning' | 'neutral' | 'enterprise';

export interface StatusBadge {
  label: string;
  tone: BadgeTone;
}

/** Badges for a finding. A check that did not run never looks like a pass or a normal warning. */
export function findingStatusBadges(finding: Pick<ProcessFindingView, 'status' | 'evidence'>): StatusBadge[] {
  const coverage = findingCoverage(finding);
  if (coverage === 'error') {
    return [
      { label: 'Not Run · Model Error', tone: 'warning' },
      { label: 'Needs Review', tone: 'warning' },
    ];
  }
  if (coverage === 'not_run') {
    return [
      { label: 'Not Run', tone: 'warning' },
      { label: 'Needs Review', tone: 'warning' },
    ];
  }
  const partial: StatusBadge[] = coverage === 'partial' ? [{ label: 'Part Not Run', tone: 'warning' }] : [];
  if (finding.status === 'fail') return [{ label: 'Gap', tone: 'danger' }, ...partial];
  if (finding.status === 'warn') return [{ label: 'Needs Review', tone: 'warning' }];
  if (finding.status === 'pass') return [{ label: 'Pass', tone: 'local' }];
  return [{ label: 'Not Applicable', tone: 'neutral' }];
}

export function didNotRun(finding: Pick<ProcessFindingView, 'status' | 'evidence'>): boolean {
  const coverage = findingCoverage(finding);
  return coverage === 'not_run' || coverage === 'error';
}

export interface MatrixCounts {
  passed: number;
  gaps: number;
  needsReview: number;
  notRun: number;
}

/** Each finding is in one group only, so the groups add up to the number of applicable findings. */
export function countFindings(findings: readonly Pick<ProcessFindingView, 'status' | 'evidence'>[]): MatrixCounts {
  const counts: MatrixCounts = { passed: 0, gaps: 0, needsReview: 0, notRun: 0 };
  for (const f of findings) {
    if (didNotRun(f)) counts.notRun += 1;
    else if (f.status === 'pass') counts.passed += 1;
    else if (f.status === 'fail') counts.gaps += 1;
    else if (f.status === 'warn') counts.needsReview += 1;
  }
  return counts;
}

export type ClockDateState = 'unconfirmed' | 'confirmed' | 'corrected' | 'rejected' | 'replaced' | 'computed';

/** Reads the state of a Clock's date. Only an Actor's decision can make it `confirmed`. */
export function clockDateState(clock: Pick<ProcessClockView, 'status' | 'computedDeadline' | 'metadata'>): ClockDateState {
  const m = clock.metadata ?? {};
  if (m['dateRejected'] === true) return 'rejected';
  if (clock.status === 'superseded') return 'replaced';
  if (m['dateConfirmed'] === true) {
    return typeof m['extractedDeadline'] === 'string' && m['extractedDeadline'] !== clock.computedDeadline
      ? 'corrected'
      : 'confirmed';
  }
  const fromText =
    m['dateConfirmed'] === false || m['dateSource'] === 'document_text' || m['requiresDateConfirmation'] === true;
  return fromText ? 'unconfirmed' : 'computed';
}

/** Selects the quotes that support a Clock: first the quotes for dates and notices in its source. */
export function citationsForClock(
  clock: Pick<ProcessClockView, 'id' | 'metadata'>,
  findings: readonly Pick<ProcessFindingView, 'clockIds' | 'citations'>[],
): ProofGapCitationView[] {
  const sourceFactId = clock.metadata?.['sourceFactId'];
  const byText = new Map<string, ProofGapCitationView>();
  for (const f of findings) {
    if (!f.clockIds?.includes(clock.id)) continue;
    for (const c of f.citations ?? []) {
      if (typeof sourceFactId === 'string' && c.factId !== sourceFactId) continue;
      byText.set(`${c.factId}:${c.quote}`, c);
    }
  }
  const all = [...byText.values()];
  // `claim` is a field name of the extraction schema. It is not document text.
  const dated = all.filter(c => /date|notice|deadline|expir|grant/i.test(c.claim ?? ''));
  return dated.length > 0 ? dated : all;
}

/** `governance.filingDeadlines` -> `Governance › filing deadlines` */
export function claimLabel(claim: string): string {
  const words = claim
    .split('.')
    .map(p =>
      p
        .replace(/Citations?$/, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase(),
    )
    .filter(Boolean)
    .join(' › ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ModelNotice {
  tone: 'ok' | 'warning';
  title: string;
  detail: string;
  needsSetup: boolean;
}

/** True only when the screen shows a complete model check, so a run never uses a model that it did not show. */
export function canRunWithPreflight(p: Pick<ProcessPreflightView, 'code'> | null): boolean {
  return p !== null && ['ready', 'no_provider', 'no_allowed_provider'].includes(p.code);
}

/** Explains which model will read the documents, or why no model can. */
export function describePreflight(p: ProcessPreflightView): ModelNotice {
  const onlyMechanical =
    'You can still run the checks that do not need a model. All other findings will show "Not Run".';
  if (p.code === 'ready' && p.selected) {
    if (p.selected.locality === 'local') {
      if (p.localServerReachable === false) {
        return {
          tone: 'warning',
          title: `${p.selected.id} does not answer`,
          detail: `The local model server is not running. Start it (for example Ollama or LM Studio), then check again. ${onlyMechanical}`,
          needsSetup: true,
        };
      }
      return {
        tone: 'ok',
        title: `${p.selected.id} will read this matter`,
        detail: 'The model runs on this computer. Document text stays here.',
        needsSetup: false,
      };
    }
    return {
      tone: 'ok',
      title: `${p.selected.id} will read this matter`,
      detail: 'This is a cloud model. The run sends the document text of this matter to it.',
      needsSetup: false,
    };
  }
  if (p.code === 'requested_provider_blocked' || p.code === 'requested_provider_unknown') {
    return {
      tone: 'warning',
      title: 'The selected model cannot read this matter',
      detail: `${p.reason ?? ''} Select a different model.`.trim(),
      needsSetup: false,
    };
  }
  if (p.code === 'matter_not_permitted') {
    return {
      tone: 'warning',
      title: 'You cannot run a process on this matter',
      detail: p.reason ?? 'The access policy of this matter blocks it.',
      needsSetup: false,
    };
  }
  const setup =
    p.effectiveLocality === 'local_only'
      ? 'This matter stays on your computer. Set up a local model, such as Ollama or LM Studio.'
      : p.effectiveLocality === 'enterprise_only'
        ? 'This matter permits only local models and enterprise cloud models. Set up one of them.'
        : 'Set up a cloud model or a local model.';
  return {
    tone: 'warning',
    title: p.code === 'no_provider' ? 'No AI model is set up' : 'No permitted model is set up for this matter',
    detail: `${setup} ${onlyMechanical}`,
    needsSetup: true,
  };
}
