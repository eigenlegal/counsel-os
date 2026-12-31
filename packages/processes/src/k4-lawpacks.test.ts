import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyCeiling, MatterLocality, VaultKind, VaultManifest } from '@counsel-os/contracts';
import { extractRedlines, openDocx } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import { createDefaultProcessRegistries, ProcessRunner } from './index';

interface IsolatedVaultHarness {
  root: string;
  workspace: WorkspaceStore;
  kernel: KernelStore;
  runner: ProcessRunner;
  manifest: VaultManifest;
  cleanup: () => void;
}

const harnesses: IsolatedVaultHarness[] = [];

function createIsolatedVault(opts: {
  id: string;
  name: string;
  kind: VaultKind;
  principal: string;
  actorName: string;
  actorRole: string;
  locality?: MatterLocality;
  autonomyCeiling?: AutonomyCeiling;
}): IsolatedVaultHarness {
  const root = mkdtempSync(join(tmpdir(), `counsel-k4-${opts.kind}-`));
  const manifest: VaultManifest = {
    version: 1,
    id: opts.id,
    name: opts.name,
    kind: opts.kind,
    principal: opts.principal,
    defaultLocality: opts.locality ?? 'standard',
    autonomyCeiling: opts.autonomyCeiling ?? 'L2',
    defaultActor: {
      name: opts.actorName,
      role: opts.actorRole,
      jurisdiction: 'US-DE',
    },
    credentialScope: 'isolated',
    connectors: {},
    mcpServers: [],
  };
  saveVaultManifest(root, manifest);
  const workspace = new WorkspaceStore(root);
  workspace.ensureLayout();
  const kernel = new KernelStore(workspace);
  kernel.ensureVaultActor(manifest);
  const registries = createDefaultProcessRegistries();
  const runner = new ProcessRunner({
    workspace,
    kernel,
    lawPacks: registries.lawPacks,
    partnerConnectors: registries.partnerConnectors,
    vaultManifest: manifest,
    now: () => new Date('2026-06-15T12:00:00.000Z'),
  });
  const harness: IsolatedVaultHarness = {
    root,
    workspace,
    kernel,
    runner,
    manifest,
    cleanup: () => {
      kernel.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (harnesses.length > 0) {
    harnesses.pop()!.cleanup();
  }
});

describe('K4 Compiled Processes (audit.company, deal.commercial, audit.personal) in isolated vaults', () => {
  test('1. audit.company (Company Vault, local_only): detects governance, PIIA/IP, commercial, and privacy/DPA gaps, emits Positions/Clocks/Remediation Acts, and tracks L2 Disengagements', async () => {
    const companyVault = createIsolatedVault({
      id: 'synth-co-vault',
      name: 'Synthetic Meridian Corp Vault',
      kind: 'company',
      principal: 'Meridian Synthetic Robotics Inc.',
      actorName: 'Avery Morales',
      actorRole: 'General Counsel',
      locality: 'local_only',
      autonomyCeiling: 'L2',
    });

    companyVault.workspace.writeText(
      'matters/m-series-a-audit/matter.md',
      '---\ntitle: Series A Legal Audit\nlocality: local_only\ninteraction_mode: working\n---\n',
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/01-governance.md',
      [
        '# Corporate Governance Summary',
        'Certificate of Incorporation filed in Delaware on 2024-03-01.',
        'Board Consent: unsigned draft only for 2026 option grants.',
        'Annual Report Due: 2027-03-01',
        'Status: Past due on foreign qualification filing.',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/02-ip-roster.md',
      [
        '# PIIA & IP Assignment Roster',
        'Founder A: signed PIIA — contributor agrees to assign future inventions.',
        'Contractor B (Core Firmware): missing PIIA / unsigned contractor IP assignment.',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/03-vendor-msa.md',
      [
        '# Synthetic Cloud Vendor MSA',
        'Section 7. Liability: Company assumes unlimited liability for data claims.',
        'Section 9. Pricing: Customer receives most-favored-nation (MFN) pricing.',
        'Section 10. Term: Auto-renews on 2027-08-31 unless 60 days prior written notice is delivered.',
        'Section 12. Governing Law: State of [INSERT STATE].',
      ].join('\n'),
    );
    companyVault.workspace.writeText(
      'matters/m-series-a-audit/04-privacy-notes.md',
      [
        '# Privacy & Data Processing Notes',
        'DPA: missing — no executed DPA with analytics vendor.',
        'Vendor may use customer data to train AI models under standard terms.',
        'Security incident notice window: 15 days after confirmation.',
      ].join('\n'),
    );

    const view = await companyVault.runner.run({
      processId: 'audit.company',
      matterId: 'm-series-a-audit',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix).not.toBeNull();
    expect(view.run.matrix!.summary.failed).toBe(4);
    expect(view.run.matrix!.summary.blockingFailures).toBe(4);

    // Every finding cites real Facts, Norms, Remediation Acts, and a valid ProvenanceReceipt
    for (const finding of view.run.matrix!.findings) {
      expect(finding.factIds.length).toBeGreaterThan(0);
      expect(finding.normIds.length).toBe(1);
      expect(finding.provenanceReceiptHash).toMatch(/^[0-9a-f]{64}$/);
      expect(finding.remediationActs.length).toBeGreaterThan(0);
    }

    // Kernel Positions & Clocks compiled deterministically
    const positions = companyVault.kernel.listPositions({ matterId: 'm-series-a-audit' });
    expect(positions.length).toBe(4);
    const clocks = companyVault.kernel.listClocks({ matterId: 'm-series-a-audit' });
    expect(clocks.some(c => c.computedDeadline === '2027-07-02' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2027-02-14' && c.consequenceSeverity === 'penalty')).toBe(true);

    // 3 draft Remediation Acts emitted (Remediation Plan + IP Assignment Draft + Board Consent Draft)
    expect(view.acts.length).toBe(3);
    const planAct = view.acts.find(a => a.kind === 'company_audit_remediation_plan')!;
    const ipAct = view.acts.find(a => a.kind === 'ip_chain_remediation_draft')!;
    const govAct = view.acts.find(a => a.kind === 'governance_consent_draft')!;
    expect(planAct).toBeDefined();
    expect(ipAct).toBeDefined();
    expect(govAct).toBeDefined();

    // Decide L2 gate per-act: edit plan (Disengagement), approve IP pack, reject consent
    const editRes = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'edit',
      actId: planAct.id,
      editedContent: '# Revised Company Audit Remediation Plan\nPrioritize Contractor B IP assignment before Series A term sheet.\n',
      disengagementCategory: 'commercial_posture',
      rationale: 'Re-sequenced remediation timeline for financing milestone.',
    });
    expect(editRes.outcome).toBe('edited');
    expect(editRes.run.status).toBe('awaiting_approval');

    const approveIp = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'approve',
      actId: ipAct.id,
    });
    expect(approveIp.outcome).toBe('accepted_as_is');
    expect(approveIp.run.status).toBe('awaiting_approval');

    const rejectGov = companyVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-series-a-audit',
      decision: 'reject',
      actId: govAct.id,
      disengagementCategory: 'missing_context',
      rationale: 'Outside corporate counsel already preparing full charter restatement.',
    });
    expect(rejectGov.outcome).toBe('rejected');
    expect(rejectGov.run.status).toBe('completed');
    expect(rejectGov.run.gate?.status).toBe('partially_approved');

    // Disengagement rate reflects 2 disengagements out of 3 acts (66.67 per 100 runs)
    const rate = companyVault.kernel.disengagementRate('process.audit.company');
    expect(rate.totalJudgments).toBe(3);
    expect(rate.acceptedAsIs).toBe(1);
    expect(rate.edited).toBe(1);
    expect(rate.rejected).toBe(1);
    expect(rate.per100Runs).toBeCloseTo(66.67, 1);

    // Provenance chain verifies cleanly end-to-end
    const prov = verifyMatterProvenance(companyVault.workspace, 'm-series-a-audit');
    expect(prov.parseError).toBeUndefined();
    expect(prov.receipts.length).toBeGreaterThan(0);
    expect(prov.receipts.every(r => r.artifactIntegrity === 'verified' && !r.receiptTampered)).toBe(true);
  });

  test('1b. audit.company (Company Vault, L3): clean data room passes all 4 verifiers and auto-executes at L3', async () => {
    const cleanCompany = createIsolatedVault({
      id: 'synth-co-l3',
      name: 'Clean Synthetic Corp',
      kind: 'company',
      principal: 'Clean Synthetic Corp.',
      actorName: 'Jordan Lee',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });

    cleanCompany.workspace.writeText(
      'matters/m-clean-co/matter.md',
      '---\ntitle: Quarterly Clean Audit\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/governance.md',
      [
        '# Governance Folder',
        'Certificate of Incorporation and adopted Bylaws on file.',
        'Unanimous Written Consent of the Board executed 2026-01-15.',
        'Capitalization Table reconciled 2026-06-01.',
        'Annual Report Due: 2027-03-01 (good standing verified).',
      ].join('\n'),
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/ip-chain.md',
      'All founders, employees, and contractors signed PIIA agreements: each contributor hereby irrevocably assigns all inventions to the Company.',
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/commercial-msa.md',
      [
        'Aggregate liability is capped at twelve (12) months of fees paid or payable.',
        'Expiration Date: 2027-12-31 with 30 days prior written notice for non-renewal.',
        'Governing Law: State of Delaware.',
      ].join('\n'),
    );
    cleanCompany.workspace.writeText(
      'matters/m-clean-co/privacy-dpa.md',
      'Executed Data Processing Addendum (DPA) on file with published subprocessor list, 48 hours security incident breach notification, and strict prohibition on training AI models.',
    );

    const view = await cleanCompany.runner.run({
      processId: 'audit.company',
      matterId: 'm-clean-co',
    });

    expect(view.run.status).toBe('completed');
    expect(view.run.gate?.status).toBe('auto_executed');
    expect(view.run.matrix?.summary.passed).toBe(4);
    expect(view.run.matrix?.summary.failed).toBe(0);
    expect(view.judgments.length).toBe(1);
    expect(view.judgments[0]?.autonomyLevel).toBe('L3');
  });

  test('2. deal.commercial (Client Vault): wraps governed intake, OOXML tracked-changes redlining, brackets/restraint QA, round intelligence, and compiles Positions & Clocks', async () => {
    const clientVault = createIsolatedVault({
      id: 'synth-client-vault',
      name: 'Client Acme Commercial Vault',
      kind: 'client',
      principal: 'Acme Synthetic Bio LLC',
      actorName: 'Casey Patel',
      actorRole: 'Outside Commercial Counsel',
      autonomyCeiling: 'L2',
    });

    // Seed Your Practice escalation rule
    clientVault.workspace.writeText(
      'practice/practice.md',
      '# Commercial Playbook\n\n## Mandatory Escalation Triggers\n- Never accept "liquidated damages"\n',
    );

    clientVault.workspace.writeText(
      'matters/m-vendor-msa/matter.md',
      '---\ntitle: Helios Vendor MSA\ncounterparty: Helios Cloud Inc.\nlocality: standard\ninteraction_mode: working\n---\n',
    );

    const docxBytes = buildDocx({
      blocks: [
        'MASTER SERVICES AGREEMENT',
        'Section 1. Parties. This Agreement is between Acme Synthetic Bio LLC and [INSERT VENDOR ENTITY]. Effective Date: 2026-07-01.',
        'Section 3. Fees and Payment. Customer shall pay undisputed invoices Net 30 from Initial Invoice Date: 2026-07-15.',
        'Section 5. Confidentiality. Confidential Information obligations shall survive for three (3) years after expiration. Counterparty retains residual knowledge from unaided memory.',
        'Section 6. Limitation of Liability. Vendor assumes unlimited liability for all claims, plus liquidated damages for SLA misses.',
        'Section 8. Term and Renewal. Expiration Date: 2027-07-01. Agreement automatically renews unless ninety (90) days prior written notice is given.',
        'Section 10. Governing Law. This Agreement is governed by the laws of the State of Delaware.',
      ].map(p => ({ runs: [p] })),
    });
    clientVault.workspace.writeBytesExclusive('matters/m-vendor-msa/originals/helios-msa.docx', docxBytes);

    const view = await clientVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-vendor-msa',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix).not.toBeNull();

    // Intake caught RED triggers (unlimited liability, residual knowledge, practice rule "liquidated damages")
    const intakeFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-governed-intake')!;
    expect(intakeFinding.status).toBe('fail');
    expect(intakeFinding.summary).toContain('RED');

    // Bracket QA caught [INSERT VENDOR ENTITY]
    const bracketFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-brackets-and-qa')!;
    expect(bracketFinding.status).toBe('fail');
    expect(bracketFinding.summary).toContain('unresolved [bracket');

    // Obligations verifier passed & compiled 3 Kernel Clocks (renewal opt-out, confidentiality sunset, Net-30 payment)
    const oblFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-obligations-compiled')!;
    expect(oblFinding.status).toBe('pass');
    const clocks = clientVault.kernel.listClocks({ matterId: 'm-vendor-msa' });
    expect(clocks.some(c => c.computedDeadline === '2027-04-02' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2029-07-01' && c.consequenceSeverity === 'advisory')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2026-08-14' && c.consequenceSeverity === 'penalty')).toBe(true);

    // Real OOXML tracked-changes .docx redline Act was generated and opens cleanly with tracked revisions!
    const redlineAct = view.acts.find(a => a.kind === 'ooxml_tracked_redline')!;
    const memoAct = view.acts.find(a => a.kind === 'commercial_deal_obligation_package')!;
    expect(redlineAct).toBeDefined();
    expect(memoAct).toBeDefined();
    const redlineRelPath = redlineAct.artifactPaths[0]!;
    expect(redlineRelPath.endsWith('.docx')).toBe(true);

    const redlinePkg = openDocx(clientVault.workspace.readBytes(redlineRelPath));
    const extracted = extractRedlines(redlinePkg, redlineRelPath);
    expect(extracted.changes.length).toBeGreaterThanOrEqual(2);
    expect(extracted.comments.length).toBeGreaterThanOrEqual(2);

    // L2 gate: approve OOXML redline as-is, edit deal memo to log Disengagement
    const res1 = clientVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-vendor-msa',
      decision: 'approve',
      actId: redlineAct.id,
    });
    expect(res1.outcome).toBe('accepted_as_is');

    const res2 = clientVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-vendor-msa',
      decision: 'edit',
      actId: memoAct.id,
      editedContent: '# Commercial Deal Memo (Counsel Final)\nHold firm on 12-month fee cap and strike liquidated damages.\n',
      disengagementCategory: 'commercial_posture',
    });
    expect(res2.outcome).toBe('edited');
    expect(res2.run.status).toBe('completed');

    const rate = clientVault.kernel.disengagementRate('process.deal.commercial');
    expect(rate.totalJudgments).toBe(2);
    expect(rate.disengagements).toBe(1);
    expect(rate.per100Runs).toBe(50);
  });

  test('2b. deal.commercial (Company Vault, L3): clean commercial .docx compiles obligations & clocks and auto-executes at L3', async () => {
    const coDealVault = createIsolatedVault({
      id: 'synth-co-deal-l3',
      name: 'Company Deal L3 Vault',
      kind: 'company',
      principal: 'Beacon Synthetic Inc.',
      actorName: 'Samira Rivera',
      actorRole: 'Commercial Counsel',
      autonomyCeiling: 'L3',
    });

    coDealVault.workspace.writeText(
      'matters/m-clean-deal/matter.md',
      '---\ntitle: Clean Mutual MSA\ncounterparty: Northwind Labs\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    const cleanDocx = buildDocx({
      blocks: [
        'MASTER SERVICES AGREEMENT',
        'This Agreement is entered into by Beacon Synthetic Inc. and Northwind Labs effective 2026-07-01.',
        'Fees are payable Net 30 from Initial Invoice Date: 2026-07-10.',
        'Confidentiality obligations shall survive for three (3) years following expiration.',
        'Limitation of Liability: Each party aggregate liability shall not exceed twelve (12) months of fees paid or payable.',
        'Term: Expiration Date: 2027-07-01. Non-renewal requires 30 days prior written notice.',
        'Governing Law: State of Delaware.',
      ].map(p => ({ runs: [p] })),
    });
    coDealVault.workspace.writeBytesExclusive('matters/m-clean-deal/originals/clean-msa.docx', cleanDocx);

    const view = await coDealVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-clean-deal',
    });

    expect(view.run.status).toBe('completed');
    expect(view.run.gate?.status).toBe('auto_executed');
    expect(view.run.matrix?.summary.passed).toBe(4);
    expect(view.run.matrix?.summary.failed).toBe(0);
    expect(coDealVault.kernel.listClocks({ matterId: 'm-clean-deal' }).length).toBeGreaterThanOrEqual(2);
  });

  test('2c. deal.commercial (Client Vault): tracks multi-round counterparty convergence when our redline is followed by a counterparty return', async () => {
    const roundsVault = createIsolatedVault({
      id: 'synth-client-rounds',
      name: 'Client Rounds Vault',
      kind: 'client',
      principal: 'Vertex Synthetic Corp.',
      actorName: 'Dana Kim',
      actorRole: 'Commercial Counsel',
      autonomyCeiling: 'L2',
    });

    roundsVault.workspace.writeText(
      'matters/m-rounds/matter.md',
      '---\ntitle: Multi-Round MSA\ncounterparty: Summit Corp\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    const baseBytes = buildDocx({
      blocks: [
        'MASTER SERVICES AGREEMENT',
        'Section 6. Liability: Vendor assumes unlimited liability for all breaches.',
        'Section 8. Term: Expiration Date: 2027-09-01 with 30 days prior written notice.',
        'Section 10. Governing Law: State of Delaware.',
      ].map(p => ({ runs: [p] })),
    });
    const ourRedlineBytes = buildDocx({
      blocks: [
        { runs: ['MASTER SERVICES AGREEMENT'] },
        {
          runs: [
            'Section 6. Liability: Vendor assumes ',
            { text: 'unlimited liability', del: { author: 'Dana Kim', date: '2026-06-14T10:00:00Z' } },
            { text: 'liability capped at 12 months of fees', ins: { author: 'Dana Kim', date: '2026-06-14T10:00:00Z' } },
            ' for all breaches.',
          ],
        },
        { runs: ['Section 8. Term: Expiration Date: 2027-09-01 with 30 days prior written notice.'] },
        { runs: ['Section 10. Governing Law: State of Delaware.'] },
      ],
    });
    // Counterparty reverted our liability cap back to unlimited liability (diverging round!)
    const cpReturnBytes = buildDocx({
      blocks: [
        'MASTER SERVICES AGREEMENT',
        'Section 6. Liability: Vendor assumes unlimited liability for all breaches.',
        'Section 8. Term: Expiration Date: 2027-09-01 with 30 days prior written notice.',
        'Section 10. Governing Law: State of Delaware.',
      ].map(p => ({ runs: [p] })),
    });

    roundsVault.workspace.writeBytesExclusive('matters/m-rounds/originals/01-summit-msa.docx', baseBytes);
    roundsVault.workspace.writeBytesExclusive('matters/m-rounds/drafts/02-summit-msa-redline-v1.docx', ourRedlineBytes);
    roundsVault.workspace.writeBytesExclusive('matters/m-rounds/originals/03-summit-counterparty-return.docx', cpReturnBytes);

    const view = await roundsVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-rounds',
    });

    expect(view.run.status).toBe('awaiting_approval');
    const roundFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-rounds-and-restraint')!;
    expect(roundFinding.status).toBe('warn');
    expect(roundFinding.summary).toContain('Diverging');
  });

  test('3. audit.personal (Personal Vault): audits lease, employment/equity & fatal 83(b) window, insurance, and estate checklist with Clocks & isolated vault hygiene', async () => {
    const personalVault = createIsolatedVault({
      id: 'synth-personal-vault',
      name: 'Alex Synthetic Personal Vault',
      kind: 'personal',
      principal: 'Alex Synthetic',
      actorName: 'Alex Synthetic',
      actorRole: 'Individual',
      locality: 'local_only',
      autonomyCeiling: 'L2',
    });

    personalVault.workspace.writeText(
      'matters/m-2026-life-audit/matter.md',
      '---\ntitle: 2026 Personal Legal Health Audit\nlocality: local_only\ninteraction_mode: working\n---\n',
    );
    personalVault.workspace.writeText(
      'matters/m-2026-life-audit/residential-lease.md',
      [
        '# Residential Lease Agreement',
        'Landlord: Oakwood Properties LLC. Tenant: Alex Synthetic.',
        'Lease End Date: 2027-05-31.',
        'Lease automatically renews for one year unless 60 days prior written notice is given.',
        'Holdover rent of 200% of monthly rent applies after expiration.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-2026-life-audit/employment-offer-equity.md',
      [
        '# Employment Offer & Restricted Stock Grant',
        'Restricted stock early-exercise Grant Date: 2026-06-10.',
        'Vesting Commencement Date: 2026-06-01 (4-year schedule with 1-year cliff).',
        'IRC § 83(b) election has not been submitted yet.',
        'Post-termination exercise window: 90 days.',
        'Invention assignment: Employee assigns all inventions to Employer.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-2026-life-audit/insurance-declarations.md',
      [
        '# Renters & Auto Insurance Declarations Page',
        'Policy Number: SYN-88421.',
        'Personal Liability Limit: $100,000.',
        'Umbrella Coverage: None.',
        'Policy Expiration Date: 2026-11-15.',
      ].join('\n'),
    );
    personalVault.workspace.writeText(
      'matters/m-2026-life-audit/estate-checklist.md',
      [
        '# Personal Estate Checklist',
        '- [x] Beneficiary designations updated on 401(k)',
        '- [ ] Last Will and Testament: not completed',
        '- [ ] Durable Financial Power of Attorney: missing',
        '- [ ] Advance Healthcare Directive: pending',
      ].join('\n'),
    );

    const view = await personalVault.runner.run({
      processId: 'audit.personal',
      matterId: 'm-2026-life-audit',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.matrix).not.toBeNull();
    expect(view.run.matrix!.summary.totalFindings).toBe(4);
    expect(view.run.matrix!.summary.failed).toBeGreaterThanOrEqual(2);

    // Fatal 30-day IRC § 83(b) Clock + 1-year vesting cliff + lease opt-out + insurance renewal
    const clocks = personalVault.kernel.listClocks({ matterId: 'm-2026-life-audit' });
    const clock83b = clocks.find(c => c.consequenceSeverity === 'fatal');
    expect(clock83b).toBeDefined();
    expect(clock83b!.computedDeadline).toBe('2026-07-10'); // 2026-06-10 + 30 days
    expect(clocks.some(c => c.computedDeadline === '2027-06-01' && c.consequenceSeverity === 'forfeiture')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2027-04-01' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2026-10-16' && c.consequenceSeverity === 'penalty')).toBe(true);

    // Urgent § 83(b) Filing Checklist + Personal Action Plan drafted
    expect(view.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);
    expect(view.acts.some(a => a.kind === 'personal_legal_action_plan')).toBe(true);

    // Approve all acts at L2 gate
    const approved = personalVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-2026-life-audit',
      decision: 'approve',
    });
    expect(approved.run.status).toBe('completed');
    expect(approved.outcome).toBe('accepted_as_is');
    const prov = verifyMatterProvenance(personalVault.workspace, 'm-2026-life-audit');
    expect(prov.parseError).toBeUndefined();
    expect(prov.receipts.length).toBeGreaterThan(0);
    expect(prov.receipts.every(r => r.artifactIntegrity === 'verified' && !r.receiptTampered)).toBe(true);
  });

  test('3b. audit.personal (Personal Vault, L3): clean personal folder with filed 83(b), umbrella policy, and complete estate checklist auto-executes at L3', async () => {
    const cleanPersonal = createIsolatedVault({
      id: 'synth-pers-l3',
      name: 'Clean Personal Vault',
      kind: 'personal',
      principal: 'Riley Synthetic',
      actorName: 'Riley Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    cleanPersonal.workspace.writeText(
      'matters/m-clean-pers/matter.md',
      '---\ntitle: Clean Personal Checkup\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    cleanPersonal.workspace.writeText(
      'matters/m-clean-pers/lease.md',
      'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
    );
    cleanPersonal.workspace.writeText(
      'matters/m-clean-pers/employment.md',
      [
        'Employment Agreement & Restricted Stock Grant.',
        'Grant Date: 2026-05-01. Vesting Commencement Date: 2026-05-01.',
        'IRC § 83(b) election timely filed with IRS via certified mail on 2026-05-10.',
        'Invention assignment includes Cal. Lab. Code § 2870 outside inventions carve-out and no non-compete.',
      ].join('\n'),
    );
    cleanPersonal.workspace.writeText(
      'matters/m-clean-pers/insurance.md',
      'Homeowners, Auto, and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
    );
    cleanPersonal.workspace.writeText(
      'matters/m-clean-pers/estate.md',
      [
        '- [x] Executed Revocable Living Trust and Last Will',
        '- [x] Executed Durable Financial Power of Attorney',
        '- [x] Executed Advance Healthcare Directive',
        '- [x] Verified Beneficiary Designations on all retirement accounts',
      ].join('\n'),
    );

    const view = await cleanPersonal.runner.run({
      processId: 'audit.personal',
      matterId: 'm-clean-pers',
    });

    expect(view.run.status).toBe('completed');
    expect(view.run.gate?.status).toBe('auto_executed');
    expect(view.run.matrix?.summary.passed).toBe(4);
    expect(view.run.matrix?.summary.failed).toBe(0);
    expect(cleanPersonal.kernel.listClocks({ matterId: 'm-clean-pers' }).length).toBeGreaterThanOrEqual(4);
  });

  test('4. Hard cross-vault isolation: running all 3 processes in separate company, client, and personal vaults produces zero cross-vault leakage', async () => {
    const co = createIsolatedVault({
      id: 'iso-co',
      name: 'Iso Company',
      kind: 'company',
      principal: 'Iso Co',
      actorName: 'Co GC',
      actorRole: 'GC',
    });
    const cl = createIsolatedVault({
      id: 'iso-client',
      name: 'Iso Client',
      kind: 'client',
      principal: 'Iso Client',
      actorName: 'Client Counsel',
      actorRole: 'Outside Counsel',
    });
    const pe = createIsolatedVault({
      id: 'iso-personal',
      name: 'Iso Personal',
      kind: 'personal',
      principal: 'Iso Individual',
      actorName: 'Iso Individual',
      actorRole: 'Owner',
    });

    co.workspace.writeText('matters/m-co/matter.md', '---\ntitle: Co Audit\n---\n');
    co.workspace.writeText('matters/m-co/corp.md', 'Certificate of Incorporation filed. Annual Report Due: 2027-03-01.');

    cl.workspace.writeText('matters/m-cl/matter.md', '---\ntitle: Client Deal\n---\n');
    cl.workspace.writeText(
      'matters/m-cl/msa.md',
      'Commercial Agreement between Client and Vendor. Expiration Date: 2027-09-01. Governing Law: New York. Aggregate liability capped at 12 months of fees.',
    );

    pe.workspace.writeText('matters/m-pe/matter.md', '---\ntitle: Personal Audit\n---\n');
    pe.workspace.writeText(
      'matters/m-pe/equity.md',
      'Restricted stock Grant Date: 2026-06-12. IRC § 83(b) not yet filed.',
    );

    const [rCo, rCl, rPe] = await Promise.all([
      co.runner.run({ processId: 'audit.company', matterId: 'm-co' }),
      cl.runner.run({ processId: 'deal.commercial', matterId: 'm-cl' }),
      pe.runner.run({ processId: 'audit.personal', matterId: 'm-pe' }),
    ]);

    expect(rCo.run.vaultId).toBe('iso-co');
    expect(rCl.run.vaultId).toBe('iso-client');
    expect(rPe.run.vaultId).toBe('iso-personal');

    // Verify each vault's kernel store contains ONLY its own matter's positions & clocks
    expect(co.kernel.listPositions().every(p => p.matterId === 'm-co')).toBe(true);
    expect(cl.kernel.listPositions().every(p => p.matterId === 'm-cl')).toBe(true);
    expect(pe.kernel.listPositions().every(p => p.matterId === 'm-pe')).toBe(true);

    expect(co.kernel.listClocks().some(c => c.matterId === 'm-pe' || c.matterId === 'm-cl')).toBe(false);
    expect(cl.kernel.listClocks().some(c => c.matterId === 'm-co' || c.matterId === 'm-pe')).toBe(false);
    expect(pe.kernel.listClocks().some(c => c.matterId === 'm-co' || c.matterId === 'm-cl')).toBe(false);
  });
});
