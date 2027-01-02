import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivacyViolationError } from '@counsel-os/contracts';
import { createSampleMutualNdaDocx, docxToMarkdown, openDocx } from '@counsel-os/documents';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { CounselEngine } from './engine';
import {
  runWordAnonymizePlan,
  runWordCheckDocument,
  runWordDraftFallback,
  runWordExplain,
  runWordFillTemplatePlan,
  runWordReview,
  verifyQuoteAgainstText,
} from './word-addin';

let tmp: string;
let engine: CounselEngine | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-word-engine-'));
});

afterEach(() => {
  engine?.close();
  engine = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

function makeDriver(
  id: string,
  locality: 'local' | 'enterprise' | 'cloud',
  responses: string[],
): ProviderDriver {
  const inner = new FakeDriver(responses.map(text => ({ text })));
  return {
    id,
    vendor: inner.vendor,
    kind: inner.kind,
    capabilities: {
      ...inner.capabilities,
      locality: locality === 'local' ? 'local' : 'cloud',
      auth: locality === 'enterprise' ? 'azure' : locality === 'local' ? 'local' : 'apikey',
    },
    runTurn: req => inner.runTurn(req),
  };
}

describe('verifyQuoteAgainstText', () => {
  test('verifies exact, normalized, and ungrounded quotes deterministically', () => {
    const doc = 'Vendor aggregate liability shall not exceed fees paid in the prior three (3) months.';
    expect(verifyQuoteAgainstText('fees paid in the prior three (3) months', doc)).toMatchObject({
      grounded: true,
      matchType: 'exact',
    });
    expect(verifyQuoteAgainstText('fees   paid\nin the prior three (3) months', doc)).toMatchObject({
      grounded: true,
      matchType: 'normalized',
    });
    expect(verifyQuoteAgainstText('unlimited consequential damages indemnity', doc)).toMatchObject({
      grounded: false,
      matchType: 'ungrounded',
    });
  });
});

describe('runWordCheckDocument (deterministic mechanical QA)', () => {
  test('detects dangling cross-refs, missing exhibits, undefined terms, and open brackets with zero LLM calls', () => {
    const draft = [
      '1. Definitions. "Services" means the hosted software services. "Unused Term" means an unused concept.',
      '2. Liability. Pursuant to Section 9.4 and Exhibit C, Vendor liability for Prohibited Data is capped.',
      '3. Payment. Customer pays within [30] days of [EFFECTIVE DATE].',
    ].join('\n');

    const report = runWordCheckDocument({ text: draft, documentName: 'Synthetic-MSA.docx' });
    expect(report.paragraphCount).toBe(3);
    expect(report.summary.error).toBeGreaterThanOrEqual(1);
    expect(report.findings.some(f => f.type === 'undefined_reference')).toBe(true);
    expect(report.findings.some(f => f.type === 'missing_exhibit')).toBe(true);
    expect(report.findings.some(f => f.type === 'unused_definition')).toBe(true);
    expect(report.brackets.map(b => b.text)).toEqual(['[30]', '[EFFECTIVE DATE]']);
    // B4: every mechanical QA finding must have a real verbatim anchorQuote from the document (never f.message)
    for (const f of report.findings) {
      expect(f.anchorQuote).toBeTruthy();
      expect(f.anchorQuote).not.toBe(f.message);
      expect(draft).toContain(f.anchorQuote!);
    }
  });

  test('runs cleanly on extracted text from the synthetic Sample Mutual NDA .docx fixture', () => {
    const bytes = createSampleMutualNdaDocx();
    const md = docxToMarkdown(openDocx(bytes), { changes: 'accept' }).markdown;
    const report = runWordCheckDocument({ text: md, documentName: 'Sample-Mutual-NDA.docx' });
    expect(report.paragraphCount).toBeGreaterThan(3);
    expect(typeof report.summary.total).toBe('number');
  });
});

describe('Word Add-in AI actions & fail-closed privacy enforcement', () => {
  test('word.review grounds quotes verbatim against Word text and flags fabricated quotes', async () => {
    const cloudDriver = makeDriver('openai/gpt-5', 'cloud', [
      JSON.stringify({
        riskLevel: 'high',
        summary: 'Liability cap is below firm standard.',
        findings: [
          {
            id: 'f-1',
            title: '3-month liability cap below 12-month standard',
            severity: 'high',
            clauseQuote: 'Vendor aggregate liability shall not exceed fees paid in the prior three (3) months.',
            playbookBasis: 'Practice Playbook § Liability Cap (12 months fees minimum)',
            analysis: 'Cap should cover at least 12 months of fees.',
            proposedReplacement: 'Vendor aggregate liability shall not exceed fees paid or payable in the prior twelve (12) months.',
            commentText: 'Revised cap to our standard 12-month fees baseline.',
          },
          {
            id: 'f-2',
            title: 'Fabricated quote test',
            severity: 'low',
            clauseQuote: 'This sentence does not exist anywhere in the contract.',
            playbookBasis: 'General review',
            analysis: 'Should be flagged as ungrounded.',
          },
        ],
      }),
    ]);

    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [cloudDriver],
      defaultProviderId: 'openai/gpt-5',
    });
    const matter = engine.createMatter({ title: 'Synthetic SaaS MSA', counterparty: 'Northwind Cloud LLC' });
    engine.workspace.writeText(
      'practice/practice.md',
      '---\nlocality: standard\n---\n# Playbook\n- Liability cap: minimum 12 months of fees.\n',
    );

    const res = await runWordReview(engine, {
      matterId: matter.id,
      text: '4. Liability. Vendor aggregate liability shall not exceed fees paid in the prior three (3) months.',
      scope: 'selection',
    });

    expect(res.playbookUsed).toBe(true);
    expect(res.riskLevel).toBe('high');
    expect(res.findings).toHaveLength(2);
    expect(res.findings[0]!.grounding.grounded).toBe(true);
    expect(res.findings[0]!.proposedReplacement).toContain('twelve (12) months');
    expect(res.findings[1]!.grounding.grounded).toBe(false);
  });

  test('fails closed with PrivacyViolationError on Local Only matter when only cloud provider is available', async () => {
    const cloudDriver = makeDriver('openai/gpt-5', 'cloud', ['{}']);
    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [cloudDriver],
      defaultProviderId: 'openai/gpt-5',
    });
    const matter = engine.createMatter({
      title: 'Confidential Local Deal',
      locality: 'local_only',
    });

    await expect(
      runWordReview(engine, {
        matterId: matter.id,
        text: 'Customer agrees to pay Net 30.',
      }),
    ).rejects.toThrow(PrivacyViolationError);

    await expect(
      runWordExplain(engine, {
        matterId: matter.id,
        text: 'Customer agrees to pay Net 30.',
      }),
    ).rejects.toThrow(PrivacyViolationError);

    await expect(
      runWordDraftFallback(engine, {
        matterId: matter.id,
        text: 'Customer agrees to pay Net 30.',
        partySide: 'customer',
      }),
    ).rejects.toThrow(PrivacyViolationError);

    await expect(
      runWordAnonymizePlan(engine, {
        matterId: matter.id,
        text: 'Signed by Acme Holdings Inc. on January 15, 2027.',
        useModel: true,
      }),
    ).rejects.toThrow(PrivacyViolationError);
  });

  test('fails closed when practice/practice.md is Local Only even if matter is Standard', async () => {
    const cloudDriver = makeDriver('openai/gpt-5', 'cloud', ['{}']);
    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [cloudDriver],
      defaultProviderId: 'openai/gpt-5',
    });
    const matter = engine.createMatter({
      title: 'Standard Matter',
      locality: 'standard',
    });
    engine.workspace.writeText(
      'practice/practice.md',
      '---\nstays_local: true\n---\n# Private Firm Playbook\nNever leave this Mac.\n',
    );

    await expect(
      runWordReview(engine, {
        matterId: matter.id,
        text: 'Payment is due Net 60.',
      }),
    ).rejects.toThrow(PrivacyViolationError);
  });

  test('word.explain and word.draftFallback succeed on Local Only matter when a verified local model is used', async () => {
    const localDriver = makeDriver('ollama/qwen3:14b', 'local', [
      JSON.stringify({
        plainEnglish: 'Customer must pay undisputed invoices within 60 days.',
        keyObligations: [{ party: 'Customer', obligation: 'Pay undisputed invoices within 60 days.' }],
        risks: ['No late-fee grace period stated.'],
        citations: [{ quote: 'pay undisputed invoices within sixty (60) days' }],
      }),
      JSON.stringify({
        targetQuote: 'pay undisputed invoices within sixty (60) days',
        proposedClause: 'pay undisputed invoices within thirty (30) days of receipt',
        rationale: 'Standard Net 30 vendor cash-flow cycle.',
        commentText: 'Proposing standard Net 30 payment window.',
      }),
    ]);

    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [localDriver],
      defaultProviderId: 'ollama/qwen3:14b',
    });
    const matter = engine.createMatter({ title: 'Local Matter', locality: 'local_only' });

    const explained = await runWordExplain(engine, {
      matterId: matter.id,
      text: 'Customer shall pay undisputed invoices within sixty (60) days.',
    });
    expect(explained.locality).toBe('local_only');
    expect(explained.citations[0]!.grounding.grounded).toBe(true);

    const fallback = await runWordDraftFallback(engine, {
      matterId: matter.id,
      text: 'Customer shall pay undisputed invoices within sixty (60) days.',
      partySide: 'vendor',
      stance: 'protective',
    });
    expect(fallback.locality).toBe('local_only');
    expect(fallback.grounding.grounded).toBe(true);
    expect(fallback.proposedClause).toContain('thirty (30) days');
  });
});

describe('word.anonymizePlan & word.fillTemplatePlan', () => {
  test('anonymizePlan detects emails, phones, SSNs, dates, addresses, and party names deterministically even in Local Only without a model', async () => {
    engine = new CounselEngine({ workspaceRoot: tmp, drivers: [] });
    const matter = engine.createMatter({
      title: 'Local NDA',
      counterparty: 'Northwind Cloud LLC',
      locality: 'local_only',
    });

    const contract = [
      'Entered on January 15, 2027 between Acme Holdings Inc. and Northwind Cloud LLC.',
      'Notices: 450 Market Street, San Francisco, CA 94105.',
      'Contact legal@northwind.example or (415) 555-0199. Tax ref 12-3456789.',
      'Annual fee: $250,000.',
    ].join('\n');

    const plan = await runWordAnonymizePlan(engine, {
      matterId: matter.id,
      text: contract,
      useModel: false,
      includeAmounts: true,
    });

    expect(plan.usedModel).toBe(false);
    expect(plan.locality).toBe('local_only');
    const originals = plan.items.map(i => i.original);
    expect(originals).toContain('Northwind Cloud LLC');
    expect(originals).toContain('Acme Holdings Inc.');
    expect(originals).toContain('legal@northwind.example');
    expect(originals).toContain('(415) 555-0199');
    expect(originals).toContain('January 15, 2027');
    expect(originals).toContain('12-3456789');
    expect(originals).toContain('$250,000');
    expect(plan.items.every(i => i.occurrences >= 1)).toBe(true);
    // B8: anonymizePlan must warn about tracked deletions, unscanned regions, and deterministic-only personal names
    const warnText = plan.warnings.join(' ');
    expect(warnText).toMatch(/Not safe to share.*tracked changes/i);
    expect(warnText).toMatch(/headers, footers, comments/i);
    expect(warnText).toMatch(/personal names/i);
  });

  test('B7 & B5 & B8: anonymizePlan never crosses sentence boundaries or suffixes, unifies entity variants to one label, and uses token-bounded counts', async () => {
    const modelDriver = makeDriver('ollama/qwen3:14b', 'local', [
      JSON.stringify({
        entities: [{ original: 'Ann', category: 'person' }],
      }),
    ]);
    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [modelDriver],
      defaultProviderId: 'ollama/qwen3:14b',
    });
    const matter = engine.createMatter({
      title: 'Entity Boundary Matter',
      locality: 'local_only',
    });

    const contract = [
      'Agreement between Acme Holdings Inc. and Northwind Cloud LLC. Acme Holdings, Inc. shall pay all fees.',
      'Dana Roe is the project lead. Ann will announce the annual Annex review.',
    ].join('\n');

    // Deterministic-only pass (useModel: false)
    const detPlan = await runWordAnonymizePlan(engine, {
      matterId: matter.id,
      text: contract,
      useModel: false,
    });

    const orgItems = detPlan.items.filter(i => i.category === 'organization');
    const orgOriginals = orgItems.map(i => i.original);
    // Must NOT merge across the sentence boundary ("Northwind Cloud LLC. Acme Holdings, Inc.")
    expect(orgOriginals).toContain('Northwind Cloud LLC');
    expect(orgOriginals).toContain('Acme Holdings Inc.');
    expect(orgOriginals).toContain('Acme Holdings, Inc.');
    expect(orgOriginals.some(o => o.includes('LLC.') || (o.includes('Northwind') && o.includes('Acme')))).toBe(false);

    // "Acme Holdings Inc." and "Acme Holdings, Inc." MUST share the exact same [PARTY X] label
    const acmeNoComma = orgItems.find(i => i.original === 'Acme Holdings Inc.');
    const acmeWithComma = orgItems.find(i => i.original === 'Acme Holdings, Inc.');
    const northwind = orgItems.find(i => i.original === 'Northwind Cloud LLC');
    expect(acmeNoComma?.replacement).toBeTruthy();
    expect(acmeNoComma?.replacement).toBe(acmeWithComma?.replacement);
    expect(northwind?.replacement).not.toBe(acmeNoComma?.replacement);

    // Without model, personal name "Dana Roe" is not detected AND warning explicitly discloses this + short party names
    expect(detPlan.items.some(i => i.original === 'Dana Roe')).toBe(false);
    expect(detPlan.warnings.some(w => /personal names/i.test(w))).toBe(true);
    expect(detPlan.warnings.some(w => /short party references/i.test(w))).toBe(true);

    // With model returning "Ann", token-bounded preview count MUST be 1 (excluding announce/annual/Annex)
    const modelPlan = await runWordAnonymizePlan(engine, {
      matterId: matter.id,
      text: contract,
      useModel: true,
    });
    const annItem = modelPlan.items.find(i => i.original === 'Ann');
    expect(annItem?.occurrences).toBe(1);
  });

  test('R2: anonymizePlan detects dotted/initial party names in full, all-caps suffixes, and case-insensitive matter.md party names with unified labels', async () => {
    engine = new CounselEngine({ workspaceRoot: tmp, drivers: [] });
    const matter = engine.createMatter({
      title: 'Dotted & All-Caps Entities',
      counterparty: 'Northwind Cloud LLC',
      locality: 'local_only',
    });
    const existingMd = engine.workspace.readText(`matters/${matter.id}/matter.md`);
    engine.workspace.writeText(
      `matters/${matter.id}/matter.md`,
      existingMd.replace(/^---\n/, '---\nclient: Brightleaf Partners\n'),
    );

    const contract = [
      'THIS AGREEMENT IS MADE BY AND BETWEEN ACME HOLDINGS INC. AND NORTHWIND CLOUD LLC. ACME HOLDINGS, INC. shall pay Acme Holdings Inc. under this Agreement.',
      'Subcontractors include Amazing.com, Inc., J.P. Synthetic Inc., and Exhibit A. U.S. Widget Corp. Northwind Cloud LLC shall notify BRIGHTLEAF PARTNERS and Brightleaf Partners.',
    ].join('\n');

    const plan = await runWordAnonymizePlan(engine, {
      matterId: matter.id,
      text: contract,
      useModel: false,
    });

    const orgItems = plan.items.filter(i => i.category === 'organization');
    const orgOriginals = orgItems.map(i => i.original);

    // R2a: Dotted & initial party names MUST be captured in full (no leftover "J.P." / "U.S.")
    expect(orgOriginals).toContain('Amazing.com, Inc.');
    expect(orgOriginals).toContain('J.P. Synthetic Inc.');
    expect(orgOriginals).toContain('U.S. Widget Corp.');
    expect(orgOriginals).not.toContain('Synthetic Inc.');
    expect(orgOriginals).not.toContain('Widget Corp.');

    // R2b: ALL-CAPS corporate suffixes and case-insensitive matter.md party names MUST be captured cleanly
    expect(orgOriginals).toContain('ACME HOLDINGS INC.');
    expect(orgOriginals).toContain('ACME HOLDINGS, INC.');
    expect(orgOriginals).toContain('Acme Holdings Inc.');
    expect(orgOriginals).toContain('NORTHWIND CLOUD LLC');
    expect(orgOriginals).toContain('Northwind Cloud LLC');
    expect(orgOriginals).toContain('BRIGHTLEAF PARTNERS');
    expect(orgOriginals).toContain('Brightleaf Partners');

    // B7 preserved: never cross sentence boundaries, suffixes, or "Exhibit A."
    expect(orgOriginals.some(o => o.includes('Exhibit A'))).toBe(false);
    expect(orgOriginals.some(o => o.includes('LLC.') || (o.includes('NORTHWIND') && o.includes('ACME')))).toBe(false);
    expect(orgOriginals.some(o => /^BY\b|^AND\b|^BETWEEN\b|^MADE\b/i.test(o))).toBe(false);

    // Variants of the same entity (case & comma) MUST share ONE unified [PARTY X] label
    const acmeUpper = orgItems.find(i => i.original === 'ACME HOLDINGS INC.');
    const acmeUpperComma = orgItems.find(i => i.original === 'ACME HOLDINGS, INC.');
    const acmeMixed = orgItems.find(i => i.original === 'Acme Holdings Inc.');
    expect(acmeUpper?.replacement).toBeTruthy();
    expect(acmeUpper?.replacement).toBe(acmeUpperComma?.replacement);
    expect(acmeUpper?.replacement).toBe(acmeMixed?.replacement);

    const nwUpper = orgItems.find(i => i.original === 'NORTHWIND CLOUD LLC');
    const nwMixed = orgItems.find(i => i.original === 'Northwind Cloud LLC');
    expect(nwUpper?.replacement).toBeTruthy();
    expect(nwUpper?.replacement).toBe(nwMixed?.replacement);
    expect(nwUpper?.replacement).not.toBe(acmeUpper?.replacement);

    const blUpper = orgItems.find(i => i.original === 'BRIGHTLEAF PARTNERS');
    const blMixed = orgItems.find(i => i.original === 'Brightleaf Partners');
    expect(blUpper?.replacement).toBeTruthy();
    expect(blUpper?.replacement).toBe(blMixed?.replacement);
  });

  test('R1: fillTemplatePlan never fills system matter.md keys (title, stage, interaction_mode, locality, stays_local) into signature blocks or aliases execution_date to effective_date', async () => {
    engine = new CounselEngine({ workspaceRoot: tmp, drivers: [] });
    const matter = engine.createMatter({
      title: 'Project Synthetic MSA',
      counterparty: 'Northwind Cloud LLC',
      locality: 'local_only',
    });
    const existingMd = engine.workspace.readText(`matters/${matter.id}/matter.md`);
    engine.workspace.writeText(
      `matters/${matter.id}/matter.md`,
      existingMd.replace(/^---\n/, '---\neffective_date: March 1, 2027\n'),
    );

    const signatureBlock = [
      'Effective as of [EFFECTIVE DATE] with [COUNTERPARTY].',
      'IN WITNESS WHEREOF, the parties have executed this Agreement:',
      'By: ___________________________',
      'Name: [NAME]',
      'Title: [TITLE]',
      'Date: [EXECUTION DATE]',
      'Internal metadata traps: [STAGE] [INTERACTION MODE] [LOCALITY] [STAYS LOCAL]',
    ].join('\n');

    const plan = await runWordFillTemplatePlan(engine, {
      matterId: matter.id,
      text: signatureBlock,
      useModel: false,
    });

    const byPlaceholder = new Map(plan.items.map(i => [i.placeholder, i]));
    expect(byPlaceholder.get('[EFFECTIVE DATE]')?.proposedValue).toBe('March 1, 2027');
    expect(byPlaceholder.get('[COUNTERPARTY]')?.proposedValue).toBe('Northwind Cloud LLC');

    // System metadata keys and distinct execution_date MUST NEVER be filled from matter.md
    for (const mustStayUnresolved of [
      '[NAME]',
      '[TITLE]',
      '[EXECUTION DATE]',
      '[STAGE]',
      '[INTERACTION MODE]',
      '[LOCALITY]',
      '[STAYS LOCAL]',
    ]) {
      const item = byPlaceholder.get(mustStayUnresolved);
      expect(item).toBeDefined();
      expect(item?.status).toBe('unresolved');
      expect(item?.proposedValue).toBeNull();
      expect(item?.approved).toBe(false);
    }

    // Explicit lawyer override for [TITLE] still works when intentionally supplied
    const withOverride = await runWordFillTemplatePlan(engine, {
      matterId: matter.id,
      text: 'Title: [TITLE]',
      overrides: { '[TITLE]': 'General Counsel' },
      useModel: false,
    });
    expect(withOverride.items[0]?.proposedValue).toBe('General Counsel');
    expect(withOverride.items[0]?.source).toBe('User override');
  });

  test('B6: fillTemplatePlan uses exact normalized keys only and never guesses unrelated fields or party roles via regex', async () => {
    engine = new CounselEngine({ workspaceRoot: tmp, drivers: [] });
    const matter = engine.createMatter({
      title: 'Strict Fill Matter',
      counterparty: 'Northwind Cloud LLC',
      locality: 'local_only',
    });
    const existingMd = engine.workspace.readText(`matters/${matter.id}/matter.md`);
    engine.workspace.writeText(
      `matters/${matter.id}/matter.md`,
      existingMd.replace(
        /^---\n/,
        '---\nclient: Acme Holdings Inc.\ngoverning_law: Delaware\neffective_date: March 1, 2027\n',
      ),
    );

    const template = [
      'Parties: [CLIENT] and [COUNTERPARTY] as of [EFFECTIVE DATE] under [GOVERNING LAW].',
      'Bad-regex traps: [VENDOR ADDRESS], [PROVIDER NOTICE EMAIL], [COMPANY SIGNATORY TITLE],',
      '[CUSTOMER STATE OF INCORPORATION], [STATEMENT OF WORK NUMBER], [STATE OF INCORPORATION],',
      '[RECEIVING PARTY], and [LICENSOR].',
    ].join('\n');

    const plan = await runWordFillTemplatePlan(engine, {
      matterId: matter.id,
      text: template,
      useModel: false,
    });

    const byPlaceholder = new Map(plan.items.map(i => [i.placeholder, i]));
    // Exact keys still resolve cleanly
    expect(byPlaceholder.get('[CLIENT]')?.proposedValue).toBe('Acme Holdings Inc.');
    expect(byPlaceholder.get('[COUNTERPARTY]')?.proposedValue).toBe('Northwind Cloud LLC');
    expect(byPlaceholder.get('[EFFECTIVE DATE]')?.proposedValue).toBe('March 1, 2027');
    expect(byPlaceholder.get('[GOVERNING LAW]')?.proposedValue).toBe('Delaware');

    // Every unrelated compound placeholder and role-attribution placeholder MUST remain unresolved!
    for (const mustStayUnresolved of [
      '[VENDOR ADDRESS]',
      '[PROVIDER NOTICE EMAIL]',
      '[COMPANY SIGNATORY TITLE]',
      '[CUSTOMER STATE OF INCORPORATION]',
      '[STATEMENT OF WORK NUMBER]',
      '[STATE OF INCORPORATION]',
      '[RECEIVING PARTY]',
      '[LICENSOR]',
    ]) {
      const item = byPlaceholder.get(mustStayUnresolved);
      expect(item).toBeDefined();
      expect(item?.status).toBe('unresolved');
      expect(item?.proposedValue).toBeNull();
      expect(item?.approved).toBe(false);
    }
  });

  test('fillTemplatePlan resolves brackets from matter.md, term sheet, and model while leaving missing facts unresolved and blocking cross-matter paths', async () => {
    const localDriver = makeDriver('ollama/qwen3:14b', 'local', [
      JSON.stringify({
        fills: [
          {
            placeholder: '[PAYMENT TERMS]',
            proposedValue: 'thirty (30) days',
            confidence: 'high',
            source: 'Pasted Term Sheet / Notes',
          },
          {
            placeholder: '[ARBITRATION VENUE]',
            proposedValue: null,
            confidence: 'none',
            source: null,
            reason: 'Not specified in matter.md or term sheet.',
          },
        ],
      }),
    ]);

    engine = new CounselEngine({
      workspaceRoot: tmp,
      drivers: [localDriver],
      defaultProviderId: 'ollama/qwen3:14b',
    });
    const matter = engine.createMatter({
      title: 'Acme MSA',
      counterparty: 'Northwind Cloud LLC',
      locality: 'local_only',
    });
    const otherMatter = engine.createMatter({ title: 'Other Secret Matter', locality: 'local_only' });
    engine.workspace.writeText(`matters/${otherMatter.id}/secret.md`, 'Secret other matter data');

    // Enrich matter.md frontmatter with governing_law
    const existingMd = engine.workspace.readText(`matters/${matter.id}/matter.md`);
    engine.workspace.writeText(
      `matters/${matter.id}/matter.md`,
      existingMd.replace(/^---\n/, '---\ngoverning_law: State of Delaware\neffective_date: February 1, 2027\n'),
    );

    const template = [
      'This Agreement dated [EFFECTIVE DATE] is between Client and [COUNTERPARTY].',
      'Invoices are due within [PAYMENT TERMS].',
      'Governed by the laws of [GOVERNING LAW] with disputes in [ARBITRATION VENUE].',
    ].join('\n');

    const plan = await runWordFillTemplatePlan(engine, {
      matterId: matter.id,
      text: template,
      termSheetText: 'Commercial Terms: Payment Terms = thirty (30) days net from invoice.',
      useModel: true,
    });

    expect(plan.usedModel).toBe(true);
    expect(plan.resolvedCount).toBe(4);
    expect(plan.unresolvedCount).toBe(1);

    const byPlaceholder = new Map(plan.items.map(i => [i.placeholder, i]));
    expect(byPlaceholder.get('[COUNTERPARTY]')?.proposedValue).toBe('Northwind Cloud LLC');
    expect(byPlaceholder.get('[GOVERNING LAW]')?.proposedValue).toBe('State of Delaware');
    expect(byPlaceholder.get('[EFFECTIVE DATE]')?.proposedValue).toBe('February 1, 2027');
    expect(byPlaceholder.get('[PAYMENT TERMS]')?.proposedValue).toBe('thirty (30) days');
    expect(byPlaceholder.get('[ARBITRATION VENUE]')?.status).toBe('unresolved');
    expect(byPlaceholder.get('[ARBITRATION VENUE]')?.approved).toBe(false);

    // Cross-matter sourceDocPaths MUST fail closed!
    await expect(
      runWordFillTemplatePlan(engine, {
        matterId: matter.id,
        text: template,
        sourceDocPaths: [`matters/${otherMatter.id}/secret.md`],
        useModel: false,
      }),
    ).rejects.toThrow();
  });
});
