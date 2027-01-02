import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('counselDesktop', {
  platform: process.platform,
  getConnection: () => ipcRenderer.invoke('counsel:getConnection'),
  openFile: (relPath: string) => ipcRenderer.invoke('counsel:openFile', relPath),
  revealInFolder: (relPath: string) => ipcRenderer.invoke('counsel:revealInFolder', relPath),
  copyRichText: (payload: { text: string; html?: string }) => ipcRenderer.invoke('counsel:copyRichText', payload),
  chooseWorkspace: () => ipcRenderer.invoke('counsel:chooseWorkspace'),
  switchWorkspace: () => ipcRenderer.invoke('counsel:switchWorkspace'),
  listVaults: () => ipcRenderer.invoke('counsel:listVaults'),
  switchVault: (vaultId: string) => ipcRenderer.invoke('counsel:switchVault', vaultId),
  removeVault: (vaultId: string, opts?: { switchToVaultId?: string; confirmPrivacyDowngrade?: boolean }) =>
    ipcRenderer.invoke('counsel:removeVault', vaultId, opts),
  createVault: (input: {
    name: string;
    kind: 'company' | 'client' | 'personal';
    principal?: string;
    defaultLocality?: 'local_only' | 'enterprise_only' | 'standard';
    autonomyCeiling?: 'L1' | 'L2' | 'L3';
    credentialScope?: 'isolated' | 'shared_local_only';
    path?: string;
    switchNow?: boolean;
  }) => ipcRenderer.invoke('counsel:createVault', input),
  exportVault: () => ipcRenderer.invoke('counsel:exportVault'),
  consumePendingExternalFiles: () => ipcRenderer.invoke('counsel:consumePendingExternalFiles'),
  onOpenExternalFile: (callback: (payload: { name: string; base64: string }) => void) => {
    const listener = (_event: unknown, payload: { name: string; base64: string }) => callback(payload);
    ipcRenderer.on('counsel:externalFile', listener);
    return () => {
      ipcRenderer.removeListener('counsel:externalFile', listener);
    };
  },
  onFocusComposer: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('counsel:focusComposer', listener);
    return () => {
      ipcRenderer.removeListener('counsel:focusComposer', listener);
    };
  },
  voiceStatus: () => ipcRenderer.invoke('counsel:voiceStatus'),
  voiceStart: () => ipcRenderer.invoke('counsel:voiceStart'),
  voiceStop: (opts?: { discard?: boolean }) => ipcRenderer.invoke('counsel:voiceStop', opts),
  confirmTouchId: (payload: { reason: string }) => ipcRenderer.invoke('counsel:confirmTouchId', payload),
  onVoiceEvent: (callback: (ev: { type: string; text?: string; message?: string; sessionId?: number }) => void) => {
    const listener = (_event: unknown, ev: { type: string; text?: string; message?: string; sessionId?: number }) => callback(ev);
    ipcRenderer.on('counsel:voiceEvent', listener);
    return () => {
      ipcRenderer.removeListener('counsel:voiceEvent', listener);
    };
  },
});
