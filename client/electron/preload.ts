// PVMS Packing Station — preload bridge (context-isolated).
// The ONLY surface the renderer gets: recording disk-mirror storage,
// upload-activity signalling, and the app version. No Node access.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true as const,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke('desktop:get-version'),
  saveRecording: (ownerUid: string, id: string, ext: string, data: ArrayBuffer, meta: unknown) =>
    ipcRenderer.invoke('desktop:save-recording', { ownerUid, id, ext, data, meta }),
  readRecording: (ownerUid: string, id: string) => ipcRenderer.invoke('desktop:read-recording', { ownerUid, id }),
  listRecordings: (ownerUid: string, ownerEmail?: string) => ipcRenderer.invoke('desktop:list-recordings', { ownerUid, ownerEmail }),
  deleteRecording: (ownerUid: string, id: string) => ipcRenderer.invoke('desktop:delete-recording', { ownerUid, id }),
  setUploadActive: (active: boolean) => ipcRenderer.send('desktop:upload-hold', { active: active === true }),
});
