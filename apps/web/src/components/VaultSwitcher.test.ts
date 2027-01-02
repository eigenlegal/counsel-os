import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { VaultListEntry, VaultListResponse, VaultManifest } from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import {
  canRemoveVaultEntry,
  duplicateVaultNameSet,
  findFallbackVaultForActiveRemoval,
  formatVaultShortPath,
  isVaultMissingOnDisk,
  VaultSwitcher,
} from './VaultSwitcher';

const mockClient = {
  call: async () => {
    throw new Error('not expected during static render');
  },
} as unknown as CounselClient;

const activeManifest: VaultManifest = {
  version: 1,
  id: 'active-co-1111aaaa',
  name: 'Northstar Co',
  kind: 'company',
  principal: 'Northstar Holdings Inc.',
  defaultLocality: 'local_only',
  autonomyCeiling: 'L2',
  credentialScope: 'isolated',
  connectors: {},
  mcpServers: [],
};

const vaultsFixture: VaultListEntry[] = [
  {
    id: 'active-co-1111aaaa',
    name: 'Northstar Co',
    kind: 'company',
    path: '/synthetic/northstar',
    defaultLocality: 'local_only',
    autonomyCeiling: 'L2',
    credentialScope: 'isolated',
    existsOnDisk: true,
  },
  {
    id: 'archive-client-2222bbbb',
    name: 'Archive Client',
    kind: 'client',
    path: '/synthetic/archive-client',
    defaultLocality: 'enterprise_only',
    autonomyCeiling: 'L2',
    credentialScope: 'isolated',
    existsOnDisk: true,
  },
  {
    id: 'stale-synth-3333cccc',
    name: 'Synth',
    kind: 'company',
    path: '/tmp/deleted-synth-vault',
    defaultLocality: 'standard',
    autonomyCeiling: 'L2',
    credentialScope: 'isolated',
    existsOnDisk: false,
  },
];

describe('VaultSwitcher missing-folder & remove/forget UX', () => {
  test('classifies missing vs existing vaults and removal eligibility cleanly', () => {
    const [active, existingInactive, missingInactive] = vaultsFixture;
    expect(isVaultMissingOnDisk(active!)).toBe(false);
    expect(isVaultMissingOnDisk(missingInactive!)).toBe(true);

    // Missing non-active vault: instant removal allowed without extra confirmation
    expect(
      canRemoveVaultEntry(missingInactive!, {
        activeVaultId: active!.id,
        isDesktop: true,
        allVaults: vaultsFixture,
      }),
    ).toEqual({ allowed: true, needsConfirmation: false });

    // Existing non-active vault: forgetting allowed WITH confirmation
    expect(
      canRemoveVaultEntry(existingInactive!, {
        activeVaultId: active!.id,
        isDesktop: true,
        allVaults: vaultsFixture,
      }),
    ).toEqual({ allowed: true, needsConfirmation: true });

    // Active existing vault: refused
    expect(
      canRemoveVaultEntry(active!, {
        activeVaultId: active!.id,
        isDesktop: true,
        allVaults: vaultsFixture,
      }),
    ).toEqual({ allowed: false, needsConfirmation: false });

    // Active missing vault in Desktop with another existing vault: allowed via switchToVault + confirmation
    const activeMissing: VaultListEntry = { ...active!, existsOnDisk: false };
    const listWithMissingActive = [activeMissing, existingInactive!, missingInactive!];
    expect(findFallbackVaultForActiveRemoval(listWithMissingActive, activeMissing.id)?.id).toBe(existingInactive!.id);
    expect(
      canRemoveVaultEntry(activeMissing, {
        activeVaultId: activeMissing.id,
        isDesktop: true,
        allVaults: listWithMissingActive,
      }),
    ).toEqual({
      allowed: true,
      needsConfirmation: true,
      switchToVault: existingInactive!,
    });

    // Active missing vault with NO other existing vault on disk: refused
    expect(
      canRemoveVaultEntry(activeMissing, {
        activeVaultId: activeMissing.id,
        isDesktop: true,
        allVaults: [activeMissing, missingInactive!],
      }),
    ).toEqual({ allowed: false, needsConfirmation: false });
  });

  test('renders Missing folder badge, Remove action for missing vaults, Forget action for non-active vaults, and no Remove action for active existing vault', () => {
    const registry: VaultListResponse = {
      version: 1,
      activeVaultId: activeManifest.id,
      vaults: vaultsFixture,
    };

    const html = renderToStaticMarkup(
      React.createElement(VaultSwitcher, {
        client: mockClient,
        vault: activeManifest,
        registry,
        workspaceRoot: '/synthetic/northstar',
        onVaultUpdated: () => {},
        onRefreshRegistry: async () => {},
        initialOpen: true,
        initialMode: 'list',
      }),
    );

    expect(html).toContain('Sovereign Vaults');
    expect(html).toContain('Missing folder');
    expect(html).toContain('aria-label="Remove Synth"');
    expect(html).toContain('aria-label="Forget Archive Client"');
    expect(html).not.toContain('aria-label="Remove Northstar Co"');
    expect(html).not.toContain('aria-label="Forget Northstar Co"');
  });

  test('renders short paths to disambiguate duplicate vault names and missing folders', () => {
    expect(formatVaultShortPath('/tmp/deleted-synth-vault')).toBe('/tmp/deleted-synth-vault');
    expect(formatVaultShortPath('/Users/synthetic/workspace/deep/nested/Synth')).toBe('…/deep/nested/Synth');

    const duplicateVaults: VaultListEntry[] = [
      vaultsFixture[0]!,
      {
        id: 'synth-live-4444dddd',
        name: 'Synth',
        kind: 'company',
        path: '/Users/synthetic/projects/live/Synth',
        defaultLocality: 'local_only',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
        existsOnDisk: true,
      },
      {
        id: 'synth-stale-5555eeee',
        name: 'Synth',
        kind: 'company',
        path: '/var/folders/tmp/stale/Synth',
        defaultLocality: 'standard',
        autonomyCeiling: 'L2',
        credentialScope: 'isolated',
        existsOnDisk: false,
      },
    ];
    expect(duplicateVaultNameSet(duplicateVaults).has('synth')).toBe(true);
    expect(duplicateVaultNameSet(duplicateVaults).has('northstar co')).toBe(false);

    const html = renderToStaticMarkup(
      React.createElement(VaultSwitcher, {
        client: mockClient,
        vault: activeManifest,
        registry: { version: 1, activeVaultId: activeManifest.id, vaults: duplicateVaults },
        workspaceRoot: '/synthetic/northstar',
        onVaultUpdated: () => {},
        onRefreshRegistry: async () => {},
        initialOpen: true,
        initialMode: 'list',
      }),
    );

    expect(html).toContain('…/projects/live/Synth');
    expect(html).toContain('…/tmp/stale/Synth');
  });

  test('uses custom inset .ui-select styling (>= 12px right caret inset) on every <select> in Settings and Create views', () => {
    for (const initialMode of ['settings', 'create'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(VaultSwitcher, {
          client: mockClient,
          vault: activeManifest,
          registry: { version: 1, activeVaultId: activeManifest.id, vaults: vaultsFixture },
          workspaceRoot: '/synthetic/northstar',
          onVaultUpdated: () => {},
          onRefreshRegistry: async () => {},
          initialOpen: true,
          initialMode,
        }),
      );
      const selectTags = html.match(/<select\b[^>]*>/g) ?? [];
      expect(selectTags.length).toBeGreaterThanOrEqual(3);
      for (const tag of selectTags) {
        expect(tag).toContain('class="ui-select"');
        expect(tag).not.toContain('ui-input');
      }
    }

    const css = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8');
    const selectRules = [...css.matchAll(/^\.ui-select\s*\{[\s\S]*?\}/gm)].map(m => m[0]);
    const customSelectRule = selectRules.find(rule => rule.includes('appearance: none')) ?? '';
    expect(customSelectRule).toContain('appearance: none');
    expect(customSelectRule).toContain('background-position: right 12px center');
    expect(customSelectRule).toContain('32px');
  });
});
