import { describe, expect, test } from 'bun:test';
import {
  computeAutonomyReadiness,
  formatGatePauseReason,
  isProcessSupportedForVault,
  isTextEditableArtifact,
  sortProcessesForVault,
} from './ProcessProofPanel';
import type { DisengagementRateView, ProcessSummaryView } from '../useProcessRunner';

const SAMPLE_PROCESSES: ProcessSummaryView[] = [
  {
    processId: 'synthetic.compliance_review',
    name: 'Synthetic Review',
    description: 'Reference',
    taskClass: 'process.synthetic.compliance_review',
    supportedVaultKinds: ['company', 'client', 'personal'],
    lawPackId: 'synthetic.reference',
    lawPackVersion: '1.0.0',
    domain: 'commercial_compliance',
    normSourceCount: 1,
    clockRuleCount: 1,
    verifierCount: 3,
    artifactGeneratorCount: 1,
  },
  {
    processId: 'audit.personal',
    name: 'Personal Audit',
    description: 'Personal',
    taskClass: 'process.audit.personal',
    supportedVaultKinds: ['personal'],
    lawPackId: 'personal.audit',
    lawPackVersion: '1.0.0',
    domain: 'personal_legal_audit',
    normSourceCount: 1,
    clockRuleCount: 4,
    verifierCount: 4,
    artifactGeneratorCount: 2,
  },
  {
    processId: 'deal.commercial',
    name: 'Commercial Deal',
    description: 'Commercial',
    taskClass: 'process.deal.commercial',
    supportedVaultKinds: ['company', 'client'],
    lawPackId: 'commercial.deal',
    lawPackVersion: '1.0.0',
    domain: 'commercial_deals',
    normSourceCount: 1,
    clockRuleCount: 3,
    verifierCount: 4,
    artifactGeneratorCount: 2,
  },
  {
    processId: 'audit.company',
    name: 'Company Audit',
    description: 'Company',
    taskClass: 'process.audit.company',
    supportedVaultKinds: ['company'],
    lawPackId: 'company.audit',
    lawPackVersion: '1.0.0',
    domain: 'corporate_audit',
    normSourceCount: 1,
    clockRuleCount: 2,
    verifierCount: 4,
    artifactGeneratorCount: 3,
  },
];

describe('ProcessProofPanel helpers', () => {
  test('sortProcessesForVault prioritizes matching vault kind and puts synthetic reference last', () => {
    const forCompany = sortProcessesForVault(SAMPLE_PROCESSES, 'company').map(p => p.processId);
    expect(forCompany.slice(0, 2)).toEqual(['audit.company', 'deal.commercial']);
    expect(forCompany[forCompany.length - 1]).toBe('synthetic.compliance_review');

    const forClient = sortProcessesForVault(SAMPLE_PROCESSES, 'client').map(p => p.processId);
    expect(forClient[0]).toBe('deal.commercial');

    const forPersonal = sortProcessesForVault(SAMPLE_PROCESSES, 'personal').map(p => p.processId);
    expect(forPersonal[0]).toBe('audit.personal');
  });

  test('isTextEditableArtifact allows markdown/text/json and blocks binary .docx/.pdf', () => {
    expect(isTextEditableArtifact('matters/m1/processes/r1/remediations/plan.md')).toBe(true);
    expect(isTextEditableArtifact('matters/m1/processes/r1/proof-gap-matrix.json')).toBe(true);
    expect(isTextEditableArtifact('matters/m1/processes/r1/remediations/msa-redline.docx')).toBe(false);
    expect(isTextEditableArtifact('matters/m1/brief.pdf')).toBe(false);
    expect(isTextEditableArtifact(null)).toBe(false);
  });

  test('computeAutonomyReadiness classifies empty, L2, L3 candidate, and high-intervention rates', () => {
    expect(computeAutonomyReadiness(null).label).toBe('Collecting L2 Miles');

    const l3Ready: DisengagementRateView = {
      taskClass: 'all',
      window: { from: null, to: '2026-06-15T00:00:00.000Z', days: null },
      totalJudgments: 20,
      judgedRuns: 20,
      acceptedAsIs: 20,
      edited: 0,
      rejected: 0,
      disengagements: 0,
      disengagementRate: 0,
      per100Runs: 0,
      verifierPassRate: 1,
      byCategory: {},
      byAutonomyLevel: { L2: 20, L3: 0 },
      byTaskClass: [],
    };
    expect(computeAutonomyReadiness(l3Ready).label).toBe('L3 Graduation Candidate');

    const highIntervention: DisengagementRateView = {
      ...l3Ready,
      acceptedAsIs: 10,
      edited: 6,
      rejected: 4,
      disengagements: 10,
      disengagementRate: 0.5,
      per100Runs: 50,
    };
    expect(computeAutonomyReadiness(highIntervention).label).toBe('High Intervention Rate');
  });

  test('formatGatePauseReason returns human-readable explanations', () => {
    expect(formatGatePauseReason('evidence_drifted')).toContain('drift');
    expect(formatGatePauseReason('autonomy_ceiling_below_L3')).toContain('L3');
    expect(formatGatePauseReason('process_requires_human_review')).toContain('L2 Safety Driver');
    expect(formatGatePauseReason('incomplete_evidence')).toContain('evidence');
  });

  test('isProcessSupportedForVault enforces supportedVaultKinds for Run button gating', () => {
    const byId = new Map(SAMPLE_PROCESSES.map(p => [p.processId, p]));
    expect(isProcessSupportedForVault(byId.get('audit.company'), 'company')).toBe(true);
    expect(isProcessSupportedForVault(byId.get('audit.company'), 'client')).toBe(false);
    expect(isProcessSupportedForVault(byId.get('audit.company'), 'personal')).toBe(false);

    expect(isProcessSupportedForVault(byId.get('deal.commercial'), 'company')).toBe(true);
    expect(isProcessSupportedForVault(byId.get('deal.commercial'), 'client')).toBe(true);
    expect(isProcessSupportedForVault(byId.get('deal.commercial'), 'personal')).toBe(false);

    expect(isProcessSupportedForVault(byId.get('audit.personal'), 'personal')).toBe(true);
    expect(isProcessSupportedForVault(byId.get('audit.personal'), 'company')).toBe(false);
    expect(isProcessSupportedForVault(byId.get('audit.personal'), 'client')).toBe(false);
    expect(isProcessSupportedForVault(null, 'personal')).toBe(false);
  });
});
