import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('counselDesktop', {
  platform: process.platform,
  getConnection: () => ipcRenderer.invoke('counsel:getConnection'),
  openFile: (relPath: string) => ipcRenderer.invoke('counsel:openFile', relPath),
  revealInFolder: (relPath: string) => ipcRenderer.invoke('counsel:revealInFolder', relPath),
  chooseWorkspace: () => ipcRenderer.invoke('counsel:chooseWorkspace'),
  switchWorkspace: () => ipcRenderer.invoke('counsel:switchWorkspace'),
  consumePendingExternalFiles: () => ipcRenderer.invoke('counsel:consumePendingExternalFiles'),
  onOpenExternalFile: (callback: (payload: { name: string; base64: string }) => void) => {
    const listener = (_event: unknown, payload: { name: string; base64: string }) => callback(payload);
    ipcRenderer.on('counsel:externalFile', listener);
    return () => {
      ipcRenderer.removeListener('counsel:externalFile', listener);
    };
  },
});
