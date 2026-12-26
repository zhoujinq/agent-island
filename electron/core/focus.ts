import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { shell } from 'electron';
import type { FocusResult, SessionRecord } from '../../shared/types';

const execFileAsync = promisify(execFile);

export const WINDOWS_FOCUS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgentIslandWindow {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
$targetPid = [int]$env:AGENT_ISLAND_FOCUS_PID
$title = $env:AGENT_ISLAND_FOCUS_TITLE
$process = $null
$method = 'process'
if ($targetPid -gt 0) {
  $process = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
}
if (($null -eq $process -or $process.MainWindowHandle -eq 0) -and -not [string]::IsNullOrWhiteSpace($title)) {
  $process = Get-Process | Where-Object {
    $_.MainWindowHandle -ne 0 -and -not [string]::IsNullOrEmpty($_.MainWindowTitle) -and $_.MainWindowTitle.IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  } | Select-Object -First 1
  $method = 'window-title'
}
if ($null -eq $process -or $process.MainWindowHandle -eq 0) { exit 2 }
$handle = $process.MainWindowHandle
[AgentIslandWindow]::ShowWindow($handle, 9) | Out-Null
[AgentIslandWindow]::BringWindowToTop($handle) | Out-Null
[AgentIslandWindow]::SetForegroundWindow($handle) | Out-Null
Write-Output $method
`;

export function isAllowedDeepLink(value: string): boolean {
  try {
    const url = new URL(value);
    return ['vscode:', 'vscode-insiders:', 'cursor:', 'zed:'].includes(url.protocol);
  } catch {
    return false;
  }
}

/**
 * Ensures a fallback project path is a real local directory before passing it to
 * shell.openPath(). Rejects UNC network shares (SMB NTLM leak risk) and
 * regular files/executables (which shell.openPath would launch).
 */
export function isSafeLocalDirectory(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (/^(\\\\|\/\/)/.test(trimmed)) return false;
  try {
    return statSync(trimmed).isDirectory();
  } catch {
    return false;
  }
}

async function focusWindows(processId?: number, windowTitle?: string): Promise<FocusResult | null> {
  if (!processId && !windowTitle) return null;
  try {
    const encodedCommand = Buffer.from(WINDOWS_FOCUS_SCRIPT, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedCommand,
    ], {
      timeout: 5000,
      windowsHide: true,
      env: {
        ...process.env,
        AGENT_ISLAND_FOCUS_PID: String(processId ?? 0),
        AGENT_ISLAND_FOCUS_TITLE: windowTitle ?? '',
      },
    });
    const method = stdout.trim() === 'window-title' ? 'window-title' : 'process';
    return { ok: true, method, message: method === 'process' ? '已回到来源窗口' : '已按窗口标题回到现场' };
  } catch {
    return null;
  }
}

export interface FocusSessionDeps {
  platform?: NodeJS.Platform;
  focusWindows?: (processId?: number, windowTitle?: string) => Promise<FocusResult | null>;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (path: string) => Promise<string>;
}

export async function focusSession(
  session: SessionRecord,
  deps: FocusSessionDeps = {},
): Promise<FocusResult> {
  const { source, project } = session;
  const platform = deps.platform ?? process.platform;
  const runFocusWindows = deps.focusWindows ?? focusWindows;
  const openExternal = deps.openExternal ?? ((url: string) => shell.openExternal(url));
  const openPath = deps.openPath ?? ((path: string) => shell.openPath(path));

  if (platform === 'win32' && source) {
    const result = await runFocusWindows(source.processId, source.windowTitle);
    if (result) return result;
  }

  if (source?.deeplink) {
    if (!isAllowedDeepLink(source.deeplink)) {
      return { ok: false, message: '来源链接协议不在允许列表中' };
    }
    try {
      await openExternal(source.deeplink);
      return { ok: true, method: 'deeplink', message: '已通过来源链接打开现场' };
    } catch {
      return { ok: false, message: '来源链接打开失败' };
    }
  }

  const projectPath = source?.workspace ?? project?.path;
  if (projectPath) {
    if (!isSafeLocalDirectory(projectPath)) {
      return { ok: false, message: '项目路径不是有效的本地目录，已拒绝打开' };
    }
    const error = await openPath(projectPath);
    if (!error) return { ok: true, method: 'project-path', message: '未定位到原窗口，已打开项目目录' };
    return { ok: false, message: `项目目录打开失败：${error}` };
  }

  return {
    ok: false,
    message: '这个事件没有可用的窗口或项目路径。接入时补充 source.process_id、source.deeplink 或 project.path。',
  };
}
