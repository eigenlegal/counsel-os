import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivacyViolationError } from '@counsel-os/contracts';
import { createVaultSecretStore, memoryStore } from '@counsel-os/platform';
import { verifyMatterProvenance, WorkspaceStore } from '@counsel-os/storage';
import {
  assertPartnerConnectorAllowed,
  BUILTIN_PARTNER_MANIFESTS,
  ConnectorManifest,
  PartnerConnectorRegistry,
  resolvePartnerVaultKeychainKey,
  type PartnerConnectorPlugin,
} from './partner-connector';
import {
  SYNTHETIC_CLOUD_PARTNER_MANIFEST,
  SYNTHETIC_LOCAL_PARTNER_MANIFEST,
  syntheticLocalPartnerPlugin,
} from './reference-lawpack';

describe('PartnerConnector / NormSource zero-data-custody contract', () => {
  let root: string;
  let workspace: WorkspaceStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'counsel-processes-partner-'));
    workspace = new WorkspaceStore(root);
    workspace.ensureLayout();
    workspace.writeText('matters/m-partner/matter.md', '---\ntitle: Partner Test\nlocality: standard\n---\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('validates ConnectorManifest schema, built-in manifests, and strict vault Keychain key prefixes', () => {
    expect(BUILTIN_PARTNER_MANIFESTS.map(m => m.id).sort()).toEqual([
      'courtlistener',
      'ecfr',
      'edgar',
      'uscode',
    ]);
    for (const m of BUILTIN_PARTNER_MANIFESTS) {
      expect(m.zeroDataCustody).toBe(true);
    }

    expect(resolvePartnerVaultKeychainKey('vault-a', SYNTHETIC_CLOUD_PARTNER_MANIFEST)).toBe(
      'vault:vault-a:partner:synthetic_cloud_docket',
    );
    expect(resolvePartnerVaultKeychainKey('vault-a', SYNTHETIC_LOCAL_PARTNER_MANIFEST)).toBeNull();

    // Rejects api_key connector without keychainKey
    expect(() =>
      ConnectorManifest.parse({
        id: 'bad-partner',
        name: 'Bad Partner',
        publisher: 'Example',
        domain: 'dockets',
        authType: 'api_key',
        rateLimit: { requestsPerMinute: 10 },
        locality: 'cloud',
      }),
    ).toThrow();

    // Rejects non-vault-isolated keychainKey prefix
    expect(() =>
      ConnectorManifest.parse({
        id: 'bad-prefix',
        name: 'Bad Prefix',
        publisher: 'Example',
        domain: 'dockets',
        authType: 'api_key',
        keychainKey: 'raw_api_key',
        rateLimit: { requestsPerMinute: 10 },
        locality: 'cloud',
      }),
    ).toThrow();

    // Rejects non-https docsUrl
    expect(() =>
      ConnectorManifest.parse({
        id: 'bad-docs',
        name: 'Bad Docs',
        publisher: 'Example',
        domain: 'dockets',
        authType: 'none',
        docsUrl: 'http://insecure.example.invalid/docs',
        rateLimit: { requestsPerMinute: 10 },
        locality: 'cloud',
      }),
    ).toThrow();
  });

  test('enforces strict per-vault Keychain isolation (no cross-vault or global leakage even under shared_local_only)', async () => {
    const rawKeychain = memoryStore({
      'partner:synthetic_cloud_docket': 'GLOBAL-KEY-MUST-NOT-LEAK',
    });
    const vaultASecrets = createVaultSecretStore(rawKeychain, {
      vaultId: 'vault-alpha',
      credentialScope: 'shared_local_only',
    });
    const vaultBSecrets = createVaultSecretStore(rawKeychain, {
      vaultId: 'vault-beta',
      credentialScope: 'shared_local_only',
    });

    vaultASecrets.set('partner:synthetic_cloud_docket', 'ALPHA-PARTNER-SECRET');

    const observedCreds: Array<string | null> = [];
    const cloudPlugin: PartnerConnectorPlugin = {
      manifest: SYNTHETIC_CLOUD_PARTNER_MANIFEST,
      query(_req, ctx) {
        observedCreds.push(ctx.credential);
        return [
          {
            connectorId: SYNTHETIC_CLOUD_PARTNER_MANIFEST.id,
            publisher: SYNTHETIC_CLOUD_PARTNER_MANIFEST.publisher,
            citation: 'SYN-DOCKET-42',
            title: 'Synthetic Docket Standing Order 42',
            jurisdiction: 'US-DE',
            hierarchy: 'court_rule',
            url: 'https://api.example.invalid/v1/dockets/42',
            versionDate: '2026-06-01',
            retrievedAt: ctx.now.toISOString(),
            bodyText: 'Electronic service notice requires 14 calendar days advance filing.',
            verificationStatus: 'verified_live',
          },
        ];
      },
    };

    const registry = new PartnerConnectorRegistry();
    registry.registerPlugin(cloudPlugin);

    // Vault A succeeds with its own vault-scoped credential and writes verified citation provenance
    const resA = await registry.executeQuery({
      connectorId: SYNTHETIC_CLOUD_PARTNER_MANIFEST.id,
      query: { query: 'standing order 42' },
      vaultId: 'vault-alpha',
      matterId: 'm-partner',
      matterLocality: 'standard',
      vaultSecrets: vaultASecrets,
      workspace,
      actor: { id: 'actor:vault:vault-alpha', name: 'Alex Morgan', kind: 'counsel' },
    });
    expect(observedCreds).toEqual(['ALPHA-PARTNER-SECRET']);
    expect(resA.norms).toHaveLength(1);
    expect(resA.receipts).toHaveLength(1);
    expect(resA.norms[0]!.sourceRef.kind).toBe('provenance_receipt');

    // Verify cryptographic receipt integrity on disk
    const verified = verifyMatterProvenance(workspace, 'm-partner');
    expect(verified.receipts).toHaveLength(1);
    expect(verified.receipts[0]!.artifactIntegrity).toBe('verified');
    expect(verified.receipts[0]!.receiptTampered).toBe(false);

    // Vault B MUST NOT inherit Vault A's key OR the global unscoped key!
    await expect(
      registry.executeQuery({
        connectorId: SYNTHETIC_CLOUD_PARTNER_MANIFEST.id,
        query: { query: 'standing order 42' },
        vaultId: 'vault-beta',
        matterId: 'm-partner',
        matterLocality: 'standard',
        vaultSecrets: vaultBSecrets,
        workspace,
      }),
    ).rejects.toThrow(/requires api_key credential/);
  });

  test('blocks cloud PartnerConnectors on local_only and unapproved enterprise_only matters while allowing local connectors', async () => {
    expect(() => assertPartnerConnectorAllowed(SYNTHETIC_CLOUD_PARTNER_MANIFEST, 'local_only')).toThrow(
      PrivacyViolationError,
    );
    expect(() => assertPartnerConnectorAllowed(SYNTHETIC_CLOUD_PARTNER_MANIFEST, 'enterprise_only')).toThrow(
      PrivacyViolationError,
    );
    expect(() => assertPartnerConnectorAllowed(SYNTHETIC_LOCAL_PARTNER_MANIFEST, 'local_only')).not.toThrow();

    const registry = new PartnerConnectorRegistry();
    registry.registerPlugin(syntheticLocalPartnerPlugin);
    const localRes = await registry.executeQuery({
      connectorId: SYNTHETIC_LOCAL_PARTNER_MANIFEST.id,
      query: { query: 'liability cap' },
      vaultId: 'vault-local',
      matterId: 'm-partner',
      matterLocality: 'local_only',
      workspace,
    });
    expect(localRes.records).toHaveLength(3);
    expect(localRes.receipts).toHaveLength(3);
  });

  test('enforces local rateLimit.requestsPerMinute per connector', async () => {
    const tightPlugin: PartnerConnectorPlugin = {
      manifest: ConnectorManifest.parse({
        id: 'synthetic-tight-limit',
        name: 'Tight Limit Publisher',
        publisher: 'Synthetic Press',
        domain: 'test',
        authType: 'none',
        rateLimit: { requestsPerMinute: 2 },
        locality: 'local',
      }),
      query(_req, ctx) {
        return [
          {
            connectorId: 'synthetic-tight-limit',
            publisher: 'Synthetic Press',
            citation: 'SYN-RL-1',
            jurisdiction: 'US-SYN',
            hierarchy: 'policy',
            url: 'https://docs.example.invalid/rl-1',
            versionDate: '2026-01-01',
            retrievedAt: ctx.now.toISOString(),
            bodyText: 'Rate-limited citation payload.',
            verificationStatus: 'verified_cached',
          },
        ];
      },
    };
    const registry = new PartnerConnectorRegistry();
    registry.registerPlugin(tightPlugin);
    const fixedNow = new Date('2026-12-31T10:00:00.000Z');

    await registry.executeQuery({
      connectorId: 'synthetic-tight-limit',
      query: { query: 'q1' },
      vaultId: 'v1',
      matterLocality: 'standard',
      now: fixedNow,
    });
    await registry.executeQuery({
      connectorId: 'synthetic-tight-limit',
      query: { query: 'q2' },
      vaultId: 'v1',
      matterLocality: 'standard',
      now: new Date(fixedNow.getTime() + 1000),
    });
    await expect(
      registry.executeQuery({
        connectorId: 'synthetic-tight-limit',
        query: { query: 'q3' },
        vaultId: 'v1',
        matterLocality: 'standard',
        now: new Date(fixedNow.getTime() + 2000),
      }),
    ).rejects.toThrow(/rate limit exceeded/i);
  });

  test('preserves prototype query() and instance binding on class-based PartnerConnectorPlugin', async () => {
    class ClassBasedPartnerPlugin implements PartnerConnectorPlugin {
      private readonly tag = 'CLASS-SYN';
      readonly manifest = ConnectorManifest.parse({
        id: 'synthetic-class-plugin',
        name: 'Class-Based Synthetic Publisher',
        publisher: 'Synthetic Press',
        domain: 'test',
        authType: 'none',
        rateLimit: { requestsPerMinute: 60 },
        locality: 'local',
      });

      query(_req: { query: string }, ctx: { now: Date }) {
        return [
          {
            connectorId: this.manifest.id,
            publisher: this.manifest.publisher,
            citation: `${this.tag}-1`,
            jurisdiction: 'US-SYN',
            hierarchy: 'policy' as const,
            url: 'https://docs.example.invalid/class-1',
            versionDate: '2026-01-01',
            retrievedAt: ctx.now.toISOString(),
            bodyText: 'Prototype method query succeeded with preserved instance state.',
            verificationStatus: 'verified_cached' as const,
          },
        ];
      }
    }

    const registry = new PartnerConnectorRegistry();
    registry.registerPlugin(new ClassBasedPartnerPlugin());
    expect(typeof registry.getPlugin('synthetic-class-plugin')!.query).toBe('function');

    const res = await registry.executeQuery({
      connectorId: 'synthetic-class-plugin',
      query: { query: 'class check' },
      vaultId: 'v1',
      matterLocality: 'local_only',
    });
    expect(res.records).toHaveLength(1);
    expect(res.records[0]!.citation).toBe('CLASS-SYN-1');
  });

  test('enforces local rateLimit.burst and rateLimit.concurrency per connector', async () => {
    let releaseFirst!: () => void;
    let firstBlocked = false;
    const burstAndConcurrencyPlugin: PartnerConnectorPlugin = {
      manifest: ConnectorManifest.parse({
        id: 'synthetic-burst-concurrency',
        name: 'Burst & Concurrency Publisher',
        publisher: 'Synthetic Press',
        domain: 'test',
        authType: 'none',
        rateLimit: { requestsPerMinute: 60, burst: 2, concurrency: 1 },
        locality: 'local',
      }),
      async query(req, ctx) {
        if (req.query === 'hold') {
          firstBlocked = true;
          await new Promise<void>(resolve => {
            releaseFirst = resolve;
          });
        }
        return [
          {
            connectorId: 'synthetic-burst-concurrency',
            publisher: 'Synthetic Press',
            citation: `SYN-BC-${req.query}`,
            jurisdiction: 'US-SYN',
            hierarchy: 'policy',
            url: 'https://docs.example.invalid/bc',
            versionDate: '2026-01-01',
            retrievedAt: ctx.now.toISOString(),
            bodyText: 'Burst/concurrency verified.',
            verificationStatus: 'verified_cached',
          },
        ];
      },
    };

    const registry = new PartnerConnectorRegistry();
    registry.registerPlugin(burstAndConcurrencyPlugin);
    const t0 = new Date('2026-12-31T10:00:00.000Z');

    // Concurrency=1 blocks second in-flight call and releases on completion
    const inFlight = registry.executeQuery({
      connectorId: 'synthetic-burst-concurrency',
      query: { query: 'hold' },
      vaultId: 'v1',
      matterLocality: 'standard',
      now: t0,
    });
    expect(firstBlocked).toBe(true);
    await expect(
      registry.executeQuery({
        connectorId: 'synthetic-burst-concurrency',
        query: { query: 'concurrent' },
        vaultId: 'v1',
        matterLocality: 'standard',
        now: t0,
      }),
    ).rejects.toThrow(/concurrency limit exceeded/i);
    releaseFirst();
    await inFlight;

    // Burst=2: 1 token used above, 2nd at t0 succeeds, 3rd at t0 hits burst limit
    await registry.executeQuery({
      connectorId: 'synthetic-burst-concurrency',
      query: { query: 'b2' },
      vaultId: 'v1',
      matterLocality: 'standard',
      now: t0,
    });
    await expect(
      registry.executeQuery({
        connectorId: 'synthetic-burst-concurrency',
        query: { query: 'b3' },
        vaultId: 'v1',
        matterLocality: 'standard',
        now: t0,
      }),
    ).rejects.toThrow(/burst exceeded/i);

    // After 1000ms (60 rpm = 1 token/sec), 1 burst token refills and succeeds
    const afterRefill = await registry.executeQuery({
      connectorId: 'synthetic-burst-concurrency',
      query: { query: 'b4' },
      vaultId: 'v1',
      matterLocality: 'standard',
      now: new Date(t0.getTime() + 1000),
    });
    expect(afterRefill.records).toHaveLength(1);
  });
});
