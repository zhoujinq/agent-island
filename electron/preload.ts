import { contextBridge, ipcRenderer } from 'electron';
import type { AttentionMode, FocusResult, IslandSnapshot } from '../shared/types';

export interface AgentIslandBridge {
  getSnapshot: () => Promise<IslandSnapshot>;
  onSnapshot: (listener: (snapshot: IslandSnapshot) => void) => () => void;
  resize: (height: number) => Promise<void>;
  focusSession: (sessionId: string) => Promise<FocusResult>;
  dismiss: (sessionId: string) => Promise<void>;
  snooze: (sessionId: string, durationMs: number) => Promise<boolean>;
  unsnooze: (sessionId: string) => Promise<boolean>;
  togglePin: (sessionId: string) => Promise<boolean>;
  clearFinished: () => Promise<void>;
  setMuted: (muted: boolean) => Promise<void>;
  setAttentionMode: (mode: AttentionMode) => Promise<void>;
  openConfig: () => Promise<void>;
  hide: () => Promise<void>;
}

const bridge: AgentIslandBridge = {
  getSnapshot: () => ipcRenderer.invoke('island:get-snapshot'),
  onSnapshot: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: IslandSnapshot) => listener(snapshot);
    ipcRenderer.on('island:changed', handler);
    return () => ipcRenderer.removeListener('island:changed', handler);
  },
  resize: (height) => ipcRenderer.invoke('island:resize', height),
  focusSession: (sessionId) => ipcRenderer.invoke('island:focus', sessionId),
  dismiss: (sessionId) => ipcRenderer.invoke('island:dismiss', sessionId),
  snooze: (sessionId, durationMs) => ipcRenderer.invoke('island:snooze', sessionId, durationMs),
  unsnooze: (sessionId) => ipcRenderer.invoke('island:unsnooze', sessionId),
  togglePin: (sessionId) => ipcRenderer.invoke('island:toggle-pin', sessionId),
  clearFinished: () => ipcRenderer.invoke('island:clear-finished'),
  setMuted: (muted) => ipcRenderer.invoke('island:set-muted', muted),
  setAttentionMode: (mode) => ipcRenderer.invoke('island:set-attention-mode', mode),
  openConfig: () => ipcRenderer.invoke('island:open-config'),
  hide: () => ipcRenderer.invoke('island:hide'),
};

contextBridge.exposeInMainWorld('agentIsland', bridge);
