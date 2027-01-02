import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault, loadVaultRegistry, registerVault } from '@counsel-os/platform';
import { executeDesktopRemoveVault } from './vault-removal';

describe('Desktop counsel:removeVault coordinator (switch-then-remove & H4 privacy floor)', () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'counsel-desktop-remove-vault-'));
    env = { ...process.env, COUNSEL_OS_HOME: join(tmp, 'home') };
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('active missing vault: checks H4 privacy floor BEFORE switching, then switches and removes cleanly when confirmed', async () => {
    const activeMissingDir = join(tmp, 'active-missing');
    const fallbackDir = join(tmp, 'fallback-live');

    const activeMissing = createVault(
      {
        path: activeMissingDir,
        name: 'Unmounted Active',
        kind: 'company',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
        setActive: true,
      },
      env,
    );
    const fallback = createVault(
      {
        path: fallbackDir,
        name: 'Fallback Live',
        kind: 'company',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
      },
      env,
    );
    rmSync(activeMissingDir, { recursive: true, force: true });

    const switchedPaths: string[] = [];
    const switchToWorkspacePath = async (nextPath: string) => {
      switchedPaths.push(nextPath);
      registerVault(fallback.path, fallback.manifest, { setActive: true, env });
      return { ok: true, workspaceRoot: nextPath };
    };

    // 1. Without confirmPrivacyDowngrade, MUST refuse BEFORE calling switchToWorkspacePath
    const refused = await executeDesktopRemoveVault(
      activeMissing.manifest.id,
      { switchToVaultId: fallback.manifest.id },
      { activeWorkspaceRoot: activeMissing.path, switchToWorkspacePath, env },
    );
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('privacy_downgrade_requires_confirmation');
    expect(refused.downgrades).toContain('defaultLocality: local_only → standard');
    expect(switchedPaths).toEqual([]);
    expect(loadVaultRegistry(env).activeVaultId).toBe(activeMissing.manifest.id);

    // 2. With confirmPrivacyDowngrade: switches to fallback first, then removes activeMissing from vaults.json
    const confirmed = await executeDesktopRemoveVault(
      activeMissing.manifest.id,
      { switchToVaultId: fallback.manifest.id, confirmPrivacyDowngrade: true },
      { activeWorkspaceRoot: activeMissing.path, switchToWorkspacePath, env },
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.removedVaultId).toBe(activeMissing.manifest.id);
    expect(confirmed.switchedToVaultId).toBe(fallback.manifest.id);
    expect(switchedPaths).toEqual([fallback.path]);
    expect(confirmed.registry?.activeVaultId).toBe(fallback.manifest.id);
    expect(confirmed.registry?.vaults.map(v => v.id)).toEqual([fallback.manifest.id]);
  });

  test('active missing vault: switch failure or missing replacement refuses cleanly and preserves vaults.json', async () => {
    const activeMissingDir = join(tmp, 'active-missing-2');
    const fallbackDir = join(tmp, 'fallback-live-2');
    const otherMissingDir = join(tmp, 'other-missing-2');

    const activeMissing = createVault(
      {
        path: activeMissingDir,
        name: 'Active Missing',
        kind: 'personal',
        defaultLocality: 'standard',
        credentialScope: 'shared_local_only',
        setActive: true,
      },
      env,
    );
    const fallback = createVault({ path: fallbackDir, name: 'Fallback Live', kind: 'company' }, env);
    const otherMissing = createVault({ path: otherMissingDir, name: 'Other Missing', kind: 'company' }, env);
    rmSync(activeMissingDir, { recursive: true, force: true });
    rmSync(otherMissingDir, { recursive: true, force: true });

    // Refuses when no switchToVaultId is given
    const noSwitch = await executeDesktopRemoveVault(
      activeMissing.manifest.id,
      undefined,
      {
        activeWorkspaceRoot: activeMissing.path,
        switchToWorkspacePath: async () => ({ ok: true }),
        env,
      },
    );
    expect(noSwitch.ok).toBe(false);
    expect(noSwitch.code).toBe('vault_active');

    // Refuses when switchToVaultId points to a missing folder
    const missingSwitch = await executeDesktopRemoveVault(
      activeMissing.manifest.id,
      { switchToVaultId: otherMissing.manifest.id },
      {
        activeWorkspaceRoot: activeMissing.path,
        switchToWorkspacePath: async () => ({ ok: true }),
        env,
      },
    );
    expect(missingSwitch.ok).toBe(false);
    expect(missingSwitch.code).toBe('vault_active');

    // When switchToWorkspacePath fails, target stays registered
    const failedSwitch = await executeDesktopRemoveVault(
      activeMissing.manifest.id,
      { switchToVaultId: fallback.manifest.id },
      {
        activeWorkspaceRoot: activeMissing.path,
        switchToWorkspacePath: async () => ({ ok: false, error: 'Simulated daemon startup failure' }),
        env,
      },
    );
    expect(failedSwitch.ok).toBe(false);
    expect(failedSwitch.code).toBe('switch_failed');
    expect(failedSwitch.error).toContain('Simulated daemon startup failure');
    expect(loadVaultRegistry(env).vaults.some(v => v.id === activeMissing.manifest.id)).toBe(true);
  });

  test('non-active existing vault: refuses H4 weakened manifest until confirmed, and never deletes files on disk', async () => {
    const activeDir = join(tmp, 'desktop-active');
    const weakenedDir = join(tmp, 'desktop-weakened');

    const active = createVault({ path: activeDir, name: 'Active', kind: 'company', setActive: true }, env);
    const weakened = createVault(
      {
        path: weakenedDir,
        name: 'Weakened Client',
        kind: 'client',
        defaultLocality: 'local_only',
        credentialScope: 'isolated',
      },
      env,
    );

    const sentinel = join(weakenedDir, 'matter-notes.md');
    writeFileSync(sentinel, 'Synthetic matter content.\n', 'utf8');

    const manifestPath = join(weakenedDir, '.counsel', 'vault.json');
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    raw['defaultLocality'] = 'standard';
    raw['credentialScope'] = 'shared_local_only';
    writeFileSync(manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const blocked = await executeDesktopRemoveVault(
      weakened.manifest.id,
      undefined,
      {
        activeWorkspaceRoot: active.path,
        switchToWorkspacePath: async () => ({ ok: true }),
        env,
      },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('privacy_downgrade_requires_confirmation');
    expect(blocked.downgrades).toContain('defaultLocality: local_only → standard');

    const confirmed = await executeDesktopRemoveVault(
      weakened.manifest.id,
      { confirmPrivacyDowngrade: true },
      {
        activeWorkspaceRoot: active.path,
        switchToWorkspacePath: async () => ({ ok: true }),
        env,
      },
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.removedVaultId).toBe(weakened.manifest.id);
    expect(existsSync(sentinel)).toBe(true);
    expect(loadVaultRegistry(env).vaults.map(v => v.id)).toEqual([active.manifest.id]);
  });
});
