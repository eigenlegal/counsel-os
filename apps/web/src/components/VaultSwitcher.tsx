import React, { useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  Building2,
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  FolderX,
  Lock,
  Plus,
  Settings2,
  Shield,
  Trash2,
  User,
} from 'lucide-react';
import type {
  AutonomyCeiling,
  CredentialScope,
  MatterLocality,
  VaultKind,
  VaultListEntry,
  VaultListResponse,
  VaultManifest,
  VaultRegistryEntry,
} from '@counsel-os/contracts';
import { RpcError, type CounselClient } from '../client';
import { Button, Separator } from './ui/primitives';

export interface VaultSwitcherProps {
  client: CounselClient;
  vault: VaultManifest | null;
  registry: VaultListResponse | null;
  workspaceRoot: string;
  onVaultUpdated: (manifest: VaultManifest) => void;
  onRefreshRegistry: () => Promise<void>;
  /** Optional test/preview override to render the popover open initially. */
  initialOpen?: boolean;
  /** Optional test/preview override for the initial popover view mode. */
  initialMode?: 'list' | 'settings' | 'create';
}

export function isVaultMissingOnDisk(entry: VaultListEntry | VaultRegistryEntry): boolean {
  return 'existsOnDisk' in entry && entry.existsOnDisk === false;
}

export function formatVaultShortPath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return fullPath;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 3) return normalized;
  return `…/${parts.slice(-3).join('/')}`;
}

export function duplicateVaultNameSet(vaults: readonly VaultListEntry[]): Set<string> {
  const counts = new Map<string, number>();
  for (const v of vaults) {
    const key = v.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) dupes.add(key);
  }
  return dupes;
}

export function findFallbackVaultForActiveRemoval(
  vaults: readonly VaultListEntry[],
  activeVaultId: string | undefined,
): VaultListEntry | null {
  const activeLower = activeVaultId?.toLowerCase();
  return (
    vaults.find(v => v.id.toLowerCase() !== activeLower && !isVaultMissingOnDisk(v)) ?? null
  );
}

export function canRemoveVaultEntry(
  entry: VaultListEntry,
  opts: {
    activeVaultId?: string;
    isDesktop: boolean;
    allVaults: readonly VaultListEntry[];
  },
): { allowed: boolean; needsConfirmation: boolean; switchToVault?: VaultListEntry } {
  const isActive = Boolean(opts.activeVaultId && opts.activeVaultId.toLowerCase() === entry.id.toLowerCase());
  const isMissing = isVaultMissingOnDisk(entry);
  if (!isActive) {
    return {
      allowed: true,
      needsConfirmation: !isMissing,
    };
  }
  if (isMissing && opts.isDesktop) {
    const fallback = findFallbackVaultForActiveRemoval(opts.allVaults, opts.activeVaultId);
    if (fallback) {
      return {
        allowed: true,
        needsConfirmation: true,
        switchToVault: fallback,
      };
    }
  }
  return { allowed: false, needsConfirmation: false };
}

const KIND_META: Record<VaultKind, { label: string; className: string; Icon: typeof Building2 }> = {
  company: { label: 'COMPANY', className: 'vault-kind-company', Icon: Building2 },
  client: { label: 'CLIENT', className: 'vault-kind-client', Icon: Briefcase },
  personal: { label: 'PERSONAL', className: 'vault-kind-personal', Icon: User },
};

const LOCALITY_LABEL: Record<MatterLocality, string> = {
  local_only: 'Local Only',
  enterprise_only: 'Enterprise Only',
  standard: 'Standard',
};

function isDowngradeRefusal(err: unknown): boolean {
  return err instanceof RpcError && err.code === 'privacy_downgrade_requires_confirmation';
}

export function VaultSwitcher({
  client,
  vault,
  registry,
  workspaceRoot,
  onVaultUpdated,
  onRefreshRegistry,
  initialOpen = false,
  initialMode = 'list',
}: VaultSwitcherProps) {
  const [open, setOpen] = useState(initialOpen);
  const [mode, setMode] = useState<'list' | 'settings' | 'create'>(initialMode);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingRemoveId, setPendingRemoveId] = useState<string | null>(null);
  const [pendingRemoveDowngrade, setPendingRemoveDowngrade] = useState<{
    vaultId: string;
    message: string;
  } | null>(null);
  /** The daemon refused a weaker privacy policy. The user must confirm it in a second step (H4). */
  const [needsDowngradeConfirmation, setNeedsDowngradeConfirmation] = useState(false);

  // Settings form state
  const [editName, setEditName] = useState('');
  const [editKind, setEditKind] = useState<VaultKind>('personal');
  const [editPrincipal, setEditPrincipal] = useState('');
  const [editLocality, setEditLocality] = useState<MatterLocality>('standard');
  const [editAutonomy, setEditAutonomy] = useState<AutonomyCeiling>('L2');
  const [editScope, setEditScope] = useState<CredentialScope>('isolated');

  // Create vault form state
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<VaultKind>('company');
  const [newPrincipal, setNewPrincipal] = useState('');
  const [newLocality, setNewLocality] = useState<MatterLocality>('local_only');
  const [newScope, setNewScope] = useState<CredentialScope>('isolated');
  const [newPath, setNewPath] = useState('');

  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const activeKind: VaultKind = vault?.kind ?? 'personal';
  const kindMeta = KIND_META[activeKind];
  const KindIcon = kindMeta.Icon;
  const activeName = vault?.name || workspaceRoot.split('/').pop() || 'Default Vault';
  const activeLocality: MatterLocality = vault?.defaultLocality ?? 'standard';
  const vaults = registry?.vaults ?? [];
  const duplicateNames = duplicateVaultNameSet(vaults);
  const desktopBridge = typeof window !== 'undefined' ? window.counselDesktop : undefined;
  const isDesktop = Boolean(desktopBridge?.switchVault);

  function openSettingsView() {
    setEditName(vault?.name ?? activeName);
    setEditKind(vault?.kind ?? 'personal');
    setEditPrincipal(vault?.principal ?? '');
    setEditLocality(vault?.defaultLocality ?? 'standard');
    setEditAutonomy(vault?.autonomyCeiling ?? 'L2');
    setEditScope(vault?.credentialScope ?? 'isolated');
    setError(null);
    setNeedsDowngradeConfirmation(false);
    setNotice(null);
    setPendingRemoveId(null);
    setPendingRemoveDowngrade(null);
    setMode('settings');
  }

  function openCreateView() {
    setNewName('');
    setNewKind('company');
    setNewPrincipal('');
    setNewLocality('local_only');
    setNewScope('isolated');
    setNewPath('');
    setError(null);
    setNeedsDowngradeConfirmation(false);
    setNotice(null);
    setPendingRemoveId(null);
    setPendingRemoveDowngrade(null);
    setMode('create');
  }

  async function handleRemoveVault(
    entry: VaultListEntry,
    switchToVaultId?: string,
    confirmPrivacyDowngrade = false,
  ) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (desktopBridge?.removeVault) {
        const removeOpts =
          switchToVaultId || confirmPrivacyDowngrade
            ? {
                ...(switchToVaultId ? { switchToVaultId } : {}),
                ...(confirmPrivacyDowngrade ? { confirmPrivacyDowngrade: true } : {}),
              }
            : undefined;
        const res = await desktopBridge.removeVault(entry.id, removeOpts);
        if (!res.ok) {
          if (res.code === 'privacy_downgrade_requires_confirmation') {
            setPendingRemoveId(entry.id);
            setPendingRemoveDowngrade({
              vaultId: entry.id,
              message:
                res.error ??
                `Removing "${entry.name}" weakens the recorded privacy policy floor. Confirm to continue.`,
            });
            return;
          }
          setError(res.error ?? `Could not remove "${entry.name}".`);
          return;
        }
        setPendingRemoveId(null);
        setPendingRemoveDowngrade(null);
        if (res.switchedToVaultId) {
          setOpen(false);
          return;
        }
        await onRefreshRegistry();
        setNotice(`Removed "${entry.name}" from vault list. Files on disk were not modified.`);
      } else {
        await client.call('vault.remove', {
          vaultId: entry.id,
          ...(confirmPrivacyDowngrade ? { confirmPrivacyDowngrade: true } : {}),
        });
        setPendingRemoveId(null);
        setPendingRemoveDowngrade(null);
        await onRefreshRegistry();
        setNotice(`Removed "${entry.name}" from vault list. Files on disk were not modified.`);
      }
    } catch (err) {
      if (isDowngradeRefusal(err)) {
        setPendingRemoveId(entry.id);
        setPendingRemoveDowngrade({
          vaultId: entry.id,
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchVault(vaultId: string) {
    if (vault && vault.id === vaultId) {
      setOpen(false);
      return;
    }
    if (!window.counselDesktop?.switchVault) {
      setError('Instant vault switching requires the Counsel OS desktop app or CLI (--vault).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await window.counselDesktop.switchVault(vaultId);
      if (!res.ok) {
        setError(res.error ?? 'Failed to switch vault.');
      } else {
        setOpen(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSettings(confirmPrivacyDowngrade = false) {
    if (!editName.trim()) {
      setError('Vault name is required.');
      return;
    }
    setBusy(true);
    setError(null);
    setNeedsDowngradeConfirmation(false);
    setNotice(null);
    try {
      const res = await client.call<{ manifest: VaultManifest }>('vault.update', {
        name: editName.trim(),
        kind: editKind,
        principal: editPrincipal.trim() || null,
        defaultLocality: editLocality,
        autonomyCeiling: editAutonomy,
        credentialScope: editScope,
        ...(confirmPrivacyDowngrade ? { confirmPrivacyDowngrade } : {}),
      });
      onVaultUpdated(res.manifest);
      await onRefreshRegistry();
      setNotice('Vault settings saved to .counsel/vault.json.');
      setMode('list');
    } catch (err) {
      setNeedsDowngradeConfirmation(isDowngradeRefusal(err));
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateVault(confirmPrivacyDowngrade = false) {
    if (!newName.trim()) {
      setError('Vault name is required.');
      return;
    }
    setBusy(true);
    setError(null);
    setNeedsDowngradeConfirmation(false);
    setNotice(null);
    try {
      if (window.counselDesktop?.createVault) {
        const res = await window.counselDesktop.createVault({
          name: newName.trim(),
          kind: newKind,
          ...(newPrincipal.trim() ? { principal: newPrincipal.trim() } : {}),
          defaultLocality: newLocality,
          credentialScope: newScope,
          ...(newPath.trim() ? { path: newPath.trim() } : {}),
          switchNow: true,
        });
        if (res.canceled) {
          if (res.alreadyExists && res.error) {
            setError(res.error);
          }
          setBusy(false);
          return;
        }
        if (!res.ok) {
          setError(res.error ?? 'Could not create vault.');
        } else {
          setOpen(false);
        }
      } else {
        if (!newPath.trim()) {
          setError('Provide a folder path for the new vault.');
          setBusy(false);
          return;
        }
        await client.call('vault.create', {
          name: newName.trim(),
          kind: newKind,
          path: newPath.trim(),
          ...(newPrincipal.trim() ? { principal: newPrincipal.trim() } : {}),
          defaultLocality: newLocality,
          credentialScope: newScope,
          ...(confirmPrivacyDowngrade ? { confirmPrivacyDowngrade } : {}),
        });
        await onRefreshRegistry();
        setNotice(`Created ${newKind.toUpperCase()} vault "${newName.trim()}".`);
        setMode('list');
      }
    } catch (err) {
      setNeedsDowngradeConfirmation(isDowngradeRefusal(err));
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExportVault() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (window.counselDesktop?.exportVault) {
        const res = await window.counselDesktop.exportVault();
        if (res.canceled) {
          setBusy(false);
          return;
        }
        if (!res.ok) {
          setError(res.error ?? 'Vault export failed.');
        } else {
          setNotice(
            `Exported ${res.fileName ?? 'vault archive'} (${res.fileCount ?? 0} files, SHA-256 verified, zero secrets).`,
          );
        }
      } else {
        const { blob, fileName } = await client.exportVaultZip();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setNotice(`Downloaded sanitized archive ${fileName} (zero secrets or state.db).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="vault-switcher" ref={rootRef}>
      <button
        type="button"
        className="vault-pill"
        aria-label={`Active vault: ${activeName} (${kindMeta.label}, ${LOCALITY_LABEL[activeLocality]})`}
        aria-expanded={open}
        title={[
          `${kindMeta.label} Vault: ${activeName}`,
          vault?.principal ? `Principal: ${vault.principal}` : null,
          `Privacy floor: ${LOCALITY_LABEL[activeLocality]}`,
          `Credentials: ${vault?.credentialScope === 'shared_local_only' ? 'Shared local keys' : 'Strictly isolated'}`,
          workspaceRoot ? `Folder: ${workspaceRoot}` : null,
        ]
          .filter(Boolean)
          .join('\n')}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) {
            setMode('list');
            setError(null);
            setNotice(null);
            setPendingRemoveId(null);
            setPendingRemoveDowngrade(null);
            void onRefreshRegistry();
          }
        }}
      >
        <span className={`vault-kind-badge ${kindMeta.className}`}>
          <KindIcon size={11} strokeWidth={2.2} />
          {kindMeta.label}
        </span>
        <span className="vault-pill-name">{activeName}</span>
        {activeLocality === 'local_only' && (
          <span className="vault-locality-lock vault-locality-local" title="Vault privacy floor: Local Only">
            <Lock size={10.5} strokeWidth={2.2} />
            LOCAL
          </span>
        )}
        {activeLocality === 'enterprise_only' && (
          <span className="vault-locality-lock vault-locality-enterprise" title="Vault privacy floor: Enterprise Only">
            <Shield size={10.5} strokeWidth={2.2} />
            ENTERPRISE
          </span>
        )}
        <ChevronDown size={13} className="vault-pill-chevron" />
      </button>

      {open && (
        <div className="vault-popover" role="dialog" aria-label="Sovereign Vault Switcher">
          {mode === 'list' && (
            <>
              <div className="vault-popover-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span className={`vault-kind-badge ${kindMeta.className}`}>
                    <KindIcon size={11} strokeWidth={2.2} />
                    {kindMeta.label}
                  </span>
                  <strong className="vault-popover-title">{activeName}</strong>
                </div>
                <button
                  type="button"
                  className="ui-icon-btn"
                  title="Vault settings"
                  aria-label="Vault settings"
                  onClick={openSettingsView}
                >
                  <Settings2 size={14} />
                </button>
              </div>

              <div className="vault-meta-grid">
                <div>
                  <span className="vault-meta-label">Privacy floor</span>
                  <span className="vault-meta-val">{LOCALITY_LABEL[activeLocality]}</span>
                </div>
                <div>
                  <span className="vault-meta-label">Autonomy</span>
                  <span className="vault-meta-val">{vault?.autonomyCeiling ?? 'L2'}</span>
                </div>
                <div>
                  <span className="vault-meta-label">Credentials</span>
                  <span className="vault-meta-val">
                    {vault?.credentialScope === 'shared_local_only' ? 'Shared Local' : 'Isolated'}
                  </span>
                </div>
              </div>
              {vault?.principal && (
                <div className="muted" style={{ fontSize: 12 }}>
                  Principal: <strong>{vault.principal}</strong>
                </div>
              )}

              {error && <div className="vault-alert vault-alert-error">{error}</div>}
              {notice && <div className="vault-alert vault-alert-ok">{notice}</div>}

              {vaults.length > 0 && (
                <>
                  <Separator />
                  <div className="vault-list-label">Sovereign Vaults</div>
                  <div className="vault-list">
                    {vaults.map(v => {
                      const km = KIND_META[v.kind];
                      const Icon = km.Icon;
                      const isActive = vault?.id === v.id;
                      const isMissing = isVaultMissingOnDisk(v);
                      const removeInfo = canRemoveVaultEntry(v, {
                        activeVaultId: vault?.id,
                        isDesktop,
                        allVaults: vaults,
                      });
                      const confirming = pendingRemoveId === v.id;
                      const downgradeConfirm =
                        pendingRemoveDowngrade?.vaultId === v.id ? pendingRemoveDowngrade : null;
                      const showShortPath =
                        isMissing || duplicateNames.has(v.name.trim().toLowerCase());
                      return (
                        <div key={v.id} className="vault-list-entry">
                          <div className={`vault-list-row ${isActive ? 'active' : ''} ${isMissing ? 'missing' : ''}`}>
                            <button
                              type="button"
                              disabled={busy || isMissing || (!isDesktop && !isActive)}
                              className={`vault-list-item ${isActive ? 'active' : ''} ${isMissing ? 'missing' : ''}`}
                              title={isMissing ? `Missing folder: ${v.path}` : v.path}
                              onClick={() => void handleSwitchVault(v.id)}
                            >
                              <span className={`vault-kind-badge ${km.className}`}>
                                <Icon size={10} strokeWidth={2.2} />
                                {km.label}
                              </span>
                              <span className="vault-list-item-main">
                                <span className="vault-list-item-name">{v.name}</span>
                                {showShortPath && (
                                  <span className="vault-list-item-path" title={v.path}>
                                    {formatVaultShortPath(v.path)}
                                  </span>
                                )}
                                {isMissing && (
                                  <span className="vault-missing-badge">
                                    <FolderX size={10} strokeWidth={2.2} />
                                    Missing folder
                                  </span>
                                )}
                              </span>
                              {v.defaultLocality === 'local_only' && (
                                <Lock size={11} className="vault-list-lock" aria-label="Local Only" />
                              )}
                              {v.defaultLocality === 'enterprise_only' && (
                                <Shield size={11} className="vault-list-lock" aria-label="Enterprise Only" />
                              )}
                              {isActive && <Check size={13} style={{ color: 'var(--forest)', flexShrink: 0 }} />}
                            </button>
                            {removeInfo.allowed && (
                              <button
                                type="button"
                                className={`vault-remove-btn ${isMissing ? 'vault-remove-btn-missing' : ''}`}
                                disabled={busy}
                                title={
                                  isMissing
                                    ? `Remove "${v.name}" from vault list`
                                    : `Forget "${v.name}" from vault list (keeps files on disk)`
                                }
                                aria-label={isMissing ? `Remove ${v.name}` : `Forget ${v.name}`}
                                onClick={() => {
                                  if (removeInfo.needsConfirmation) {
                                    setPendingRemoveId(prev => (prev === v.id ? null : v.id));
                                    setPendingRemoveDowngrade(null);
                                    setError(null);
                                    setNotice(null);
                                  } else {
                                    setPendingRemoveDowngrade(null);
                                    void handleRemoveVault(v);
                                  }
                                }}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                          {confirming && (
                            <div className="vault-remove-confirm" role="region" aria-label={`Confirm removing ${v.name}`}>
                              <span className="vault-remove-confirm-text">
                                {downgradeConfirm
                                  ? downgradeConfirm.message
                                  : removeInfo.switchToVault
                                    ? `Switch to "${removeInfo.switchToVault.name}" and remove "${v.name}" from this list? Files on disk are not deleted.`
                                    : `Forget "${v.name}" from this list? Files on disk are not deleted.`}
                              </span>
                              <div className="vault-remove-confirm-actions">
                                <Button
                                  size="sm"
                                  variant="danger"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleRemoveVault(
                                      v,
                                      removeInfo.switchToVault?.id,
                                      Boolean(downgradeConfirm),
                                    )
                                  }
                                >
                                  {downgradeConfirm
                                    ? removeInfo.switchToVault
                                      ? 'Switch & Confirm Downgrade'
                                      : isMissing
                                        ? 'Remove Anyway'
                                        : 'Forget & Confirm Downgrade'
                                    : removeInfo.switchToVault
                                      ? 'Switch & Remove'
                                      : 'Forget'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() => {
                                    setPendingRemoveId(null);
                                    setPendingRemoveDowngrade(null);
                                  }}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              <Separator />
              <div className="vault-actions">
                <Button size="sm" variant="secondary" disabled={busy} onClick={openCreateView}>
                  <Plus size={12} />
                  New Vault
                </Button>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleExportVault()}>
                  <Download size={12} />
                  Export Clean ZIP
                </Button>
                {desktopBridge?.switchWorkspace && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setOpen(false);
                      void desktopBridge?.switchWorkspace();
                    }}
                  >
                    <FolderOpen size={12} />
                    Open Folder…
                  </Button>
                )}
              </div>
            </>
          )}

          {mode === 'settings' && (
            <form className="vault-form" onSubmit={ev => {
                ev.preventDefault();
                void handleSaveSettings();
              }}>
              <div className="vault-popover-header">
                <strong className="vault-popover-title">Vault Settings</strong>
                <Button size="sm" variant="ghost" type="button" onClick={() => setMode('list')}>
                  Back
                </Button>
              </div>
              {error && <div className="vault-alert vault-alert-error">{error}</div>}
              {needsDowngradeConfirmation && (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => void handleSaveSettings(true)}>
                  Use the Weaker Policy
                </Button>
              )}
              <label className="ui-field">
                <span className="vault-meta-label">Vault Name</span>
                <input
                  className="ui-input"
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  placeholder="e.g. Acme Legal Vault"
                />
              </label>
              <label className="ui-field">
                <span className="vault-meta-label">Vault Kind</span>
                <select className="ui-select" value={editKind} onChange={e => setEditKind(e.target.value as VaultKind)}>
                  <option value="company">COMPANY (Organization / In-House)</option>
                  <option value="client">CLIENT (Outside Client Matter Vault)</option>
                  <option value="personal">PERSONAL (Individual / Family)</option>
                </select>
              </label>
              <label className="ui-field">
                <span className="vault-meta-label">Legal Principal (optional)</span>
                <input
                  className="ui-input"
                  value={editPrincipal}
                  onChange={e => setEditPrincipal(e.target.value)}
                  placeholder="e.g. Acme Corp."
                />
              </label>
              <label className="ui-field">
                <span className="vault-meta-label">Privacy Floor (defaultLocality)</span>
                <select
                  className="ui-select"
                  value={editLocality}
                  onChange={e => setEditLocality(e.target.value as MatterLocality)}
                >
                  <option value="local_only">Local Only (zero cloud egress)</option>
                  <option value="enterprise_only">Enterprise Only (local + enterprise clouds)</option>
                  <option value="standard">Standard (all configured providers)</option>
                </select>
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label className="ui-field">
                  <span className="vault-meta-label">Autonomy Ceiling</span>
                  <select
                    className="ui-select"
                    value={editAutonomy}
                    onChange={e => setEditAutonomy(e.target.value as AutonomyCeiling)}
                  >
                    <option value="L1">L1 — Assisted</option>
                    <option value="L2">L2 — Supervised</option>
                    <option value="L3">L3 — Bounded</option>
                  </select>
                </label>
                <label className="ui-field">
                  <span className="vault-meta-label">Credentials</span>
                  <select
                    className="ui-select"
                    value={editScope}
                    onChange={e => setEditScope(e.target.value as CredentialScope)}
                  >
                    <option value="isolated">Strictly Isolated</option>
                    <option value="shared_local_only">Shared Local Keys</option>
                  </select>
                </label>
              </div>
              <div className="muted" style={{ fontSize: 11.5 }}>
                OAuth tokens (Drive / M365) and external MCP credentials are always strictly isolated per vault.
              </div>
              <Button variant="primary" size="sm" type="submit" disabled={busy}>
                Save Vault Policy
              </Button>
            </form>
          )}

          {mode === 'create' && (
            <form className="vault-form" onSubmit={ev => {
                ev.preventDefault();
                void handleCreateVault();
              }}>
              <div className="vault-popover-header">
                <strong className="vault-popover-title">New Sovereign Vault</strong>
                <Button size="sm" variant="ghost" type="button" onClick={() => setMode('list')}>
                  Back
                </Button>
              </div>
              {error && <div className="vault-alert vault-alert-error">{error}</div>}
              {needsDowngradeConfirmation && (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => void handleCreateVault(true)}>
                  Use the Weaker Policy
                </Button>
              )}
              <label className="ui-field">
                <span className="vault-meta-label">Vault Name</span>
                <input
                  className="ui-input"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  placeholder="e.g. Northstar Client Vault"
                />
              </label>
              <label className="ui-field">
                <span className="vault-meta-label">Vault Kind</span>
                <select className="ui-select" value={newKind} onChange={e => setNewKind(e.target.value as VaultKind)}>
                  <option value="company">COMPANY</option>
                  <option value="client">CLIENT</option>
                  <option value="personal">PERSONAL</option>
                </select>
              </label>
              <label className="ui-field">
                <span className="vault-meta-label">Principal (optional)</span>
                <input
                  className="ui-input"
                  value={newPrincipal}
                  onChange={e => setNewPrincipal(e.target.value)}
                  placeholder="Entity or person represented"
                />
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label className="ui-field">
                  <span className="vault-meta-label">Privacy Floor</span>
                  <select
                    className="ui-select"
                    value={newLocality}
                    onChange={e => setNewLocality(e.target.value as MatterLocality)}
                  >
                    <option value="local_only">Local Only</option>
                    <option value="enterprise_only">Enterprise Only</option>
                    <option value="standard">Standard</option>
                  </select>
                </label>
                <label className="ui-field">
                  <span className="vault-meta-label">Credentials</span>
                  <select
                    className="ui-select"
                    value={newScope}
                    onChange={e => setNewScope(e.target.value as CredentialScope)}
                  >
                    <option value="isolated">Strictly Isolated</option>
                    <option value="shared_local_only">Shared Local Keys</option>
                  </select>
                </label>
              </div>
              {!isDesktop && (
                <label className="ui-field">
                  <span className="vault-meta-label">Folder Path</span>
                  <input
                    className="ui-input"
                    value={newPath}
                    onChange={e => setNewPath(e.target.value)}
                    placeholder="/path/to/vault-folder"
                  />
                </label>
              )}
              <Button variant="primary" size="sm" type="submit" disabled={busy}>
                {isDesktop ? 'Choose Folder & Create Vault' : 'Create Vault'}
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
