import { execFile } from 'node:child_process';
import { evaluateNotification } from '../../shared/rules';
import type { NotificationDecisionReason } from '../../shared/rules';
import type { AttentionMode, SessionRecord } from '../../shared/types';
import { formatNotificationContent } from '../../shared/view';
import {
  isNotificationPlatform,
  NotificationBridge,
} from '../adapters/notifications';
import type {
  NotificationCommand,
  NotificationPlatform,
  NotificationTransport,
} from '../adapters/notifications';
import type { AdapterObservability } from '../adapters/observability';
import type { IngestResult } from './store';

/**
 * v0.4.0 main-process notification dispatcher.
 *
 * Bridges Electron main-process event ingestion to either:
 * 1. The default Electron native Notification API (when AGENT_ISLAND_NOTIFY_BRIDGE is off), or
 * 2. NotificationBridge (when AGENT_ISLAND_NOTIFY_BRIDGE=1 / true / dry-run), sharing the exact
 *    3-mode focus engine (all / critical_only / dnd) and 15s per-session cooldown while reporting
 *    sent / suppressed / dryRun counts to AdapterObservability (/v1/stats).
 */

export interface NotificationBridgeEnvConfig {
  enabled: boolean;
  dryRun: boolean;
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return undefined;
}

export function parseNotificationBridgeEnv(env: NodeJS.ProcessEnv = process.env): NotificationBridgeEnvConfig {
  const mode = env.AGENT_ISLAND_NOTIFY_BRIDGE?.trim().toLowerCase();
  if (!mode || mode === '0' || mode === 'false' || mode === 'off') {
    return { enabled: false, dryRun: true };
  }
  if (mode === 'dry-run' || mode === 'dryrun') {
    return { enabled: true, dryRun: true };
  }
  if (mode === '1' || mode === 'true' || mode === 'live' || mode === 'on') {
    const dryRunOverride = parseBoolEnv(env.AGENT_ISLAND_NOTIFY_BRIDGE_DRY_RUN);
    return { enabled: true, dryRun: dryRunOverride ?? false };
  }
  return { enabled: false, dryRun: true };
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { shell: false; timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<void>;

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { shell: false; timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, [...args], options, (error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
}

export function createSystemNotificationTransport(
  runner: ExecFileRunner = defaultExecFileRunner,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NotificationTransport {
  return async (command: NotificationCommand): Promise<void> => {
    await runner(command.file, command.args, {
      shell: false,
      timeout: 5000,
      windowsHide: true,
      env: { ...baseEnv, ...command.env },
    });
  };
}

export interface NativeNotifier {
  isSupported: () => boolean;
  show: (session: SessionRecord, payload: { title: string; body: string }) => void;
}

export interface MainNotificationDispatcherOptions {
  getAttentionMode: () => AttentionMode;
  bridgeEnabled?: boolean;
  bridgeDryRun?: boolean;
  bridgeTransport?: NotificationTransport;
  platform?: NotificationPlatform;
  now?: () => number;
  observability?: AdapterObservability;
  native?: NativeNotifier;
}

export interface MainNotificationOutcome {
  channel: 'bridge' | 'native' | 'none';
  dispatched: boolean;
  dryRun: boolean;
  reason: NotificationDecisionReason | 'transport_error' | 'no_transport' | 'invalid_ingest' | 'unsupported';
  command?: NotificationCommand;
}

export class MainNotificationDispatcher {
  readonly bridgeEnabled: boolean;
  readonly bridgeDryRun: boolean;
  private readonly getAttentionMode: () => AttentionMode;
  private readonly now: () => number;
  private readonly native?: NativeNotifier;
  private readonly bridge?: NotificationBridge;
  private readonly lastNativeNotifiedAtBySession = new Map<string, number>();

  constructor(options: MainNotificationDispatcherOptions) {
    this.getAttentionMode = options.getAttentionMode;
    this.now = options.now ?? Date.now;
    this.native = options.native;
    this.bridgeEnabled = options.bridgeEnabled ?? false;
    this.bridgeDryRun = options.bridgeDryRun ?? true;

    if (this.bridgeEnabled) {
      const platform = options.platform ?? (isNotificationPlatform(process.platform) ? process.platform : undefined);
      if (!platform) throw new Error(`Unsupported notification platform: ${String(process.platform)}`);
      const transport = this.bridgeDryRun
        ? options.bridgeTransport
        : (options.bridgeTransport ?? createSystemNotificationTransport());
      this.bridge = new NotificationBridge({
        platform,
        dryRun: this.bridgeDryRun,
        transport,
        now: this.now,
        observability: options.observability,
      });
    }
  }

  get dispatchedBridgeCommands(): readonly NotificationCommand[] {
    return this.bridge?.dispatchedCommands ?? [];
  }

  async notify(result: IngestResult): Promise<MainNotificationOutcome> {
    if (!result.ok || !result.session) {
      return { channel: 'none', dispatched: false, dryRun: false, reason: 'invalid_ingest' };
    }

    const session = result.session;
    const attentionMode = this.getAttentionMode();

    if (this.bridge) {
      const bridgeResult = await this.bridge.dispatch({
        status: result.status,
        changed: result.changed,
        session,
        previousState: result.previousState,
        attentionMode,
      });
      return {
        channel: 'bridge',
        dispatched: bridgeResult.dispatched,
        dryRun: bridgeResult.dryRun,
        reason: bridgeResult.reason,
        command: bridgeResult.command,
      };
    }

    if (!this.native?.isSupported()) {
      return { channel: 'none', dispatched: false, dryRun: false, reason: 'unsupported' };
    }

    const now = this.now();
    const decision = evaluateNotification({
      status: result.status,
      changed: result.changed,
      session,
      previousState: result.previousState,
      attentionMode,
      lastNotifiedAt: this.lastNativeNotifiedAtBySession.get(session.sessionId),
      now,
    });
    if (!decision.notify) {
      return { channel: 'native', dispatched: false, dryRun: false, reason: decision.reason };
    }

    this.lastNativeNotifiedAtBySession.set(session.sessionId, now);
    if (this.lastNativeNotifiedAtBySession.size > 500) {
      for (const [id, ts] of this.lastNativeNotifiedAtBySession) {
        if (now - ts >= 60_000 || this.lastNativeNotifiedAtBySession.size > 1000) {
          this.lastNativeNotifiedAtBySession.delete(id);
        }
        if (this.lastNativeNotifiedAtBySession.size <= 500) break;
      }
    }
    this.native.show(session, formatNotificationContent(session));
    return { channel: 'native', dispatched: true, dryRun: false, reason: 'ok' };
  }
}
