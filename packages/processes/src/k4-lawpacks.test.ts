import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyCeiling, MatterLocality, VaultKind, VaultManifest } from '@counsel-os/contracts';
import { applyRedlines, extractRedlines, openDocx, paragraphViews } from '@counsel-os/documents';
import { buildDocx } from '@counsel-os/documents/testing';
import { KernelStore } from '@counsel-os/kernel';
import { saveVaultManifest } from '@counsel-os/platform';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import { COMMERCIAL_DEAL_LAWPACK, createDefaultProcessRegistries, ProcessRunner } from './index';
import { buildDeterministicRedlineOps } from './lawpacks/commercial-deal';
import { extractAffirmative83bFilingDates, hasAffirmative83bFilingEvidence } from './lawpacks/personal-audit';
import { extractNoticeWindow, parseDateToIso } from './lawpacks/shared';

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

  test('1b. audit.company (Company Vault, L3): clean data room caps prose-only evidence at WARN ("Found — Confirm") with 0 remediation drafts and pauses at L2 review', async () => {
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

    // Prose-only evidence in audit.company is capped at WARN ("Found — Confirm"), never PASS,
    // with 0 failures and 0 spurious remediation drafts.
    expect(view.run.matrix?.summary.passed).toBe(0);
    expect(view.run.matrix?.summary.warned).toBe(4);
    expect(view.run.matrix?.summary.failed).toBe(0);
    for (const f of view.run.matrix!.findings) {
      expect(f.status).toBe('warn');
      expect(f.title.toLowerCase()).toContain('confirm');
      expect(f.evidence?.['proseConfirmOnly']).toBe(true);
    }
    expect(view.acts.length).toBe(0);
    // Prose-based audits never auto-execute unattended at L3: pause cleanly for Safety Driver sign-off
    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');

    const cleared = cleanCompany.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-clean-co',
      decision: 'approve',
    });
    expect(cleared.run.status).toBe('completed');
    expect(cleared.outcome).toBe('accepted_as_is');
    expect(cleared.judgments.length).toBe(1);
    expect(cleared.judgments[0]?.autonomyLevel).toBe('L2');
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

    // Obligations verifier compiled 3 Kernel Clocks and flags unconfirmed text-parsed dates ("confirm this date")
    const oblFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-obligations-compiled')!;
    expect(oblFinding.status).toBe('warn');
    expect(oblFinding.title.toLowerCase()).toContain('confirm');
    expect(oblFinding.summary.toLowerCase()).toContain('confirm this date');
    const clocks = clientVault.kernel.listClocks({ matterId: 'm-vendor-msa' });
    expect(clocks.some(c => c.computedDeadline === '2027-04-02' && c.consequenceSeverity === 'auto_renew')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2029-07-01' && c.consequenceSeverity === 'advisory')).toBe(true);
    expect(clocks.some(c => c.computedDeadline === '2026-08-14' && c.consequenceSeverity === 'penalty')).toBe(true);
    for (const clk of clocks) {
      expect(clk.metadata?.['dateSource']).toBe('document_text');
      expect(clk.metadata?.['dateConfirmed']).toBe(false);
    }

    // Real OOXML .docx redline Act was generated: comment-only by default when representedSide is unknown (0 text mutations!)
    const redlineAct = view.acts.find(a => a.kind === 'ooxml_tracked_redline')!;
    const memoAct = view.acts.find(a => a.kind === 'commercial_deal_obligation_package')!;
    expect(redlineAct).toBeDefined();
    expect(memoAct).toBeDefined();
    const redlineRelPath = redlineAct.artifactPaths[0]!;
    expect(redlineRelPath.endsWith('.docx')).toBe(true);

    const redlinePkg = openDocx(clientVault.workspace.readBytes(redlineRelPath));
    const extracted = extractRedlines(redlinePkg, redlineRelPath);
    expect(extracted.changes.length).toBe(0);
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

  test('2b. deal.commercial (Company Vault, L3): clean commercial .docx passes deterministic checks, flags text-parsed Clock dates as "confirm this date" (WARN), and confirms them on L2 approval', async () => {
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

    expect(view.run.matrix?.summary.passed).toBe(3);
    expect(view.run.matrix?.summary.warned).toBe(1);
    expect(view.run.matrix?.summary.failed).toBe(0);
    expect(view.acts.length).toBe(0);
    const oblFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-obligations-compiled')!;
    expect(oblFinding.status).toBe('warn');
    expect(oblFinding.summary.toLowerCase()).toContain('confirm this date');
    const preClocks = coDealVault.kernel.listClocks({ matterId: 'm-clean-deal' });
    expect(preClocks.length).toBeGreaterThanOrEqual(2);
    expect(preClocks.every(c => c.metadata?.['dateConfirmed'] === false)).toBe(true);
    // Prose-parsed commercial clocks pause cleanly at L2 even in L3 vaults
    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');

    const cleared = coDealVault.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-clean-deal',
      decision: 'approve',
    });
    expect(cleared.run.status).toBe('completed');
    expect(cleared.outcome).toBe('accepted_as_is');
    // After human acceptance at L2 gate, text-parsed Clocks are marked confirmed
    const postClocks = coDealVault.kernel.listClocks({ matterId: 'm-clean-deal' });
    expect(postClocks.every(c => c.metadata?.['dateConfirmed'] === true)).toBe(true);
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

  test('3b. audit.personal (Personal Vault, L3): clean personal folder caps every text-only result at WARN ("found, confirm"), flags all Clock dates as "confirm this date", emits 0 drafts, and pauses at L2', async () => {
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

    // Every text-only check in audit.personal is capped at WARN ("found, confirm"), never green PASS
    expect(view.run.matrix?.summary.passed).toBe(0);
    expect(view.run.matrix?.summary.warned).toBe(4);
    expect(view.run.matrix?.summary.failed).toBe(0);
    for (const f of view.run.matrix!.findings) {
      expect(f.status).toBe('warn');
      expect(f.title.toLowerCase()).toContain('confirm');
      expect(f.evidence?.['proseConfirmOnly']).toBe(true);
      if (f.clockIds.length > 0) {
        expect(f.summary.toLowerCase()).toContain('confirm this date');
      }
    }
    expect(view.acts.length).toBe(0);
    const clocks = cleanPersonal.kernel.listClocks({ matterId: 'm-clean-pers' });
    expect(clocks.length).toBeGreaterThanOrEqual(4);
    expect(clocks.every(c => c.metadata?.['dateConfirmed'] === false)).toBe(true);
    // Prose-based audits never auto-execute unattended at L3: pause cleanly for Safety Driver sign-off
    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');

    const cleared = cleanPersonal.runner.approveGate({
      runId: view.run.runId,
      matterId: 'm-clean-pers',
      decision: 'approve',
    });
    expect(cleared.run.status).toBe('completed');
    expect(cleared.outcome).toBe('accepted_as_is');
    expect(cleanPersonal.kernel.listClocks({ matterId: 'm-clean-pers' }).every(c => c.metadata?.['dateConfirmed'] === true)).toBe(true);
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

function buildMinimalSyntheticPdf(stream: string): Uint8Array {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const off: number[] = [];
  objs.forEach((b, i) => {
    off.push(out.length);
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off
    .map(n => `${String(n).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return new TextEncoder().encode(out);
}

describe('K4 Adversarial & Negative Regression Suite (QA Blockers 1-4 & Findings 5-7)', () => {
  test('1a. audit.personal (L3): instructional/modal 83(b) text ("must be filed") NEVER false-passes or auto-executes', async () => {
    const vault = createIsolatedVault({
      id: 'neg-pers-83b-modal',
      name: 'Personal L3 83b Modal',
      kind: 'personal',
      principal: 'Jordan Synthetic',
      actorName: 'Jordan Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    vault.workspace.writeText(
      'matters/m-83b-modal/matter.md',
      '---\ntitle: 83b Modal Repro\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    vault.workspace.writeText(
      'matters/m-83b-modal/lease.md',
      'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
    );
    vault.workspace.writeText(
      'matters/m-83b-modal/equity.md',
      [
        'Restricted Stock Purchase Agreement (equity grant). Grant Date: 2026-06-01.',
        'An 83(b) election must be filed with the IRS within 30 days of the Grant Date.',
      ].join('\n'),
    );
    vault.workspace.writeText(
      'matters/m-83b-modal/insurance.md',
      'Homeowners and $1,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
    );
    vault.workspace.writeText(
      'matters/m-83b-modal/estate.md',
      [
        '- [x] Executed Revocable Living Trust and Last Will',
        '- [x] Executed Durable Financial Power of Attorney',
        '- [x] Executed Advance Healthcare Directive',
        '- [x] Verified Beneficiary Designations',
      ].join('\n'),
    );

    expect(
      hasAffirmative83bFilingEvidence('An 83(b) election must be filed with the IRS within 30 days of the Grant Date.'),
    ).toBe(false);
    expect(hasAffirmative83bFilingEvidence('Purchaser is responsible for filing an 83(b) election.')).toBe(false);
    expect(hasAffirmative83bFilingEvidence('An 83(b) election may be filed or shall be filed by Recipient.')).toBe(false);
    expect(hasAffirmative83bFilingEvidence('An 83(b) election is to be filed by Employee.')).toBe(false);

    const view = await vault.runner.run({
      processId: 'audit.personal',
      matterId: 'm-83b-modal',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');
    const empFinding = view.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empFinding.status).toBe('fail');
    expect(empFinding.severity).toBe('critical');
    expect(empFinding.title).toContain('URGENT');
    expect(view.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);
  });

  test('1b. audit.personal (L3): a timely filed 2024 grant NEVER clears an unfiled 2026 grant (separate files or same file)', async () => {
    const vault = createIsolatedVault({
      id: 'neg-pers-83b-multi',
      name: 'Personal L3 Multi-Grant',
      kind: 'personal',
      principal: 'Morgan Synthetic',
      actorName: 'Morgan Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    const seedCleanSupport = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/lease.md`,
        'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/insurance.md`,
        'Homeowners and $1,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/estate.md`,
        [
          '- [x] Executed Last Will',
          '- [x] Executed Durable Financial Power of Attorney',
          '- [x] Executed Advance Healthcare Directive',
          '- [x] Verified Beneficiary Designations',
        ].join('\n'),
      );
    };

    // Case A: Two separate grant files
    seedCleanSupport('m-two-files');
    vault.workspace.writeText(
      'matters/m-two-files/grant-2024.md',
      'Restricted Stock Grant 2024. Grant Date: 2024-03-01. IRC § 83(b) election timely filed with IRS via certified mail on 2024-03-10.',
    );
    vault.workspace.writeText(
      'matters/m-two-files/grant-2026.md',
      'Restricted Stock Grant 2026. Grant Date: 2026-06-01. An 83(b) election may be filed within 30 days.',
    );

    const viewSeparate = await vault.runner.run({
      processId: 'audit.personal',
      matterId: 'm-two-files',
    });
    expect(viewSeparate.run.status).toBe('awaiting_approval');
    expect(viewSeparate.run.gate?.status).toBe('pending');
    const empSeparate = viewSeparate.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empSeparate.status).toBe('fail');
    expect(empSeparate.summary).toContain('grant-2026.md');
    expect(viewSeparate.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Case B: Two grants inside one single equity file
    seedCleanSupport('m-one-file');
    vault.workspace.writeText(
      'matters/m-one-file/equity.md',
      [
        '## 2024 Grant',
        'Restricted Stock Grant. Grant Date: 2024-03-01. IRC § 83(b) election timely filed with IRS via certified mail on 2024-03-10.',
        '',
        '## 2026 Grant',
        'Restricted Stock Grant. Grant Date: 2026-06-01. Purchaser is responsible for filing an 83(b) election.',
      ].join('\n'),
    );

    const viewCombined = await vault.runner.run({
      processId: 'audit.personal',
      matterId: 'm-one-file',
    });
    expect(viewCombined.run.status).toBe('awaiting_approval');
    const empCombined = viewCombined.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empCombined.status).toBe('fail');
    expect(empCombined.summary).toContain('2026-06-01');
  });

  test('2. audit.company (L3): negated & blank-template corporate records NEVER false-pass or auto-execute, and bare mentions warn instead of claiming verified', async () => {
    const vault = createIsolatedVault({
      id: 'neg-co-l3',
      name: 'Negated Corp L3',
      kind: 'company',
      principal: 'Negated Synthetic Corp.',
      actorName: 'Avery Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });

    // Exact QA Repro 2
    vault.workspace.writeText(
      'matters/m-negated-co/matter.md',
      '---\ntitle: Negated Company Audit\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    vault.workspace.writeText(
      'matters/m-negated-co/gov.md',
      'Certificate of Incorporation: not located. No bylaws were ever adopted. No board minutes exist. We have no cap table.',
    );
    vault.workspace.writeText(
      'matters/m-negated-co/ip.md',
      'Template PIIA (blank form): Employee hereby assigns all inventions. Nobody has executed this form yet.',
    );
    vault.workspace.writeText(
      'matters/m-negated-co/com.md',
      'Vendor agreement. Governing law: Delaware.',
    );
    vault.workspace.writeText(
      'matters/m-negated-co/priv.md',
      'We have not entered into a data processing agreement with any subprocessor. Our breach plan targets 72 hours.',
    );

    const view = await vault.runner.run({
      processId: 'audit.company',
      matterId: 'm-negated-co',
    });

    expect(view.run.status).toBe('awaiting_approval');
    expect(view.run.gate?.status).toBe('pending');
    expect(view.run.matrix!.summary.passed).toBe(0);
    for (const f of view.run.matrix!.findings) {
      expect(f.status).not.toBe('pass');
      expect(f.summary.toLowerCase()).not.toContain('verified');
    }
    expect(view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-governance-hygiene')?.status).toBe('fail');
    expect(view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-piia-ip-chain')?.status).toBe('fail');
    expect(view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-commercial-contracts')?.status).toBe('warn');
    expect(view.run.matrix!.findings.find(f => f.verifierId === 'verify-co-privacy-dpa')?.status).toBe('fail');

    // Bare mentions without affirmative execution evidence must return warn (not pass)
    vault.workspace.writeText(
      'matters/m-mentions-only/matter.md',
      '---\ntitle: Mentions Only Audit\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    vault.workspace.writeText(
      'matters/m-mentions-only/gov.md',
      'Certificate of Incorporation. Bylaws. Board minutes. Cap table.',
    );
    vault.workspace.writeText(
      'matters/m-mentions-only/ip.md',
      'PIIA form text: Employee hereby assigns all inventions.',
    );
    vault.workspace.writeText(
      'matters/m-mentions-only/com.md',
      'Customer SaaS agreement. Governing law: Delaware.',
    );
    vault.workspace.writeText(
      'matters/m-mentions-only/priv.md',
      'Data processing agreement notes. Subprocessors listed internally. Our breach plan targets 72 hours.',
    );

    const mentionView = await vault.runner.run({
      processId: 'audit.company',
      matterId: 'm-mentions-only',
    });
    expect(mentionView.run.status).toBe('awaiting_approval');
    expect(mentionView.run.matrix!.summary.passed).toBe(0);
    for (const f of mentionView.run.matrix!.findings) {
      expect(f.status).not.toBe('pass');
      expect(f.summary.toLowerCase()).not.toContain('verified');
    }
  });

  test('3. Renewal opt-out notice window binds strictly to renewal/expiration sentence, supports "word (N) days", and flags conflicts / missing windows', async () => {
    // Repro A: Residential Lease with 2-day entry notice before 60-day renewal notice
    const leaseText =
      'Landlord may enter the premises on 2 days notice.\nLease End Date: 2027-06-30. The lease renews automatically unless Tenant gives sixty (60) days prior written notice of non-renewal.';
    const leaseWin = extractNoticeWindow(leaseText, 60);
    expect(leaseWin.days).toBe(60);
    expect(leaseWin.matched).toBe(true);
    expect(leaseWin.needsReview).toBe(false);

    const persVault = createIsolatedVault({
      id: 'neg-lease-clock',
      name: 'Personal Lease Clock Vault',
      kind: 'personal',
      principal: 'Taylor Synthetic',
      actorName: 'Taylor Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L2',
    });
    persVault.workspace.writeText('matters/m-lease-notice/matter.md', '---\ntitle: Lease Notice\n---\n');
    persVault.workspace.writeText('matters/m-lease-notice/lease.md', leaseText);
    await persVault.runner.run({ processId: 'audit.personal', matterId: 'm-lease-notice' });
    const leaseClock = persVault.kernel
      .listClocks({ matterId: 'm-lease-notice' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out');
    expect(leaseClock?.computedDeadline).toBe('2027-05-01');

    // Repro B: MSA with 10-day breach cure notice before ninety (90) days renewal notice
    const msaText =
      'Either party may cure a breach on 10 days written notice. Renewal Date: 2027-08-31. The agreement automatically renews unless ninety (90) days prior written notice is delivered. Aggregate liability is capped at 12 months of fees. Governing Law: Delaware.';
    const msaWin = extractNoticeWindow(msaText, 30);
    expect(msaWin.days).toBe(90);
    expect(msaWin.matched).toBe(true);
    expect(msaWin.needsReview).toBe(false);

    const coVault = createIsolatedVault({
      id: 'neg-msa-clock',
      name: 'Company MSA Clock Vault',
      kind: 'company',
      principal: 'Meridian Synthetic',
      actorName: 'GC Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L2',
    });
    coVault.workspace.writeText('matters/m-msa-notice/matter.md', '---\ntitle: MSA Notice\n---\n');
    coVault.workspace.writeText('matters/m-msa-notice/msa.md', msaText);
    await coVault.runner.run({ processId: 'audit.company', matterId: 'm-msa-notice' });
    const msaClock = coVault.kernel
      .listClocks({ matterId: 'm-msa-notice' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-co-contract-renewal');
    expect(msaClock?.computedDeadline).toBe('2027-06-02');

    // Conflict: 30 days vs 90 days in renewal clauses -> selects 90 (earliest deadline) & flags needsReview
    const conflictText =
      'Renewal Date: 2027-08-31. Agreement automatically renews unless 30 days prior written notice is given. Non-renewal notice of at least ninety (90) days is required for enterprise tiers.';
    const conflictWin = extractNoticeWindow(conflictText, 30);
    expect(conflictWin.days).toBe(90);
    expect(conflictWin.conflict).toBe(true);
    expect(conflictWin.needsReview).toBe(true);

    // No match -> flags needsReview
    const missingWin = extractNoticeWindow('Renewal Date: 2027-08-31. Agreement automatically renews annually.', 30);
    expect(missingWin.matched).toBe(false);
    expect(missingWin.needsReview).toBe(true);
  });

  test('4. deal.commercial redline generator skips negated liability, never touches payment terms, uses match disambiguators, and comments-only on ambiguous clauses', () => {
    // Repro A: Negated protective liability clause MUST NOT be rewritten
    const pkgNegated = openDocx(
      buildDocx({
        blocks: [
          { runs: ['In no event shall Customer have unlimited liability under this Agreement.'] },
        ],
      }),
    );
    const opsA = buildDeterministicRedlineOps(pkgNegated, 'Counsel');
    expect(opsA.length).toBe(0);

    // Repro B: Payment term 90 days + non-renewal 30 days MUST NOT touch payment term
    const pkgPayment = openDocx(
      buildDocx({
        blocks: [
          {
            runs: [
              'Customer shall pay invoices within 90 days of receipt. Either party may deliver a non-renewal notice 30 days before expiry.',
            ],
          },
        ],
      }),
    );
    const opsB = buildDeterministicRedlineOps(pkgPayment, 'Counsel');
    expect(opsB.length).toBe(0);

    // Disambiguation: "60 days" appears in BOTH payment clause AND renewal clause -> only renewal clause targeted via match disambiguator (comment-only by default when representedSide unknown)
    const pkgDisambig = openDocx(
      buildDocx({
        blocks: [
          { runs: ['Section 3. Payment. Customer shall pay invoices within 60 days of receipt.'] },
          { runs: ['Section 8. Renewal. Agreement automatically renews unless either party gives 60 days prior written notice.'] },
        ],
      }),
    );
    const opsC = buildDeterministicRedlineOps(pkgDisambig, 'Counsel');
    expect(opsC.length).toBe(1);
    expect(opsC[0]!.match).toBeDefined();
    expect(opsC[0]!.match?.location).toBe('body[1]');
    expect(opsC[0]!.current).toBe(opsC[0]!.proposed);
    const appliedC = applyRedlines(pkgDisambig, opsC, { track: true, defaultAuthor: 'Counsel' });
    expect(appliedC.applied.length).toBe(1);
    expect(appliedC.stats.regions).toBe(0);
    expect(appliedC.stats.comments).toBe(1);
    const viewsC = paragraphViews(openDocx(pkgDisambig.save()));
    expect(viewsC[0]!.revised).toContain('within 60 days of receipt');
    expect(viewsC[1]!.revised).toContain('60 days prior written notice');

    // Ambiguous / carved-out liability clause -> comment-only (zero text mutation)
    const pkgAmbig = openDocx(
      buildDocx({
        blocks: [
          { runs: ['Liability caps do not apply to indemnification claims, which carry unlimited liability.'] },
        ],
      }),
    );
    const opsD = buildDeterministicRedlineOps(pkgAmbig, 'Counsel');
    expect(opsD.length).toBe(1);
    expect(opsD[0]!.current).toBe(opsD[0]!.proposed);
    expect(opsD[0]!.comment).toBeTruthy();
    const appliedD = applyRedlines(pkgAmbig, opsD, { track: true, defaultAuthor: 'Counsel' });
    expect(appliedD.applied.length).toBe(1);
    expect(appliedD.stats.regions).toBe(0);
    expect(appliedD.stats.comments).toBe(1);
    const extractedD = extractRedlines(openDocx(pkgAmbig.save()), 'ambig.docx');
    expect(extractedD.changes.length).toBe(0);
    expect(extractedD.comments.length).toBe(1);
  });

  test('5. verify-deal-brackets-and-qa warns (never passes) when mechanical QA did not run (qa: null or .pdf input)', async () => {
    // Direct verifier check with qa: null
    const verifier = COMMERCIAL_DEAL_LAWPACK.deterministicVerifiers.find(v => v.id === 'verify-deal-brackets-and-qa')!;
    const out = await verifier.run({
      runId: 'run-qa-null',
      matterId: 'm-qa-null',
      actor: {
        id: 'actor:test',
        name: 'Test Counsel',
        kind: 'counsel',
        capacity: 'Counsel',
        delegatedAuthority: [],
        conflictWalls: [],
        createdAt: '2026-06-15T00:00:00.000Z',
        updatedAt: '2026-06-15T00:00:00.000Z',
      },
      matterPolicy: {
        matterId: 'm-qa-null',
        title: 'QA Null Test',
        stage: 'working',
        locality: 'standard',
        interactionMode: 'working',
        counterparty: null,
        privilegeTags: [],
        conflictWalls: [],
        legalHold: false,
        source: 'matter_md',
      },
      facts: [
        {
          id: 'fact:deal:m-qa-null:analysis',
          matterId: 'm-qa-null',
          content: 'analysis',
          data: {
            telemetry: {
              primaryPath: 'matters/m-qa-null/contract.pdf',
              intake: {
                agreementType: 'MSA',
                verdict: 'GREEN',
                disposition: 'OK',
                selfServiceAllowed: true,
                checksEvaluated: 5,
                redTriggers: [],
                yellowTriggers: [],
                openBracketsCount: 0,
                practiceRulesApplied: false,
                practiceRulesCount: 0,
                assessmentLimitations: [],
              },
              rounds: null,
              restraint: null,
              qa: null,
              openBracketsTotal: 0,
              openBracketSamples: [],
            },
          },
          sourceRef: { kind: 'workspace_file', uri: 'matters/m-qa-null/contract.pdf' },
          sha256: '0'.repeat(64),
          epistemicStatus: 'verified_record',
          asOf: '2026-06-15T00:00:00.000Z',
          privilegeTags: [],
          legalHold: false,
          createdAt: '2026-06-15T00:00:00.000Z',
          updatedAt: '2026-06-15T00:00:00.000Z',
        },
      ],
      norms: [],
      clocks: [],
      workspace: null as never,
      now: new Date('2026-06-15T00:00:00.000Z'),
    });
    expect(out.passed).toBe(false);
    expect(out.status).toBe('warn');
    expect(out.summary).toContain('did not run');
    expect(out.summary).not.toContain('0 mechanical QA errors');

    // End-to-end .pdf deal in L3 vault: QA verifier warns and blocks L3 auto-execution
    const pdfVault = createIsolatedVault({
      id: 'neg-deal-pdf-l3',
      name: 'Client PDF L3 Vault',
      kind: 'client',
      principal: 'PDF Synthetic LLC',
      actorName: 'Casey Synthetic',
      actorRole: 'Commercial Counsel',
      autonomyCeiling: 'L3',
    });
    pdfVault.workspace.writeText(
      'matters/m-pdf-deal/matter.md',
      '---\ntitle: PDF MSA\nlocality: standard\ninteraction_mode: working\n---\n',
    );
    const pdfStream =
      'BT /F1 12 Tf 72 720 Td (Aggregate liability shall not exceed 12 months of fees.) Tj 0 -20 Td (Expiration Date: 2027-07-01 with 30 days prior written notice.) Tj 0 -20 Td (Governing Law: Delaware.) Tj ET';
    pdfVault.workspace.writeBytesExclusive('matters/m-pdf-deal/contract.pdf', buildMinimalSyntheticPdf(pdfStream));

    const pdfRun = await pdfVault.runner.run({
      processId: 'deal.commercial',
      matterId: 'm-pdf-deal',
    });
    expect(pdfRun.run.status).toBe('awaiting_approval');
    const qaFinding = pdfRun.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-brackets-and-qa')!;
    expect(qaFinding.status).toBe('warn');
    expect(qaFinding.summary).toContain('did not run');
  });

  test('6. ProcessRunner.run() enforces supportedVaultKinds across company, client, and personal vaults', async () => {
    const co = createIsolatedVault({
      id: 'vk-co',
      name: 'Company Vault',
      kind: 'company',
      principal: 'Co',
      actorName: 'Co GC',
      actorRole: 'GC',
    });
    const cl = createIsolatedVault({
      id: 'vk-cl',
      name: 'Client Vault',
      kind: 'client',
      principal: 'Client',
      actorName: 'Client Counsel',
      actorRole: 'Counsel',
    });
    const pe = createIsolatedVault({
      id: 'vk-pe',
      name: 'Personal Vault',
      kind: 'personal',
      principal: 'Person',
      actorName: 'Person',
      actorRole: 'Owner',
    });

    co.workspace.writeText('matters/m1/matter.md', '---\ntitle: M1\n---\n');
    cl.workspace.writeText('matters/m1/matter.md', '---\ntitle: M1\n---\n');
    pe.workspace.writeText('matters/m1/matter.md', '---\ntitle: M1\n---\n');

    await expect(cl.runner.run({ processId: 'audit.personal', matterId: 'm1' })).rejects.toThrow(
      /not supported in "client" vault/i,
    );
    await expect(co.runner.run({ processId: 'audit.personal', matterId: 'm1' })).rejects.toThrow(
      /not supported in "company" vault/i,
    );
    await expect(pe.runner.run({ processId: 'audit.company', matterId: 'm1' })).rejects.toThrow(
      /not supported in "personal" vault/i,
    );
    await expect(cl.runner.run({ processId: 'audit.company', matterId: 'm1' })).rejects.toThrow(
      /not supported in "client" vault/i,
    );
    await expect(pe.runner.run({ processId: 'deal.commercial', matterId: 'm1' })).rejects.toThrow(
      /not supported in "personal" vault/i,
    );
  });

  test('7. Common date formats ("March 1, 2027", "03/01/2027", "1 March 2027") produce Clocks and auto-renewal is checked PER CONTRACT', async () => {
    expect(parseDateToIso('March 1, 2027')).toBe('2027-03-01');
    expect(parseDateToIso('Mar. 1st, 2027')).toBe('2027-03-01');
    expect(parseDateToIso('1 March 2027')).toBe('2027-03-01');
    expect(parseDateToIso('03/01/2027')).toBe('2027-03-01');
    expect(parseDateToIso('February 30, 2027')).toBeNull();

    const coVault = createIsolatedVault({
      id: 'neg-dates-co',
      name: 'Dates & Per-Contract Vault',
      kind: 'company',
      principal: 'Dates Synthetic Inc.',
      actorName: 'GC Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });

    // Contract A (ISO) + Contract B ("automatically renews on March 1, 2027") -> BOTH get Clocks!
    coVault.workspace.writeText('matters/m-dates-ok/matter.md', '---\ntitle: Multi-Format Dates\n---\n');
    coVault.workspace.writeText(
      'matters/m-dates-ok/contract-a.md',
      'Vendor MSA. Aggregate liability capped at 12 months of fees. Expiration Date: 2027-12-31 with 30 days prior written notice.',
    );
    coVault.workspace.writeText(
      'matters/m-dates-ok/contract-b.md',
      'Customer SaaS Agreement. Aggregate liability capped at 12 months of fees. This Agreement automatically renews on March 1, 2027 unless 30 days prior written notice is delivered.',
    );

    const okRun = await coVault.runner.run({ processId: 'audit.company', matterId: 'm-dates-ok' });
    const okClocks = coVault.kernel.listClocks({ matterId: 'm-dates-ok' });
    expect(okClocks.some(c => c.computedDeadline === '2027-12-01')).toBe(true);
    expect(okClocks.some(c => c.computedDeadline === '2027-01-30')).toBe(true); // March 1, 2027 - 30d
    const okComFinding = okRun.run.matrix!.findings.find(f => f.verifierId === 'verify-co-commercial-contracts')!;
    expect(okComFinding.status).toBe('warn');
    expect(okComFinding.evidence?.['proseConfirmOnly']).toBe(true);

    // Contract A has a Clock, Contract C auto-renews with NO parseable date -> per-contract check FAILS citing contract-c.md!
    coVault.workspace.writeText('matters/m-dates-missing/matter.md', '---\ntitle: Per-Contract Missing Date\n---\n');
    coVault.workspace.writeText(
      'matters/m-dates-missing/contract-a.md',
      'Vendor MSA. Aggregate liability capped at 12 months of fees. Expiration Date: 2027-12-31 with 30 days prior written notice.',
    );
    coVault.workspace.writeText(
      'matters/m-dates-missing/contract-c.md',
      'Supplier Agreement. Aggregate liability capped at 12 months of fees. This Agreement automatically renews each year unless 30 days prior written notice is given.',
    );

    const missRun = await coVault.runner.run({ processId: 'audit.company', matterId: 'm-dates-missing' });
    const comFinding = missRun.run.matrix!.findings.find(f => f.verifierId === 'verify-co-commercial-contracts')!;
    expect(comFinding.status).toBe('fail');
    expect(comFinding.summary).toContain('contract-c.md');
  });
});

describe('K4 QA Round-2 Adversarial & Control Regression Suite', () => {
  test('R2-1. audit.personal (L3): enforces grantDate <= filingDate <= grantDate+30 (catches late filing, earlier-grant filing, instructional text, dateless receipt) while timely <=30d control passes', async () => {
    const vault = createIsolatedVault({
      id: 'r2-pers-83b',
      name: 'R2 Personal 83b L3',
      kind: 'personal',
      principal: 'Casey Synthetic',
      actorName: 'Casey Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    const seedCleanSupport = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/lease.md`,
        'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/insurance.md`,
        'Homeowners and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/estate.md`,
        [
          '- [x] Executed Revocable Living Trust and Last Will',
          '- [x] Executed Durable Financial Power of Attorney',
          '- [x] Executed Advance Healthcare Directive',
          '- [x] Verified Beneficiary Designations',
        ].join('\n'),
      );
    };

    // R2-1a: LATE FILING (101 days after grant; 30-day deadline was 2026-03-31)
    seedCleanSupport('m-r2-late');
    vault.workspace.writeText(
      'matters/m-r2-late/equity.md',
      [
        'Restricted Stock Purchase Agreement. Grant Date: 2026-03-01.',
        'The 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
      ].join('\n'),
    );
    const lateRun = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-late' });
    expect(lateRun.run.status).toBe('awaiting_approval');
    expect(lateRun.run.gate?.reason).toBe('verifier_policy_failed');
    const lateFinding = lateRun.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(lateFinding.status).toBe('fail');
    expect(lateFinding.severity).toBe('critical');
    expect(lateFinding.summary).toContain('LATE');
    expect(lateFinding.summary).toContain('2026-06-10');

    // Day-31 boundary late check (Grant 2026-05-01, filed 2026-06-01 = 31 days -> LATE FAIL)
    seedCleanSupport('m-r2-day31');
    vault.workspace.writeText(
      'matters/m-r2-day31/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-05-01.\nThe 83(b) election was filed with the IRS via certified mail on 2026-06-01.',
    );
    const day31Run = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-day31' });
    const day31Finding = day31Run.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(day31Finding.status).toBe('fail');
    expect(day31Finding.summary).toContain('LATE');

    // R2-1b: OTHER GRANT (2024 filing cannot clear 2026-06-01 grant)
    seedCleanSupport('m-r2-other-grant');
    vault.workspace.writeText(
      'matters/m-r2-other-grant/equity.md',
      [
        'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.',
        'For the earlier 2024 grant, the 83(b) election was filed with the IRS via certified mail on 2024-03-10.',
      ].join('\n'),
    );
    const otherRun = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-other-grant' });
    expect(otherRun.run.status).toBe('awaiting_approval');
    expect(otherRun.run.gate?.reason).toBe('verifier_policy_failed');
    const otherFinding = otherRun.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(otherFinding.status).toBe('fail');
    expect(otherFinding.severity).toBe('critical');
    expect(otherRun.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // R2-1c: INSTRUCTION ("is valid only when filed with the IRS via certified mail")
    seedCleanSupport('m-r2-instruction');
    vault.workspace.writeText(
      'matters/m-r2-instruction/equity.md',
      [
        'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.',
        'An 83(b) election is valid only when filed with the IRS via certified mail.',
      ].join('\n'),
    );
    expect(
      hasAffirmative83bFilingEvidence('An 83(b) election is valid only when filed with the IRS via certified mail.'),
    ).toBe(false);
    expect(
      extractAffirmative83bFilingDates('An 83(b) election is valid only when filed with the IRS via certified mail.'),
    ).toEqual([]);
    const instrRun = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-instruction' });
    expect(instrRun.run.status).toBe('awaiting_approval');
    expect(instrRun.run.gate?.reason).toBe('verifier_policy_failed');
    const instrFinding = instrRun.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(instrFinding.status).toBe('fail');
    expect(instrFinding.severity).toBe('critical');

    // R2-1d: Dateless receipt mentioning Grant Date MUST NOT bypass window check
    seedCleanSupport('m-r2-dateless-receipt');
    vault.workspace.writeText(
      'matters/m-r2-dateless-receipt/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01. Subject to vesting.',
    );
    vault.workspace.writeText(
      'matters/m-r2-dateless-receipt/receipt.md',
      '83(b) certified mail receipt on file for Grant Date: 2026-06-01.',
    );
    const datelessRun = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-dateless-receipt' });
    expect(datelessRun.run.status).toBe('awaiting_approval');
    const datelessFinding = datelessRun.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(datelessFinding.status).toBe('warn');

    // R2-1e: CONTROL — filing inside 30 days (day 30 boundary) ends in WARN/confirm (proseConfirmOnly, 0 checklist acts)
    seedCleanSupport('m-r2-timely-control');
    vault.workspace.writeText(
      'matters/m-r2-timely-control/equity.md',
      [
        'Restricted Stock Purchase Agreement. Grant Date: 2026-05-01.',
        'The 83(b) election was filed with the IRS via certified mail on 2026-05-31.',
      ].join('\n'),
    );
    const timelyRun = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-timely-control' });
    const timelyFinding = timelyRun.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(timelyFinding.status).toBe('warn');
    expect(timelyFinding.evidence?.['proseConfirmOnly']).toBe(true);
    expect(timelyFinding.summary).toContain('2026-05-31');
    expect(timelyFinding.summary.toLowerCase()).toContain('confirm this date');
    expect(timelyRun.acts.length).toBe(0);
    expect(timelyRun.run.status).toBe('awaiting_approval');
    expect(timelyRun.run.gate?.status).toBe('pending');
  });

  test('R2-2. audit.company (L3): catches modal PIIA/DPA requirements, partial counts (3 of 7), cannot-locate bylaws, and stale 2021 cap table', async () => {
    const vault = createIsolatedVault({
      id: 'r2-co-audit',
      name: 'R2 Company Audit L3',
      kind: 'company',
      principal: 'R2 Synthetic Corp.',
      actorName: 'Avery Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });

    const seedCleanCompany = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/governance.md`,
        [
          'Certificate of Incorporation and adopted Bylaws on file.',
          'Unanimous Written Consent of the Board executed 2026-01-15.',
          'Capitalization Table reconciled 2026-06-01.',
          'Annual Report Due: 2027-03-01 (good standing).',
        ].join('\n'),
      );
      vault.workspace.writeText(
        `matters/${matterId}/ip-chain.md`,
        'All founders, employees, and contractors signed PIIA agreements: each contributor hereby irrevocably assigns all inventions to the Company.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/commercial-msa.md`,
        'Aggregate liability is capped at twelve (12) months of fees. Expiration Date: 2027-12-31 with 30 days prior written notice for non-renewal. Governing Law: Delaware.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/privacy-dpa.md`,
        'Executed Data Processing Addendum (DPA) on file with published subprocessor list, 48 hours security incident breach notification, and strict prohibition on training AI models.',
      );
    };

    // R2-2a: Modal PIIA ("must be signed before the start date") -> NEVER pass
    seedCleanCompany('m-r2-2a');
    vault.workspace.writeText(
      'matters/m-r2-2a/ip-chain.md',
      'Every employee must sign the PIIA. The PIIA must be signed before the start date. Under it, Employee hereby assigns all inventions.',
    );
    const run2a = await vault.runner.run({ processId: 'audit.company', matterId: 'm-r2-2a' });
    expect(run2a.run.status).toBe('awaiting_approval');
    expect(run2a.run.gate?.reason).toBe('verifier_policy_failed');
    const ip2a = run2a.run.matrix!.findings.find(f => f.verifierId === 'verify-co-piia-ip-chain')!;
    expect(ip2a.status).toBe('warn');
    expect(ip2a.summary.toLowerCase()).not.toContain('verified');

    // R2-2b: Partial PIIA count ("Only 3 of 7 engineers have signed the PIIA") -> FAIL critical
    seedCleanCompany('m-r2-2b');
    vault.workspace.writeText(
      'matters/m-r2-2b/ip-chain.md',
      'Only 3 of 7 engineers have signed the PIIA. Each signer hereby assigns all inventions.',
    );
    const run2b = await vault.runner.run({ processId: 'audit.company', matterId: 'm-r2-2b' });
    expect(run2b.run.status).toBe('awaiting_approval');
    expect(run2b.run.gate?.reason).toBe('verifier_policy_failed');
    const ip2b = run2b.run.matrix!.findings.find(f => f.verifierId === 'verify-co-piia-ip-chain')!;
    expect(ip2b.status).toBe('fail');
    expect(ip2b.severity).toBe('critical');
    expect(ip2b.summary).toContain('3 of 7');

    // R2-2c: Cannot locate signed bylaws + stale 2021 cap table -> FAIL
    seedCleanCompany('m-r2-2c');
    vault.workspace.writeText(
      'matters/m-r2-2c/governance.md',
      'Certificate of Incorporation on file. Bylaws were adopted in 2022 but we cannot locate the signed copy. Board consent signed. Cap table was last updated in 2021.',
    );
    const run2c = await vault.runner.run({ processId: 'audit.company', matterId: 'm-r2-2c' });
    expect(run2c.run.status).toBe('awaiting_approval');
    expect(run2c.run.gate?.reason).toBe('verifier_policy_failed');
    const gov2c = run2c.run.matrix!.findings.find(f => f.verifierId === 'verify-co-governance-hygiene')!;
    expect(gov2c.status).toBe('fail');
    expect(gov2c.summary).toContain('bylaws');
    expect(gov2c.summary).toContain('2021');

    // R2-2d: Modal DPA / subprocessor / breach policy ("must be signed", "should include", "must report") -> NEVER pass
    seedCleanCompany('m-r2-2d');
    vault.workspace.writeText(
      'matters/m-r2-2d/privacy-dpa.md',
      'A DPA must be signed with each vendor before launch. The DPA should include a subprocessor list. Vendors must report a breach in 72 hours.',
    );
    const run2d = await vault.runner.run({ processId: 'audit.company', matterId: 'm-r2-2d' });
    expect(run2d.run.status).toBe('awaiting_approval');
    expect(run2d.run.gate?.reason).toBe('verifier_policy_failed');
    const priv2d = run2d.run.matrix!.findings.find(f => f.verifierId === 'verify-co-privacy-dpa')!;
    expect(priv2d.status).not.toBe('pass');
    expect(priv2d.summary.toLowerCase()).not.toContain('verified');
    expect(priv2d.summary.toLowerCase()).not.toContain('executed dpa');
  });

  test('R2-3. extractNoticeWindow ignores showing/fee-change clauses, supports intent-to-vacate/cancels/before-end-of-term, and flags any larger notice count in document', async () => {
    // R2-3a: Lease showing (2 days before expiration) vs intent to vacate (60 days)
    const leaseText =
      'Lease End Date: 2027-06-30.\nLandlord may show the premises to new renters before the expiration of the lease on 2 days notice.\nTenant must give sixty (60) days written notice of intent to vacate, or the lease continues for another year.';
    const leaseWin = extractNoticeWindow(leaseText, 60);
    expect(leaseWin.days).toBe(60);
    expect(leaseWin.matched).toBe(true);
    expect(leaseWin.needsReview).toBe(false);

    const persVault = createIsolatedVault({
      id: 'r2-lease-vault',
      name: 'R2 Lease Vault',
      kind: 'personal',
      principal: 'R2 Tenant',
      actorName: 'R2 Tenant',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });
    persVault.workspace.writeText('matters/m-r2-lease/matter.md', '---\ntitle: R2 Lease\n---\n');
    persVault.workspace.writeText('matters/m-r2-lease/lease.md', leaseText);
    await persVault.runner.run({ processId: 'audit.personal', matterId: 'm-r2-lease' });
    const leaseClk = persVault.kernel
      .listClocks({ matterId: 'm-r2-lease' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out');
    expect(leaseClk?.computedDeadline).toBe('2027-05-01');

    // R2-3b: MSA fee change on renewal date (15 days) vs Customer cancels (90 days)
    const msaText =
      'Renewal Date: 2027-08-31.\nVendor may change its fees on the renewal date with 15 days notice.\nThis agreement continues for another year unless Customer cancels with ninety (90) days written notice.';
    const msaWin = extractNoticeWindow(msaText, 30);
    expect(msaWin.days).toBe(90);
    expect(msaWin.matched).toBe(true);
    expect(msaWin.needsReview).toBe(false);

    const coVault = createIsolatedVault({
      id: 'r2-msa-vault',
      name: 'R2 MSA Vault',
      kind: 'company',
      principal: 'R2 Corp',
      actorName: 'R2 GC',
      actorRole: 'GC',
      autonomyCeiling: 'L3',
    });
    coVault.workspace.writeText('matters/m-r2-msa/matter.md', '---\ntitle: R2 MSA\n---\n');
    coVault.workspace.writeText('matters/m-r2-msa/msa.md', `${msaText}\nAggregate liability is capped at 12 months of fees.`);
    await coVault.runner.run({ processId: 'audit.company', matterId: 'm-r2-msa' });
    const msaClk = coVault.kernel
      .listClocks({ matterId: 'm-r2-msa' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-co-contract-renewal');
    expect(msaClk?.computedDeadline).toBe('2027-06-02');

    // R2-3c (Related): "before the end of the then-current term"
    const termText =
      'Renewal Date: 2027-08-31. Agreement automatically renews for one-year terms. Either party may terminate by ninety (90) days written notice before the end of the then-current term.';
    const termWin = extractNoticeWindow(termText, 30);
    expect(termWin.days).toBe(90);
    expect(termWin.matched).toBe(true);
    expect(termWin.needsReview).toBe(false);

    // R2-3d (Safety Net): larger other notice count in document forces earliest deadline + needsReview
    const largerOtherText =
      'Renewal Date: 2027-08-31. This agreement continues for another year unless Customer cancels with 30 days written notice. Vendor may modify service tiers on 90 days written notice.';
    const largerWin = extractNoticeWindow(largerOtherText, 30);
    expect(largerWin.days).toBe(90);
    expect(largerWin.needsReview).toBe(true);
    expect(largerWin.conflict).toBe(true);
  });

  test('R2-4. buildDeterministicRedlineOps never mutates negated liability, fee-increase notices, or negated residual-knowledge clauses, and defaults non-exact clauses to comment-only', () => {
    // R2-4a: Negated liability across accept/bear/have verbs -> 0 ops
    const pkgNegLiab = openDocx(
      buildDocx({
        blocks: [
          { runs: ['Neither party accepts unlimited liability under this Agreement.'] },
          { runs: ['Customer does not accept unlimited liability for indirect damages.'] },
          { runs: ['Customer shall not bear unlimited liability under any Order Form.'] },
        ],
      }),
    );
    expect(buildDeterministicRedlineOps(pkgNegLiab, 'Counsel')).toEqual([]);

    // R2-4b: Fee-increase notice at renewal (customer-protective 90-day notice) -> 0 ops
    const pkgFeeNotice = openDocx(
      buildDocx({
        blocks: [
          {
            runs: [
              'Vendor may not increase fees at renewal without ninety (90) days prior written notice before the renewal date.',
            ],
          },
        ],
      }),
    );
    expect(buildDeterministicRedlineOps(pkgFeeNotice, 'Counsel')).toEqual([]);

    // R2-4c: Negated residual knowledge ("Nothing in this Agreement grants...") -> 0 ops
    const pkgNegRes = openDocx(
      buildDocx({
        blocks: [
          { runs: ['Nothing in this Agreement grants Recipient a right to use residual knowledge.'] },
        ],
      }),
    );
    expect(buildDeterministicRedlineOps(pkgNegRes, 'Counsel')).toEqual([]);

    // Non-exact affirmative residual clause -> comment-only (zero text mutation)
    const pkgAmbigRes = openDocx(
      buildDocx({
        blocks: [{ runs: ['Recipient may use residual knowledge gained during the engagement.'] }],
      }),
    );
    const ambigOps = buildDeterministicRedlineOps(pkgAmbigRes, 'Counsel');
    expect(ambigOps.length).toBe(1);
    expect(ambigOps[0]!.current).toBe(ambigOps[0]!.proposed);
    expect(ambigOps[0]!.comment).toBeTruthy();
    const appliedAmbig = applyRedlines(pkgAmbigRes, ambigOps, { track: true, defaultAuthor: 'Counsel' });
    expect(appliedAmbig.stats.regions).toBe(0);
    expect(appliedAmbig.stats.comments).toBe(1);
  });
});

describe('K4 QA Round-3 Adversarial & Control Regression Suite', () => {
  test('R3-1. deal.commercial (L3): parses months, N-day, and days-in-advance alongside 30-day breach termination, flags unparsed renewal clauses, and pauses at L2', async () => {
    const vault = createIsolatedVault({
      id: 'r3-deal-clocks',
      name: 'R3 Deal Clocks L3',
      kind: 'company',
      principal: 'R3 Synthetic Inc.',
      actorName: 'Samira Synthetic',
      actorRole: 'Commercial Counsel',
      autonomyCeiling: 'L3',
    });

    const buildMsaDocx = (termLine: string, includeBreachLine = true) =>
      buildDocx({
        blocks: [
          'MASTER SERVICES AGREEMENT',
          'This Agreement is entered into by R3 Synthetic Inc. and Northwind Labs effective 2026-07-01.',
          'Fees are payable Net 30 from Initial Invoice Date: 2026-07-10.',
          'Confidentiality obligations shall survive for three (3) years following expiration.',
          'Limitation of Liability: Each party aggregate liability shall not exceed twelve (12) months of fees paid or payable.',
          termLine,
          ...(includeBreachLine
            ? ['Either party may terminate this Agreement for material breach on 30 days written notice.']
            : []),
          'Governing Law: State of Delaware.',
        ].map(p => ({ runs: [p] })),
      });

    // R3-1A: three (3) months prior written notice of non-renewal + 30-day breach line -> 2027-04-01
    vault.workspace.writeText('matters/m-r3-1a/matter.md', '---\ntitle: R3 1A\nlocality: standard\ninteraction_mode: working\n---\n');
    vault.workspace.writeBytesExclusive(
      'matters/m-r3-1a/originals/msa.docx',
      buildMsaDocx(
        'Term: Expiration Date: 2027-07-01. This Agreement automatically renews for successive one-year terms unless either party gives at least three (3) months prior written notice of non-renewal.',
      ),
    );
    const run1a = await vault.runner.run({ processId: 'deal.commercial', matterId: 'm-r3-1a' });
    const clk1a = vault.kernel
      .listClocks({ matterId: 'm-r3-1a' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');
    expect(clk1a?.computedDeadline).toBe('2027-04-01');
    expect(clk1a?.metadata?.['noticeWindowNeedsReview']).toBe(false);
    expect(clk1a?.metadata?.['dateConfirmed']).toBe(false);
    expect(run1a.run.status).toBe('awaiting_approval');
    expect(run1a.run.gate?.status).toBe('pending');

    // R3-1B: a 90-day written notice of non-renewal + 30-day breach line -> 2027-04-02
    vault.workspace.writeText('matters/m-r3-1b/matter.md', '---\ntitle: R3 1B\nlocality: standard\ninteraction_mode: working\n---\n');
    vault.workspace.writeBytesExclusive(
      'matters/m-r3-1b/originals/msa.docx',
      buildMsaDocx(
        'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless either party provides a 90-day written notice of non-renewal.',
      ),
    );
    const run1b = await vault.runner.run({ processId: 'deal.commercial', matterId: 'm-r3-1b' });
    const clk1b = vault.kernel
      .listClocks({ matterId: 'm-r3-1b' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');
    expect(clk1b?.computedDeadline).toBe('2027-04-02');
    expect(clk1b?.metadata?.['noticeWindowNeedsReview']).toBe(false);
    expect(run1b.run.status).toBe('awaiting_approval');

    // R3-1C: ninety (90) days in advance of the Expiration Date + 30-day breach line -> 2027-04-02
    vault.workspace.writeText('matters/m-r3-1c/matter.md', '---\ntitle: R3 1C\nlocality: standard\ninteraction_mode: working\n---\n');
    vault.workspace.writeBytesExclusive(
      'matters/m-r3-1c/originals/msa.docx',
      buildMsaDocx(
        'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless a party notifies the other in writing ninety (90) days in advance of the Expiration Date.',
      ),
    );
    const run1c = await vault.runner.run({ processId: 'deal.commercial', matterId: 'm-r3-1c' });
    const clk1c = vault.kernel
      .listClocks({ matterId: 'm-r3-1c' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out');
    expect(clk1c?.computedDeadline).toBe('2027-04-02');
    expect(clk1c?.metadata?.['noticeWindowNeedsReview']).toBe(false);
    expect(run1c.run.status).toBe('awaiting_approval');

    // Unparsed renewal period + 30-day breach termination MUST NOT let breach line clear needsReview!
    const unparsedWin = extractNoticeWindow(
      'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless either party notifies the other one quarter in advance of the Expiration Date.\nEither party may terminate this Agreement for material breach on 30 days written notice.',
      30,
    );
    expect(unparsedWin.matched).toBe(false);
    expect(unparsedWin.needsReview).toBe(true);

    // Weeks parsing check (6 weeks = 42 days)
    const weeksWin = extractNoticeWindow(
      'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless either party gives six (6) weeks prior written notice of non-renewal.',
      30,
    );
    expect(weeksWin.matched).toBe(true);
    expect(weeksWin.days).toBe(42);
    expect(weeksWin.needsReview).toBe(false);
  });

  test('R3-2. audit.personal (L3): requires IRS recipient, enforces 1:1 receipt matching (warns on ambiguous unlinked receipt), rejects filings naming another grant date, and titles timely matches "Filing date found within window - confirm"', async () => {
    const vault = createIsolatedVault({
      id: 'r3-pers-83b',
      name: 'R3 Personal 83b L3',
      kind: 'personal',
      principal: 'Riley Synthetic',
      actorName: 'Riley Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    const seedCleanSupport = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/lease.md`,
        'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/insurance.md`,
        'Homeowners and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/estate.md`,
        [
          '- [x] Executed Revocable Living Trust and Last Will',
          '- [x] Executed Durable Financial Power of Attorney',
          '- [x] Executed Advance Healthcare Directive',
          '- [x] Verified Beneficiary Designations',
        ].join('\n'),
      );
    };

    // R3-2A: Mailed to Purchaser (NOT to IRS) -> FAIL critical, NEVER pass
    seedCleanSupport('m-r3-2a');
    vault.workspace.writeText(
      'matters/m-r3-2a/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nThe Company mailed the 83(b) election form to Purchaser on 2026-06-05.',
    );
    expect(
      hasAffirmative83bFilingEvidence('The Company mailed the 83(b) election form to Purchaser on 2026-06-05.'),
    ).toBe(false);
    const run2a = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r3-2a' });
    const emp2a = run2a.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp2a.status).toBe('fail');
    expect(emp2a.severity).toBe('critical');
    expect(run2a.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // R3-2B: Two grants + ONE unlinked IRS receipt that names neither -> WARN (NEVER pass!)
    seedCleanSupport('m-r3-2b');
    vault.workspace.writeText(
      'matters/m-r3-2b/grant-a.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-05-20.',
    );
    vault.workspace.writeText(
      'matters/m-r3-2b/grant-b.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.',
    );
    vault.workspace.writeText(
      'matters/m-r3-2b/receipt.md',
      'The 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    const run2b = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r3-2b' });
    const emp2b = run2b.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp2b.status).toBe('warn');
    expect(emp2b.passed).toBe(false);
    expect(emp2b.summary).toContain('one filing clears only one grant');

    // R3-2C: Sentence names a DIFFERENT grant date ("For the May 20, 2026 grant") -> FAIL for June 1 grant
    seedCleanSupport('m-r3-2c');
    vault.workspace.writeText(
      'matters/m-r3-2c/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nFor the May 20, 2026 grant, the 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    const run2c = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r3-2c' });
    const emp2c = run2c.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp2c.status).toBe('fail');
    expect(emp2c.severity).toBe('critical');
    expect(run2c.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Control: filing on day 19 ends in WARN/confirm ("Filing date found within window — confirm", 0 checklist acts)
    seedCleanSupport('m-r3-day19');
    vault.workspace.writeText(
      'matters/m-r3-day19/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-05-01.\nThe 83(b) election was filed with the IRS via certified mail on 2026-05-20.',
    );
    const runDay19 = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r3-day19' });
    const empDay19 = runDay19.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empDay19.status).toBe('warn');
    expect(empDay19.evidence?.['proseConfirmOnly']).toBe(true);
    expect(empDay19.title).toBe('Filing date found within window — confirm');
    expect(empDay19.summary.toLowerCase()).toContain('confirm');
    expect(empDay19.summary.toLowerCase()).toContain('confirm this date');
    expect(runDay19.acts.length).toBe(0);
  });

  test('R3-3. buildDeterministicRedlineOps defaults to comment-only when representedSide is unknown (never removes customer protections), preserves caller redlineOps and negated-clause skip', () => {
    // R3-3A: "Vendor shall give Customer at least ninety (90) days prior written notice of non-renewal." -> comment-only (0 text mutations!)
    const pkg3a = openDocx(
      buildDocx({
        blocks: [
          { runs: ['Vendor shall give Customer at least ninety (90) days prior written notice of non-renewal.'] },
        ],
      }),
    );
    const ops3a = buildDeterministicRedlineOps(pkg3a, 'Counsel');
    expect(ops3a.length).toBe(1);
    expect(ops3a[0]!.current).toBe(ops3a[0]!.proposed);
    const applied3a = applyRedlines(pkg3a, ops3a, { track: true, defaultAuthor: 'Counsel' });
    expect(applied3a.stats.regions).toBe(0);
    expect(applied3a.stats.comments).toBe(1);
    expect(paragraphViews(openDocx(pkg3a.save()))[0]!.revised).toBe(
      'Vendor shall give Customer at least ninety (90) days prior written notice of non-renewal.',
    );

    // R3-3B: "Vendor shall have unlimited liability for its security obligations." -> comment-only (0 text mutations!)
    const pkg3b = openDocx(
      buildDocx({
        blocks: [{ runs: ['Vendor shall have unlimited liability for its security obligations.'] }],
      }),
    );
    const ops3b = buildDeterministicRedlineOps(pkg3b, 'Counsel');
    expect(ops3b.length).toBe(1);
    expect(ops3b[0]!.current).toBe(ops3b[0]!.proposed);
    const applied3b = applyRedlines(pkg3b, ops3b, { track: true, defaultAuthor: 'Counsel' });
    expect(applied3b.stats.regions).toBe(0);
    expect(applied3b.stats.comments).toBe(1);
    expect(paragraphViews(openDocx(pkg3b.save()))[0]!.revised).toBe(
      'Vendor shall have unlimited liability for its security obligations.',
    );

    // Explicit representedSide='customer' STILL protects Customer (never shortens Vendor notice or caps Vendor liability)
    const ops3aCust = buildDeterministicRedlineOps(pkg3a, 'Counsel', { representedSide: 'customer' });
    expect(ops3aCust[0]!.current).toBe(ops3aCust[0]!.proposed);
    const ops3bCust = buildDeterministicRedlineOps(pkg3b, 'Counsel', { representedSide: 'customer' });
    expect(ops3bCust[0]!.current).toBe(ops3bCust[0]!.proposed);

    // Caller-supplied redlineOps continue to apply exact tracked text edits
    const pkgCaller = openDocx(
      buildDocx({
        blocks: [{ runs: ['Customer shall have unlimited liability for all claims.'] }],
      }),
    );
    const callerOps = buildDeterministicRedlineOps(pkgCaller, 'Counsel', {
      redlineOps: [
        {
          current: 'unlimited liability',
          proposed: 'liability capped at 12 months of fees',
          comment: 'Counsel-directed cap.',
        },
      ],
    });
    const appliedCaller = applyRedlines(pkgCaller, callerOps, { track: true, defaultAuthor: 'Counsel' });
    expect(appliedCaller.applied.length).toBe(1);
    expect(appliedCaller.stats.regions).toBeGreaterThan(0);
    expect(paragraphViews(openDocx(pkgCaller.save()))[0]!.revised).toContain('liability capped at 12 months of fees');

    // Control: "Neither party accepts unlimited liability" stays unchanged with 0 ops
    const pkgCtrl = openDocx(
      buildDocx({
        blocks: [{ runs: ['Neither party accepts unlimited liability under this Agreement.'] }],
      }),
    );
    expect(buildDeterministicRedlineOps(pkgCtrl, 'Counsel')).toEqual([]);
  });

  test('R3-4. audit.company: PIIA coverage gaps ("except two contractors", "yet to sign", "refused to sign") NEVER show PASS, and prose-only evidence caps at WARN', async () => {
    const vault = createIsolatedVault({
      id: 'r3-co-piia',
      name: 'R3 Company PIIA Vault',
      kind: 'company',
      principal: 'R3 Synthetic Corp.',
      actorName: 'Avery Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });

    const cases = [
      {
        id: 'm-r3-piia-except',
        text: 'All engineers signed the PIIA except two contractors. Each signer hereby assigns all inventions to the Company.',
      },
      {
        id: 'm-r3-piia-yet',
        text: 'Founders signed the PIIA and each hereby assigns all inventions. Two contractors have yet to sign the PIIA.',
      },
      {
        id: 'm-r3-piia-refused',
        text: 'Founders signed the PIIA and each hereby assigns all inventions. The lead firmware contractor refused to sign the PIIA.',
      },
      {
        id: 'm-r3-piia-novel-gap',
        text: 'Founders signed the PIIA and each hereby assigns all inventions. One advisor left their copy unsigned on their desk.',
      },
    ];

    const findingsById = new Map<string, string>();
    for (const c of cases) {
      vault.workspace.writeText(`matters/${c.id}/matter.md`, `---\ntitle: ${c.id}\nlocality: standard\ninteraction_mode: working\n---\n`);
      vault.workspace.writeText(`matters/${c.id}/ip.md`, c.text);
      const run = await vault.runner.run({ processId: 'audit.company', matterId: c.id });
      const ipFinding = run.run.matrix!.findings.find(f => f.verifierId === 'verify-co-piia-ip-chain')!;
      expect(ipFinding.status).not.toBe('pass');
      expect(ipFinding.summary.toLowerCase()).not.toContain('no missing-signatory flags');
      expect(run.run.status).toBe('awaiting_approval');
      findingsById.set(c.id, ipFinding.status);
    }

    // First three explicit gaps fail critically
    expect(findingsById.get('m-r3-piia-except')).toBe('fail');
    expect(findingsById.get('m-r3-piia-yet')).toBe('fail');
    expect(findingsById.get('m-r3-piia-refused')).toBe('fail');
  });
});

describe('K4 QA Round-4 Acceptance Criteria & Regression Suite', () => {
  test('R4-1. 83(b) Pass 2 counts window matches across ALL grants (including Pass-1 cleared grants), warns on pending grants, preserves open 83(b) checklist, and keeps controls intact', async () => {
    const vault = createIsolatedVault({
      id: 'r4-pers-83b',
      name: 'R4 Personal 83b L3',
      kind: 'personal',
      principal: 'Riley Synthetic',
      actorName: 'Riley Synthetic',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    const seedCleanSupport = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/lease.md`,
        'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/insurance.md`,
        'Homeowners and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/estate.md`,
        [
          '- [x] Executed Revocable Living Trust and Last Will',
          '- [x] Executed Durable Financial Power of Attorney',
          '- [x] Executed Advance Healthcare Directive',
          '- [x] Verified Beneficiary Designations',
        ].join('\n'),
      );
    };

    const GA = 'Restricted Stock Purchase Agreement. Grant Date: 2026-05-20.';
    const GB = 'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.';
    const REC = 'The 83(b) election was filed with the IRS via certified mail on 2026-06-10.';

    // Repro 1A: Grant A filed in-document + unlinked receipt (for A) + Grant B unfiled (deadline 2026-07-01 open on 2026-06-15)
    seedCleanSupport('m-r4-1a');
    vault.workspace.writeText('matters/m-r4-1a/grant-a.md', `${GA}\n${REC}`);
    vault.workspace.writeText('matters/m-r4-1a/grant-b.md', GB);
    vault.workspace.writeText('matters/m-r4-1a/receipt.md', REC);
    const run1a = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-1a' });
    const emp1a = run1a.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp1a.status).toBe('warn');
    expect(emp1a.evidence?.['unconfirmed83b']).toBe(true);
    expect(emp1a.evidence?.['openUnconfirmed83b']).toBe(true);
    expect(emp1a.summary).toContain('grant-b.md');
    expect(emp1a.summary).toContain('matches 2 grants');
    expect(run1a.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Repro 1B: receipt-a.md names May 20 grant + scan.md is an unlinked copy; neither grant file mentions a filing
    seedCleanSupport('m-r4-1b');
    vault.workspace.writeText('matters/m-r4-1b/grant-a.md', GA);
    vault.workspace.writeText('matters/m-r4-1b/grant-b.md', GB);
    vault.workspace.writeText(
      'matters/m-r4-1b/receipt-a.md',
      'For the May 20, 2026 grant, the 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    vault.workspace.writeText('matters/m-r4-1b/scan.md', REC);
    const run1b = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-1b' });
    const emp1b = run1b.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp1b.status).toBe('warn');
    expect(emp1b.evidence?.['unconfirmed83b']).toBe(true);
    expect(emp1b.evidence?.['openUnconfirmed83b']).toBe(true);
    expect(emp1b.summary).toContain('grant-b.md');
    expect(run1b.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Control 1: Grant A filed in-document, no receipt; Grant B unfiled -> FAIL + 83(b) checklist
    seedCleanSupport('m-r4-ctrl-v2');
    vault.workspace.writeText('matters/m-r4-ctrl-v2/grant-a.md', `${GA}\n${REC}`);
    vault.workspace.writeText('matters/m-r4-ctrl-v2/grant-b.md', GB);
    const runV2 = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-ctrl-v2' });
    const empV2 = runV2.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empV2.status).toBe('fail');
    expect(empV2.severity).toBe('critical');
    expect(runV2.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Control 2: Grant A filed in-document + receipt naming A; Grant B unfiled -> FAIL + 83(b) checklist
    seedCleanSupport('m-r4-ctrl-v3');
    vault.workspace.writeText('matters/m-r4-ctrl-v3/grant-a.md', `${GA}\n${REC}`);
    vault.workspace.writeText('matters/m-r4-ctrl-v3/grant-b.md', GB);
    vault.workspace.writeText(
      'matters/m-r4-ctrl-v3/receipt.md',
      'For the May 20, 2026 grant, the 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    const runV3 = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-ctrl-v3' });
    const empV3 = runV3.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empV3.status).toBe('fail');
    expect(empV3.severity).toBe('critical');
    expect(runV3.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Control 3: Two real in-document filings (2026-05-25 and 2026-06-10) -> WARN/confirm (proseConfirmOnly), 0 checklist acts
    seedCleanSupport('m-r4-ctrl-v4');
    vault.workspace.writeText(
      'matters/m-r4-ctrl-v4/grant-a.md',
      `${GA}\nThe 83(b) election was filed with the IRS via certified mail on 2026-05-25.`,
    );
    vault.workspace.writeText('matters/m-r4-ctrl-v4/grant-b.md', `${GB}\n${REC}`);
    const runV4 = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-ctrl-v4' });
    const empV4 = runV4.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(empV4.status).toBe('warn');
    expect(empV4.evidence?.['proseConfirmOnly']).toBe(true);
    expect(empV4.title).toBe('Filing date found within window — confirm');
    expect(runV4.acts.length).toBe(0);
  });

  test('R4-2. Business/working-day notice periods count back weekdays and ALWAYS set needsReview=true (deal.commercial 2A & lease 2B) + no-later-than before term expires', async () => {
    // Repro 2A: deal.commercial — 60 business days before 2027-07-01 -> 2027-04-08, needsReview=true
    const coVault = createIsolatedVault({
      id: 'r4-biz-deal',
      name: 'R4 Business Days Deal Vault',
      kind: 'company',
      principal: 'R4 Synthetic Corp.',
      actorName: 'Samira Synthetic',
      actorRole: 'Commercial Counsel',
      autonomyCeiling: 'L3',
    });
    coVault.workspace.writeText('matters/m-r4-2a/matter.md', '---\ntitle: R4 2A\nlocality: standard\ninteraction_mode: working\n---\n');
    coVault.workspace.writeBytesExclusive(
      'matters/m-r4-2a/originals/msa.docx',
      buildDocx({
        blocks: [
          'MASTER SERVICES AGREEMENT',
          'Fees are payable Net 30 from Initial Invoice Date: 2026-07-10.',
          'Limitation of Liability: Each party aggregate liability shall not exceed twelve (12) months of fees paid or payable.',
          'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless either party gives sixty (60) business days prior written notice of non-renewal.',
          'Governing Law: State of Delaware.',
        ].map(p => ({ runs: [p] })),
      }),
    );
    const run2a = await coVault.runner.run({ processId: 'deal.commercial', matterId: 'm-r4-2a' });
    const clk2a = coVault.kernel
      .listClocks({ matterId: 'm-r4-2a' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-deal-renewal-opt-out')!;
    expect(clk2a.computedDeadline).toBe('2027-04-08');
    expect(clk2a.metadata?.['noticeWindowNeedsReview']).toBe(true);
    expect(clk2a.metadata?.['noticeWindowBusinessDays']).toBe(true);
    expect(clk2a.metadata?.['dateConfirmed']).toBe(false);
    const obl2a = run2a.run.matrix!.findings.find(f => f.verifierId === 'verify-deal-obligations-compiled')!;
    expect(obl2a.status).toBe('warn');
    expect(obl2a.summary.toLowerCase()).toContain('business/working days');
    expect(obl2a.summary.toLowerCase()).toContain('confirm this date');

    // Repro 2B: audit.personal lease — 45 business days before 2027-06-30 -> 2027-04-28, needsReview=true
    const persVault = createIsolatedVault({
      id: 'r4-biz-lease',
      name: 'R4 Business Days Lease Vault',
      kind: 'personal',
      principal: 'R4 Tenant',
      actorName: 'R4 Tenant',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });
    persVault.workspace.writeText('matters/m-r4-2b/matter.md', '---\ntitle: R4 2B\nlocality: standard\ninteraction_mode: working\n---\n');
    persVault.workspace.writeText(
      'matters/m-r4-2b/lease.md',
      'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30.\nThe lease renews automatically unless Tenant gives forty-five (45) business days prior written notice of non-renewal.',
    );
    const run2b = await persVault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-2b' });
    const clk2b = persVault.kernel
      .listClocks({ matterId: 'm-r4-2b' })
      .find(c => c.metadata?.['clockRuleId'] === 'clk-pers-lease-opt-out')!;
    expect(clk2b.computedDeadline).toBe('2027-04-28');
    expect(clk2b.metadata?.['noticeWindowNeedsReview']).toBe(true);
    expect(clk2b.metadata?.['noticeWindowBusinessDays']).toBe(true);
    const lease2b = run2b.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-residential-lease')!;
    expect(lease2b.status).toBe('warn');
    expect(lease2b.summary.toLowerCase()).toContain('business/working days');
    expect(lease2b.summary.toLowerCase()).toContain('confirm this date');

    // Working-days alias also works and always sets needsReview=true
    const workingWin = extractNoticeWindow(
      'Non-renewal requires 30 working days prior written notice before the Expiration Date.',
      30,
    );
    expect(workingWin.isBusinessDays).toBe(true);
    expect(workingWin.needsReview).toBe(true);

    // Minor #6: "no later than ninety (90) days before the then-current term expires"
    const nltWin = extractNoticeWindow(
      'Term: Expiration Date: 2027-07-01. This Agreement automatically renews unless either party gives written notice no later than ninety (90) days before the then-current term expires.',
      30,
    );
    expect(nltWin.matched).toBe(true);
    expect(nltWin.days).toBe(90);
  });

  test('R4-3 & R4-4. 83(b) form sent to Purchaser/Employee for later IRS filing FAILS critically + cancelled umbrella policy FAILS high + mutual notice redline stays comment-only', async () => {
    const vault = createIsolatedVault({
      id: 'r4-pers-34',
      name: 'R4 Personal 3 & 4 Vault',
      kind: 'personal',
      principal: 'R4 Individual',
      actorName: 'R4 Individual',
      actorRole: 'Owner',
      autonomyCeiling: 'L3',
    });

    const seedCleanSupport = (matterId: string) => {
      vault.workspace.writeText(
        `matters/${matterId}/matter.md`,
        `---\ntitle: ${matterId}\nlocality: standard\ninteraction_mode: working\n---\n`,
      );
      vault.workspace.writeText(
        `matters/${matterId}/lease.md`,
        'Residential Lease Agreement between Landlord and Tenant. Lease End Date: 2027-06-30 with 30 days prior written notice.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/insurance.md`,
        'Homeowners and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
      );
      vault.workspace.writeText(
        `matters/${matterId}/estate.md`,
        [
          '- [x] Executed Revocable Living Trust and Last Will',
          '- [x] Executed Durable Financial Power of Attorney',
          '- [x] Executed Advance Healthcare Directive',
          '- [x] Verified Beneficiary Designations',
        ].join('\n'),
      );
    };

    // Repro 3a: Mailed to Purchaser "for filing with the IRS" -> FAIL critical + checklist
    seedCleanSupport('m-r4-3a');
    vault.workspace.writeText(
      'matters/m-r4-3a/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nThe Company mailed the 83(b) election form to Purchaser on 2026-06-05 for filing with the IRS.',
    );
    const run3a = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-3a' });
    const emp3a = run3a.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp3a.status).toBe('fail');
    expect(emp3a.severity).toBe('critical');
    expect(run3a.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Repro 3b: Sent back to Employee "for submission to the IRS" -> FAIL critical + checklist
    seedCleanSupport('m-r4-3b');
    vault.workspace.writeText(
      'matters/m-r4-3b/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nThe Company sent the signed 83(b) election back to Employee on 2026-06-05 for submission to the IRS.',
    );
    const run3b = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-3b' });
    const emp3b = run3b.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-employment-equity')!;
    expect(emp3b.status).toBe('fail');
    expect(emp3b.severity).toBe('critical');
    expect(run3b.acts.some(a => a.kind === 'section_83b_filing_checklist')).toBe(true);

    // Repro 4a: "The umbrella policy was cancelled in May." -> FAIL high, never PASS or "Active"
    seedCleanSupport('m-r4-4a');
    vault.workspace.writeText(
      'matters/m-r4-4a/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nThe 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    vault.workspace.writeText(
      'matters/m-r4-4a/insurance.md',
      'Homeowners and $2,000,000 Personal Umbrella Policy Declarations Page. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15. The umbrella policy was cancelled in May.',
    );
    const run4a = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-4a' });
    const ins4a = run4a.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-insurance-declarations')!;
    expect(ins4a.status).toBe('fail');
    expect(ins4a.severity).toBe('high');
    expect(ins4a.summary.toLowerCase()).toContain('cancelled');

    // Repro 4b: "were cancelled for non-payment" -> FAIL high
    seedCleanSupport('m-r4-4b');
    vault.workspace.writeText(
      'matters/m-r4-4b/equity.md',
      'Restricted Stock Purchase Agreement. Grant Date: 2026-06-01.\nThe 83(b) election was filed with the IRS via certified mail on 2026-06-10.',
    );
    vault.workspace.writeText(
      'matters/m-r4-4b/insurance.md',
      'Homeowners and $2,000,000 Personal Umbrella Policy were cancelled for non-payment. Personal Liability Limit: $500,000. Policy Expiration Date: 2027-03-15.',
    );
    const run4b = await vault.runner.run({ processId: 'audit.personal', matterId: 'm-r4-4b' });
    const ins4b = run4b.run.matrix!.findings.find(f => f.verifierId === 'verify-pers-insurance-declarations')!;
    expect(ins4b.status).toBe('fail');
    expect(ins4b.severity).toBe('high');

    // Minor #7: Mutual "Either party shall give ninety (90) days..." stays comment-only even with representedSide='customer'
    const pkgMutual = openDocx(
      buildDocx({
        blocks: [{ runs: ['Either party shall give ninety (90) days prior written notice of non-renewal.'] }],
      }),
    );
    const mutualOps = buildDeterministicRedlineOps(pkgMutual, 'Counsel', { representedSide: 'customer' });
    expect(mutualOps.length).toBe(1);
    expect(mutualOps[0]!.current).toBe(mutualOps[0]!.proposed);
  });

  test('R4-AC2. All 3 processes mark text-derived Clocks as "confirm this date" in Clock metadata, Proof Matrix findings, and Matrix markdown until accepted (and keep unconfirmed on reject)', async () => {
    const coVault = createIsolatedVault({
      id: 'r4-ac2-co',
      name: 'R4 AC2 Company Vault',
      kind: 'company',
      principal: 'AC2 Corp.',
      actorName: 'Avery Synthetic',
      actorRole: 'General Counsel',
      autonomyCeiling: 'L3',
    });
    coVault.workspace.writeText('matters/m-ac2-co/matter.md', '---\ntitle: AC2 Co\n---\n');
    coVault.workspace.writeText(
      'matters/m-ac2-co/gov.md',
      'Certificate of Incorporation and adopted Bylaws on file. Board consent signed. Cap table reconciled 2026-06-01. Annual Report Due: 2027-03-01.',
    );
    coVault.workspace.writeText(
      'matters/m-ac2-co/msa.md',
      'Vendor MSA. Aggregate liability capped at 12 months of fees. Expiration Date: 2027-12-31 with 30 days prior written notice for non-renewal.',
    );

    const coRun = await coVault.runner.run({ processId: 'audit.company', matterId: 'm-ac2-co' });
    const coClocks = coVault.kernel.listClocks({ matterId: 'm-ac2-co' });
    expect(coClocks.length).toBeGreaterThanOrEqual(2);
    for (const clk of coClocks) {
      expect(clk.metadata?.['dateSource']).toBe('document_text');
      expect(clk.metadata?.['dateConfirmed']).toBe(false);
      expect(clk.metadata?.['confirmationPrompt']).toBe('Confirm this date');
      expect(clk.description?.toLowerCase()).toContain('confirm this date');
    }
    const coGovFinding = coRun.run.matrix!.findings.find(f => f.verifierId === 'verify-co-governance-hygiene')!;
    const coComFinding = coRun.run.matrix!.findings.find(f => f.verifierId === 'verify-co-commercial-contracts')!;
    expect(coGovFinding.summary.toLowerCase()).toContain('confirm this date');
    expect(coComFinding.summary.toLowerCase()).toContain('confirm this date');
    const coMd = coVault.workspace.readText(coRun.run.matrix!.matrixMarkdownPath);
    expect(coMd.toLowerCase()).toContain('confirm this date');

    // Rejecting the run MUST NOT mark clocks as confirmed
    const rejected = coVault.runner.approveGate({
      runId: coRun.run.runId,
      matterId: 'm-ac2-co',
      decision: 'reject',
      disengagementCategory: 'factual_error',
    });
    expect(rejected.run.status).toBe('rejected');
    expect(coVault.kernel.listClocks({ matterId: 'm-ac2-co' }).every(c => c.metadata?.['dateConfirmed'] === false)).toBe(true);
  });
});
