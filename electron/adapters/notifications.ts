import { evaluateNotification } from '../../shared/rules';
import type { NotificationDecisionReason } from '../../shared/rules';
import type { AgentState, AttentionMode, SessionRecord } from '../../shared/types';
import { formatNotificationContent } from '../../shared/view';
import type { AdapterObservability } from './observability';

/**
 * v0.3.0 / v0.4.0 cross-platform desktop notification bridge.
 *
 * Decides via the existing three-mode attention engine (all / critical_only /
 * dnd, 15s per-session cooldown) whether to notify, then builds a shell-free
 * command for macOS (osascript), Linux (notify-send) or Windows (PowerShell
 * toast). Untrusted text is never interpolated into a script: it travels as an
 * argv item or environment variable. Default mode is dry-run.
 */

export type NotificationPlatform = 'darwin' | 'linux' | 'win32';

export interface NotificationCommand {
  platform: NotificationPlatform;
  file: string;
  args: string[];
  env: Record<string, string>;
  /** Always false: commands are executed without a shell. */
  shell: false;
}

export const NOTIFICATION_LIMITS = { title: 120, body: 400 } as const;

export function isNotificationPlatform(value: unknown): value is NotificationPlatform {
  return value === 'darwin' || value === 'linux' || value === 'win32';
}

/** Removes control characters (including newlines), bidi overrides and clamps length. */
export function sanitizeNotificationText(value: unknown, maxLength: number): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  let cleaned = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      cleaned += ' ';
      continue;
    }
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    cleaned += char;
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length > maxLength ? `${chars.slice(0, Math.max(0, maxLength - 1)).join('')}…` : cleaned;
}

const MAC_SCRIPT = 'on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run';

const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$title = [string]$env:AGENT_ISLAND_NOTIFY_TITLE",
  "$body = [string]$env:AGENT_ISLAND_NOTIFY_BODY",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$texts = $template.GetElementsByTagName('text')",
  "$texts.Item(0).AppendChild($template.CreateTextNode($title)) | Out-Null",
  "$texts.Item(1).AppendChild($template.CreateTextNode($body)) | Out-Null",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($template)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Agent Island').Show($toast)",
].join('\n');

export function buildNotificationCommand(
  platform: NotificationPlatform,
  title: unknown,
  body: unknown,
): NotificationCommand {
  const safeTitle = sanitizeNotificationText(title, NOTIFICATION_LIMITS.title) || 'Agent Island';
  const safeBody = sanitizeNotificationText(body, NOTIFICATION_LIMITS.body);

  if (platform === 'darwin') {
    return {
      platform,
      file: 'osascript',
      args: ['-e', MAC_SCRIPT, '--', safeTitle, safeBody],
      env: {},
      shell: false,
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      file: 'notify-send',
      args: ['--app-name=Agent Island', '--', safeTitle, safeBody],
      env: {},
      shell: false,
    };
  }
  if (platform === 'win32') {
    return {
      platform,
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_TOAST_SCRIPT, 'utf16le').toString('base64')],
      env: {
        AGENT_ISLAND_NOTIFY_TITLE: safeTitle,
        AGENT_ISLAND_NOTIFY_BODY: safeBody,
      },
      shell: false,
    };
  }
  throw new Error(`Unsupported notification platform: ${String(platform)}`);
}

export type NotificationTransport = (command: NotificationCommand) => void | Promise<void>;

export interface NotificationBridgeOptions {
  platform?: NotificationPlatform;
  /** Defaults to true: commands are built and recorded but never executed. */
  dryRun?: boolean;
  transport?: NotificationTransport;
  now?: () => number;
  observability?: AdapterObservability;
}

export interface BridgeDispatchInput {
  status: 'accepted' | 'duplicate' | 'stale';
  changed: boolean;
  session: SessionRecord;
  previousState?: AgentState;
  attentionMode: AttentionMode;
}

export interface BridgeDispatchResult {
  dispatched: boolean;
  dryRun: boolean;
  reason: NotificationDecisionReason | 'transport_error' | 'no_transport';
  command?: NotificationCommand;
}

export class NotificationBridge {
  readonly platform: NotificationPlatform;
  readonly dryRun: boolean;
  private readonly transport?: NotificationTransport;
  private readonly now: () => number;
  private readonly observability?: AdapterObservability;
  private readonly lastNotifiedAtBySession = new Map<string, number>();
  private readonly history: NotificationCommand[] = [];

  constructor(options: NotificationBridgeOptions = {}) {
    const platform = options.platform ?? process.platform;
    if (!isNotificationPlatform(platform)) throw new Error(`Unsupported notification platform: ${String(platform)}`);
    this.platform = platform;
    this.dryRun = options.dryRun ?? true;
    this.transport = options.transport;
    this.now = options.now ?? Date.now;
    this.observability = options.observability;
  }

  /** Commands built so far (dry-run audit trail), capped to the last 50. */
  get dispatchedCommands(): readonly NotificationCommand[] {
    return this.history;
  }

  async dispatch(input: BridgeDispatchInput): Promise<BridgeDispatchResult> {
    const now = this.now();
    const decision = evaluateNotification({
      status: input.status,
      changed: input.changed,
      session: input.session,
      previousState: input.previousState,
      attentionMode: input.attentionMode,
      lastNotifiedAt: this.lastNotifiedAtBySession.get(input.session.sessionId),
      now,
    });

    if (!decision.notify) {
      this.observability?.increment('notificationsSuppressed');
      return { dispatched: false, dryRun: this.dryRun, reason: decision.reason };
    }

    const formatted = formatNotificationContent(input.session);
    const command = buildNotificationCommand(
      this.platform,
      formatted.title,
      formatted.body,
    );
    this.lastNotifiedAtBySession.set(input.session.sessionId, now);
    if (this.lastNotifiedAtBySession.size > 500) {
      for (const [id, ts] of this.lastNotifiedAtBySession) {
        if (now - ts >= 60_000 || this.lastNotifiedAtBySession.size > 1000) {
          this.lastNotifiedAtBySession.delete(id);
        }
        if (this.lastNotifiedAtBySession.size <= 500) break;
      }
    }
    this.history.push(command);
    if (this.history.length > 50) this.history.shift();

    if (this.dryRun) {
      this.observability?.increment('notificationsDispatched');
      this.observability?.increment('notificationsDryRun');
      return { dispatched: true, dryRun: true, reason: 'ok', command };
    }
    if (!this.transport) {
      this.observability?.increment('notificationsSuppressed');
      return { dispatched: false, dryRun: false, reason: 'no_transport', command };
    }
    try {
      await this.transport(command);
    } catch {
      this.observability?.increment('notificationsSuppressed');
      return { dispatched: false, dryRun: false, reason: 'transport_error', command };
    }
    this.observability?.increment('notificationsDispatched');
    this.observability?.increment('notificationsSent');
    return { dispatched: true, dryRun: false, reason: 'ok', command };
  }
}
