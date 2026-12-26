import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('counselDesktop', {
  platform: process.platform,
  getConnection: () => ipcRenderer.invoke('counsel:getConnection'),
  openFile: (relPath: string) => ipcRenderer.invoke('counsel:openFile', relPath),
  chooseWorkspace: () => ipcRenderer.invoke('counsel:chooseWorkspace'),
  switchWorkspace: () => ipcRenderer.invoke('counsel:switchWorkspace'),
});
