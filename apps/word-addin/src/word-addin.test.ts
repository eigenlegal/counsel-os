import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSampleMutualNdaDocx, docxToMarkdown, openDocx } from '@counsel-os/documents';
import { renderManifestXml } from '../scripts/sideload';
import { assertLoopbackDaemonUrl, WordDaemonClient } from './daemon-client';
import { evaluateProviderForLocality, privacyBadgeInfo } from './policy';
import {
  buildTrackedChangeOoxml,
  buildWordSearchQuery,
  createMockWordBridge,
  WORD_SEARCH_MAX_CHARS,
} from './word-bridge';

describe('Loopback-only daemon client guard', () => {
  test('accepts loopback URLs and rejects any cloud or LAN URL before fetch', () => {
    expect(assertLoopbackDaemonUrl('http://127.0.0.1:7431')).toBe('http://127.0.0.1:7431');
    expect(assertLoopbackDaemonUrl('https://127.0.0.1:7432/word-addin/')).toBe('https://127.0.0.1:7432');
    expect(assertLoopbackDaemonUrl('https://localhost:7432')).toBe('https://localhost:7432');
    expect(assertLoopbackDaemonUrl('http://[::1]:7431')).toBe('http://[::1]:7431');

    expect(() => assertLoopbackDaemonUrl('https://api.example.com')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackDaemonUrl('http://192.168.1.42:7431')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackDaemonUrl('https://127.0.0.1.evil.example')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackDaemonUrl('http://user:pass@127.0.0.1:7431')).toThrow(/credentials/i);
    expect(() => assertLoopbackDaemonUrl('file:///etc/passwd')).toThrow(/http/i);
  });

  test('WordDaemonClient sends Authorization Bearer header strictly to loopback /rpc', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    const client = new WordDaemonClient({
      daemonUrl: 'https://127.0.0.1:7432',
      token: 'cs_word_test_token_123456',
      fetch: (async (input, init) => {
        capturedUrl = String(input);
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get('authorization') ?? '';
        return Response.json({ id: '1', ok: true, result: { version: '2.0.0', workspaceRoot: '/tmp', workspaceLocality: 'local_only' } });
      }) as typeof fetch,
    });

    const info = await client.workspaceInfo();
    expect(capturedUrl).toBe('https://127.0.0.1:7432/rpc');
    expect(capturedAuth).toBe('Bearer cs_word_test_token_123456');
    expect(info.workspaceLocality).toBe('local_only');
  });
});

describe('Fail-closed UI privacy policy evaluation', () => {
  test('blocks cloud/enterprise providers on Local Only and cloud providers on Enterprise Cloud Only', () => {
    const localProv = { id: 'ollama/qwen3:14b', vendor: 'ollama', model: 'qwen3:14b', locality: 'local' as const, available: true };
    const entProv = { id: 'azure/gpt-5', vendor: 'azure', model: 'gpt-5', locality: 'enterprise' as const, available: true };
    const cloudProv = { id: 'openai/gpt-5', vendor: 'openai', model: 'gpt-5', locality: 'cloud' as const, available: true };

    expect(evaluateProviderForLocality('local_only', localProv).allowed).toBe(true);
    expect(evaluateProviderForLocality('local_only', entProv).allowed).toBe(false);
    expect(evaluateProviderForLocality('local_only', cloudProv).allowed).toBe(false);
    expect(evaluateProviderForLocality('local_only', null).allowed).toBe(false);

    expect(evaluateProviderForLocality('enterprise_only', localProv).allowed).toBe(true);
    expect(evaluateProviderForLocality('enterprise_only', entProv).allowed).toBe(true);
    expect(evaluateProviderForLocality('enterprise_only', cloudProv).allowed).toBe(false);

    expect(evaluateProviderForLocality('standard', cloudProv).allowed).toBe(true);

    expect(privacyBadgeInfo('local_only').label).toBe('Local Only');
    expect(privacyBadgeInfo('enterprise_only').label).toBe('Enterprise Cloud Only');
    expect(privacyBadgeInfo('standard').label).toBe('Standard');
  });
});

describe('Mock Office.js WordHostBridge & OOXML tracked changes', () => {
  test('enables native Track Changes, applies tracked redline + anchored comment, and generates valid OOXML', async () => {
    const ndaMd = docxToMarkdown(openDocx(createSampleMutualNdaDocx()), { changes: 'accept' }).markdown;
    const paragraphs = ndaMd.split(/\n+/).filter(Boolean);
    const bridge = createMockWordBridge({
      documentName: 'Sample-Mutual-NDA.docx',
      paragraphs,
      selectionText: paragraphs[0] ?? '',
    });

    const snap = await bridge.getDocumentSnapshot('document');
    expect(snap.paragraphs.length).toBeGreaterThan(2);
    expect(bridge.state.changeTrackingMode).toBe('off');

    const target = paragraphs[1]!;
    const replacement = `${target} (subject to mutual written consent)`;
    const res = await bridge.applyTrackedEdit({
      targetQuote: target,
      replacementText: replacement,
      commentText: 'Added mutual written consent qualifier per playbook.',
      trackChanges: true,
      useOoxml: true,
      author: 'Counsel OS',
    });

    expect(res.applied).toBe(true);
    expect(res.trackedChangesEnabled).toBe(true);
    expect(res.commentInserted).toBe(true);
    expect(bridge.state.changeTrackingMode).toBe('trackAll');
    expect(bridge.state.revisions).toHaveLength(1);
    expect(bridge.state.revisions[0]!.ooxml).toContain('<w:del ');
    expect(bridge.state.revisions[0]!.ooxml).toContain('<w:ins ');
    expect(bridge.state.comments).toHaveLength(1);
    expect(bridge.getText()).toContain('(subject to mutual written consent)');
  });

  test('batch anonymize & template fill strictly skip unapproved items and only mutate approved ones', async () => {
    const bridge = createMockWordBridge({
      paragraphs: [
        'Agreement dated [EFFECTIVE DATE] between Acme Holdings Inc. and Northwind Cloud LLC.',
        'Contact billing@northwind.example. Governed by [GOVERNING LAW].',
      ],
    });

    const report = await bridge.applyBatchReplacements(
      [
        { id: '1', find: 'Acme Holdings Inc.', replace: '[PARTY A]', approved: true },
        { id: '2', find: 'Northwind Cloud LLC', replace: '[PARTY B]', approved: false },
        { id: '3', find: '[EFFECTIVE DATE]', replace: 'January 15, 2027', approved: true },
        { id: '4', find: '[GOVERNING LAW]', replace: '', approved: true },
      ],
      { trackChanges: true },
    );

    expect(report.appliedCount).toBe(2);
    expect(report.skippedCount).toBe(2);
    expect(report.trackedChangesEnabled).toBe(true);
    const updated = bridge.getText();
    expect(updated).toContain('[PARTY A]');
    expect(updated).toContain('Northwind Cloud LLC'); // Unapproved item untouched!
    expect(updated).toContain('January 15, 2027');
    expect(updated).toContain('[GOVERNING LAW]'); // Empty replacement untouched!
  });

  test('buildWordSearchQuery respects Office.js 255-char search limit and buildTrackedChangeOoxml escapes XML safely', () => {
    const longClause = 'A'.repeat(400);
    expect(buildWordSearchQuery(longClause).length).toBeLessThanOrEqual(WORD_SEARCH_MAX_CHARS);

    const ooxml = buildTrackedChangeOoxml({
      deletedText: 'Fees < $10,000 & taxes',
      insertedText: 'Fees <= $50,000 & "reasonable" expenses',
      author: 'Counsel <OS>',
    });
    expect(ooxml).toContain('Fees &lt; $10,000 &amp; taxes');
    expect(ooxml).toContain('&quot;reasonable&quot;');
    expect(ooxml).toContain('w:author="Counsel &lt;OS&gt;"');
  });

  test('manifest.xml is valid loopback-only Office Add-in XML with WordApi 1.5 requirement and renders custom loopback ports cleanly', () => {
    const raw = readFileSync(join(import.meta.dir, '..', 'manifest.xml'), 'utf8');
    expect(raw).toContain('<OfficeApp');
    expect(raw).toContain('<Host Name="Document" />');
    expect(raw).toContain('<Set Name="WordApi" MinVersion="1.5" />');
    expect(raw).toContain('https://127.0.0.1:7432/word-addin/taskpane.html');
    expect(raw).not.toContain('http://0.0.0.0');

    const rendered = renderManifestXml(raw, 8443);
    expect(rendered).toContain('https://127.0.0.1:8443/word-addin/taskpane.html');
    expect(rendered).toContain('https://localhost:8443');
    expect(rendered).not.toContain(':7432');

    // Verify docs/word-addin.md discloses Office.js CDN and Anonymize tracked-deletion/unscanned/short-name warnings
    const docs = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'word-addin.md'), 'utf8');
    expect(docs).toContain('appsforoffice.microsoft.com/lib/1/hosted/office.js');
    expect(docs).toMatch(/Not safe to share externally until all tracked changes are accepted/i);
    expect(docs).toMatch(/headers, footers, margin comments/i);
    expect(docs).toMatch(/short\/informal party references/i);
  });
});
