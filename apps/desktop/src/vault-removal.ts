import type { VaultListResponse } from '@counsel-os/contracts';
import {
  assertVaultRemovalPrivacy,
  canonicalVaultPath,
  loadVaultRegistryWithStatus,
  removeVaultFromRegistry,
  VaultPrivacyDowngradeError,
} from '@counsel-os/platform';

export interface DesktopRemoveVaultDeps {
  activeWorkspaceRoot: string | null;
  switchToWorkspacePath: (nextPath: string) => Promise<{ ok: boolean; workspaceRoot?: string; error?: string }>;
  env?: NodeJS.ProcessEnv;
}

export interface DesktopRemoveVaultResult {
  ok: boolean;
  code?: string;
  downgrades?: string[];
  removedVaultId?: string;
  switchedToVaultId?: string;
  registry?: VaultListResponse;
  error?: string;
}

/**
 * Shared coordinator for Desktop's `counsel:removeVault` IPC handler.
 *
 * Security invariants:
 * - Never deletes or modifies files on disk; mutates `vaults.json` only.
 * - Refuses removing the active vault unless `switchToVaultId` points to another
 *   existing vault and the switch succeeds cleanly.
 * - Enforces the shared H4 privacy-floor check BEFORE switching vaults so a refused
 *   downgrade never leaves the app switched to another vault without removing the target.
 */
export async function executeDesktopRemoveVault(
  rawVaultId: unknown,
  rawOpts: unknown,
  deps: DesktopRemoveVaultDeps,
): Promise<DesktopRemoveVaultResult> {
  if (typeof rawVaultId !== 'string' || !rawVaultId.trim()) {
    return { ok: false, code: 'invalid_vault_id', error: 'Invalid vault identifier.' };
  }
  const vaultId = rawVaultId.trim();
  const opts =
    rawOpts && typeof rawOpts === 'object'
      ? (rawOpts as { switchToVaultId?: unknown; confirmPrivacyDowngrade?: unknown })
      : {};
  const switchToVaultId =
    typeof opts.switchToVaultId === 'string' && opts.switchToVaultId.trim() ? opts.switchToVaultId.trim() : undefined;
  const confirmPrivacyDowngrade = opts.confirmPrivacyDowngrade === true;
  const env = deps.env ?? process.env;

  const reg = loadVaultRegistryWithStatus(env);
  const target = reg.vaults.find(v => v.id.toLowerCase() === vaultId.toLowerCase());
  if (!target) {
    return { ok: false, code: 'vault_not_found', error: `Vault "${vaultId}" was not found in the vault registry.` };
  }

  const activePath = deps.activeWorkspaceRoot ? canonicalVaultPath(deps.activeWorkspaceRoot) : null;
  const activeId = reg.activeVaultId?.toLowerCase();
  const isTargetActive =
    (activePath !== null && canonicalVaultPath(target.path) === activePath) ||
    (activeId !== undefined && target.id.toLowerCase() === activeId);

  const replacement = isTargetActive && switchToVaultId
    ? reg.vaults.find(
        v =>
          v.id.toLowerCase() === switchToVaultId.toLowerCase() &&
          v.id.toLowerCase() !== target.id.toLowerCase() &&
          v.existsOnDisk,
      )
    : undefined;

  if (isTargetActive && !replacement) {
    return {
      ok: false,
      code: 'vault_active',
      error: 'Cannot remove the currently active vault. Switch to another existing vault first.',
    };
  }

  // Enforce H4 privacy floor BEFORE switching vaults so an unconfirmed downgrade never triggers a partial switch.
  try {
    assertVaultRemovalPrivacy(target, { confirmPrivacyDowngrade });
  } catch (err) {
    if (err instanceof VaultPrivacyDowngradeError) {
      return {
        ok: false,
        code: 'privacy_downgrade_requires_confirmation',
        downgrades: err.downgrades,
        error: err.message,
      };
    }
    throw err;
  }

  let switchedToVaultId: string | undefined;
  if (isTargetActive && replacement) {
    const switched = await deps.switchToWorkspacePath(replacement.path);
    if (!switched.ok) {
      return {
        ok: false,
        code: 'switch_failed',
        error: switched.error ?? `Failed to switch to "${replacement.name}" before removing "${target.name}".`,
      };
    }
    switchedToVaultId = replacement.id;
  }

  let removed: boolean;
  try {
    removed = removeVaultFromRegistry(target.id, { env, confirmPrivacyDowngrade });
  } catch (err) {
    if (err instanceof VaultPrivacyDowngradeError) {
      return {
        ok: false,
        code: 'privacy_downgrade_requires_confirmation',
        downgrades: err.downgrades,
        error: err.message,
      };
    }
    throw err;
  }
  if (!removed) {
    return { ok: false, code: 'vault_not_found', error: `Vault "${vaultId}" was not found in the vault registry.` };
  }
  return {
    ok: true,
    removedVaultId: target.id,
    ...(switchedToVaultId ? { switchedToVaultId } : {}),
    registry: loadVaultRegistryWithStatus(env),
  };
}
