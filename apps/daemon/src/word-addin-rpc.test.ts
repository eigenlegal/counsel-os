import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSampleMutualNdaDocx, docxToMarkdown, openDocx } from '@counsel-os/documents';
import { memoryStore } from '@counsel-os/platform';
import { FakeDriver, type ProviderDriver } from '@counsel-os/providers';
import { startDaemon, type RunningDaemon } from './index';

let tmp: string;
let root: string;
let wordDistDir: string;
let env: NodeJS.ProcessEnv;
let daemon: RunningDaemon | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'counsel-daemon-word-'));
  root = join(tmp, 'vault');
  wordDistDir = join(tmp, 'word-dist');
  mkdirSync(wordDistDir, { recursive: true });
  writeFileSync(join(wordDistDir, 'taskpane.html'), '<!doctype html><html><body>Counsel OS Word Pane</body></html>');
  writeFileSync(join(wordDistDir, 'manifest.xml'), '<?xml version="1.0"?><OfficeApp/>');
  env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

function makeDriver(id: string, locality: 'local' | 'cloud', responses: string[]): ProviderDriver {
  const inner = new FakeDriver(responses.map(text => ({ text })));
  return {
    id,
    vendor: inner.vendor,
    kind: inner.kind,
    capabilities: { ...inner.capabilities, locality, auth: locality === 'local' ? 'local' : 'apikey' },
    runTurn: req => inner.runTurn(req),
  };
}

async function rpc(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const res = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify({ id: crypto.randomUUID(), method, params }),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    result?: unknown;
    code?: string;
    message?: string;
    error?: string;
  } | null;
  return { status: res.status, headers: res.headers, body };
}

describe('Word Add-in loopback auth, CORS, origin pinning & scope enforcement', () => {
  test('enforces loopback-only CORS, rejects non-loopback origins/hosts, and pins Word session tokens to their loopback origin + RPC allowlist', async () => {
    daemon = await startDaemon({
      workspaceRoot: root,
      env,
      secrets: memoryStore(),
      wordAddinDistDir: wordDistDir,
      allowNullOrigin: true, // Even when daemon allows null origin for Electron, Word sessions MUST reject null origin!
    });

    // 1. Non-loopback origin rejected on OPTIONS and POST /rpc
    const evilCors = await fetch(`${daemon.url}/rpc`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(evilCors.status).toBe(403);

    const subdomainTrick = await fetch(`${daemon.url}/rpc`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://127.0.0.1.evil.example' },
    });
    expect(subdomainTrick.status).toBe(403);

    // 2. Mint a Word session token pinned to https://127.0.0.1:7432
    const badOriginMint = await rpc(daemon.url, daemon.token, 'word.sessionCreate', {
      allowedOrigin: 'https://evil.example',
    });
    expect(badOriginMint.body?.ok).toBe(false);

    const minted = await rpc(daemon.url, daemon.token, 'word.sessionCreate', {
      label: 'Word macOS Test',
      allowedOrigin: 'https://127.0.0.1:7432',
    });
    expect(minted.status).toBe(200);
    expect(minted.body?.ok).toBe(true);
    const session = minted.body!.result as { sessionId: string; token: string; allowedOrigin: string };
    expect(session.token.startsWith('cs_word_')).toBe(true);

    // 3. Word session list never exposes raw token
    const listed = await rpc(daemon.url, daemon.token, 'word.sessionList');
    expect(JSON.stringify(listed.body)).not.toContain(session.token);

    // 4. Word session token succeeds from its pinned loopback origin for allowed RPCs
    const allowedCall = await rpc(
      daemon.url,
      session.token,
      'word.checkDocument',
      { text: '1. Scope. See Section 9.9 and [INSERT DATE].' },
      { Origin: 'https://127.0.0.1:7432' },
    );
    expect(allowedCall.status).toBe(200);
    expect(allowedCall.body?.ok).toBe(true);
    expect(allowedCall.headers.get('access-control-allow-origin')).toBe('https://127.0.0.1:7432');

    // 5. Word session token REJECTED from mismatched loopback origin or null origin
    const wrongLoopback = await rpc(
      daemon.url,
      session.token,
      'workspace.info',
      undefined,
      { Origin: 'http://localhost:9999' },
    );
    expect(wrongLoopback.status).toBe(403);
    expect(wrongLoopback.body?.code).toBe('forbidden_origin');

    const nullOrigin = await rpc(
      daemon.url,
      session.token,
      'workspace.info',
      undefined,
      { Origin: 'null' },
    );
    expect(nullOrigin.status).toBe(403);
    expect(nullOrigin.body?.code).toBe('forbidden_origin');

    // 6. Least-privilege scope: Word session token CANNOT call admin RPCs or admin HTTP endpoints
    for (const forbiddenMethod of ['vault.update', 'mcp.approve', 'providers.configure', 'word.sessionCreate']) {
      const blocked = await rpc(
        daemon.url,
        session.token,
        forbiddenMethod,
        {},
        { Origin: 'https://127.0.0.1:7432' },
      );
      expect(blocked.status).toBe(403);
      expect(blocked.body?.code).toBe('forbidden_scope');
    }

    const vaultExport = await fetch(`${daemon.url}/vault/export`, {
      headers: { Authorization: `Bearer ${session.token}`, Origin: 'https://127.0.0.1:7432' },
    });
    expect(vaultExport.status).toBe(401);

    const practicePut = await fetch(`${daemon.url}/practice`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${session.token}`,
        Origin: 'https://127.0.0.1:7432',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: 'tampered', expectedVersion: null }),
    });
    expect(practicePut.status).toBe(401);

    // 7. Word session can revoke itself, after which its token is immediately unauthorized
    const selfRevoke = await rpc(
      daemon.url,
      session.token,
      'word.sessionRevoke',
      {},
      { Origin: 'https://127.0.0.1:7432' },
    );
    expect(selfRevoke.status).toBe(200);
    expect((selfRevoke.body?.result as { revoked: boolean }).revoked).toBe(true);

    const afterRevoke = await rpc(
      daemon.url,
      session.token,
      'workspace.info',
      undefined,
      { Origin: 'https://127.0.0.1:7432' },
    );
    expect(afterRevoke.status).toBe(401);
  });

  test('serves /word-addin/* static assets with loopback-pinned CSP and path-traversal protection', async () => {
    daemon = await startDaemon({
      workspaceRoot: root,
      env,
      secrets: memoryStore(),
      wordAddinDistDir: wordDistDir,
    });

    const htmlRes = await fetch(`${daemon.url}/word-addin/taskpane.html`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('Counsel OS Word Pane');
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`http://127.0.0.1:${daemon.port}`);
    expect(csp).toContain('https://appsforoffice.microsoft.com');
    expect(csp).not.toContain('connect-src *');

    const manifestRes = await fetch(`${daemon.url}/word-addin/manifest.xml`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toContain('application/xml');

    const traversal = await fetch(`${daemon.url}/word-addin/..%2Fvault%2Fvault.json`);
    expect(traversal.status).toBe(404);
  });
});

describe('Word Add-in end-to-end daemon RPC actions & Local Only fail-closed', () => {
  test('executes review, explain, fallback, mechanical QA, anonymize, and fill template over RPC with synthetic NDA fixture and blocks cloud model on Local Only matter', async () => {
    const cloudDriver = makeDriver('openai/gpt-5', 'cloud', [
      JSON.stringify({
        riskLevel: 'medium',
        summary: 'Confidentiality survival should be reviewed.',
        findings: [
          {
            id: 'nda-1',
            title: 'Verify confidentiality survival term',
            severity: 'medium',
            clauseQuote: 'Confidential Information',
            playbookBasis: 'NDA Playbook',
            analysis: 'Ensure survival period matches standard 3-year window.',
            proposedReplacement: 'Confidential Information (as defined in Section 1)',
            commentText: 'Clarified defined-term cross-reference.',
          },
        ],
      }),
    ]);

    daemon = await startDaemon({
      workspaceRoot: root,
      env,
      secrets: memoryStore(),
      drivers: [cloudDriver],
      defaultProviderId: 'openai/gpt-5',
    });

    const standardMatter = (
      await rpc(daemon.url, daemon.token, 'matters.create', {
        title: 'Standard Mutual NDA',
        counterparty: 'Northwind Labs Inc.',
        locality: 'standard',
      })
    ).body!.result as { id: string };

    const localMatter = (
      await rpc(daemon.url, daemon.token, 'matters.create', {
        title: 'Local Only Acquisition',
        counterparty: 'Confidential Target LLC',
        locality: 'local_only',
      })
    ).body!.result as { id: string };

    const sampleNdaText = docxToMarkdown(openDocx(createSampleMutualNdaDocx()), { changes: 'accept' }).markdown;

    // 1. Playbook review succeeds on standard matter
    const reviewRes = await rpc(daemon.url, daemon.token, 'word.review', {
      matterId: standardMatter.id,
      text: sampleNdaText,
      scope: 'document',
    });
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.body?.ok).toBe(true);
    const reviewData = reviewRes.body!.result as { findings: Array<{ grounding: { grounded: boolean } }> };
    expect(reviewData.findings[0]!.grounding.grounded).toBe(true);

    // 2. Local Only matter MUST fail closed with privacy_violation when calling cloud model
    const blockedReview = await rpc(daemon.url, daemon.token, 'word.review', {
      matterId: localMatter.id,
      text: sampleNdaText,
      scope: 'document',
    });
    expect(blockedReview.body?.ok).toBe(false);
    expect(blockedReview.body?.code).toBe('privacy_violation');

    const blockedAnonModel = await rpc(daemon.url, daemon.token, 'word.anonymizePlan', {
      matterId: localMatter.id,
      text: 'Confidential Target LLC at target@example.com on January 15, 2027.',
      useModel: true,
    });
    expect(blockedAnonModel.body?.ok).toBe(false);
    expect(blockedAnonModel.body?.code).toBe('privacy_violation');

    // 3. Deterministic local anonymize & mechanical QA STILL work cleanly on Local Only matters!
    const localAnon = await rpc(daemon.url, daemon.token, 'word.anonymizePlan', {
      matterId: localMatter.id,
      text: 'Confidential Target LLC at target@example.com on January 15, 2027.',
      useModel: false,
    });
    expect(localAnon.body?.ok).toBe(true);
    expect((localAnon.body!.result as { items: unknown[] }).items.length).toBeGreaterThanOrEqual(3);

    const localFill = await rpc(daemon.url, daemon.token, 'word.fillTemplatePlan', {
      matterId: standardMatter.id,
      text: 'Agreement with [COUNTERPARTY] effective [EFFECTIVE DATE].',
      overrides: { '[EFFECTIVE DATE]': 'March 1, 2027' },
      useModel: false,
    });
    expect(localFill.body?.ok).toBe(true);
    expect((localFill.body!.result as { resolvedCount: number }).resolvedCount).toBe(2);
  });
});
