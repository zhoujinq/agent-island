import type { AgentIslandBridge } from '../electron/preload';

export type AgentIslandApi = AgentIslandBridge;

declare global {
  interface Window {
    agentIsland?: AgentIslandBridge;
  }
}

export {};
