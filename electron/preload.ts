import { contextBridge, ipcRenderer } from 'electron';
import type { FocusResult, IslandSnapshot } from '../shared/types';

const api = {
  getSnapshot: (): Promise<IslandSnapshot> => ipcRenderer.invoke('island:get-snapshot'),
  onSnapshot: (callback: (snapshot: IslandSnapshot) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: IslandSnapshot) => callback(snapshot);
    ipcRenderer.on('island:changed', listener);
    return () => ipcRenderer.removeListener('island:changed', listener);
  },
  resize: (height: number): Promise<void> => ipcRenderer.invoke('island:resize', height),
  focusSession: (sessionId: string): Promise<FocusResult> => ipcRenderer.invoke('island:focus', sessionId),
  dismiss: (sessionId: string): Promise<void> => ipcRenderer.invoke('island:dismiss', sessionId),
  clearFinished: (): Promise<void> => ipcRenderer.invoke('island:clear-finished'),
  setMuted: (muted: boolean): Promise<void> => ipcRenderer.invoke('island:set-muted', muted),
  openConfig: (): Promise<void> => ipcRenderer.invoke('island:open-config'),
  hide: (): Promise<void> => ipcRenderer.invoke('island:hide'),
};

export type AgentIslandApi = typeof api;

contextBridge.exposeInMainWorld('agentIsland', api);
