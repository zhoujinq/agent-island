import type { AgentIslandApi } from '../electron/preload';

declare global {
  interface Window {
    agentIsland?: AgentIslandApi;
  }
}

export {};
