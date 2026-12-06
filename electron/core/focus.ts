import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shell } from 'electron';
import type { FocusResult, SessionRecord } from '../../shared/types';

const execFileAsync = promisify(execFile);

const FOCUS_SCRIPT = `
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
  $process = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like ('*' + $title + '*') } | Select-Object -First 1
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

async function focusWindows(processId?: number, windowTitle?: string): Promise<FocusResult | null> {
  if (!processId && !windowTitle) return null;
  try {
    const encodedCommand = Buffer.from(FOCUS_SCRIPT, 'utf16le').toString('base64');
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

export async function focusSession(session: SessionRecord): Promise<FocusResult> {
  const { source, project } = session;

  if (process.platform === 'win32' && source) {
    const result = await focusWindows(source.processId, source.windowTitle);
    if (result) return result;
  }

  if (source?.deeplink) {
    if (!isAllowedDeepLink(source.deeplink)) {
      return { ok: false, message: '来源链接协议不在允许列表中' };
    }
    try {
      await shell.openExternal(source.deeplink);
      return { ok: true, method: 'deeplink', message: '已通过来源链接打开现场' };
    } catch {
      return { ok: false, message: '来源链接打开失败' };
    }
  }

  const projectPath = source?.workspace ?? project?.path;
  if (projectPath) {
    const error = await shell.openPath(projectPath);
    if (!error) return { ok: true, method: 'project-path', message: '未定位到原窗口，已打开项目目录' };
    return { ok: false, message: `项目目录打开失败：${error}` };
  }

  return {
    ok: false,
    message: '这个事件没有可用的窗口或项目路径。接入时补充 source.process_id、source.deeplink 或 project.path。',
  };
}
