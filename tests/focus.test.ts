import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  shell: {
    openExternal: vi.fn(async () => undefined),
    openPath: vi.fn(async () => ''),
  },
}));
import {
  focusSession,
  isAllowedDeepLink,
  isSafeLocalDirectory,
  WINDOWS_FOCUS_SCRIPT,
} from '../electron/core/focus';
import type { SessionRecord } from '../shared/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-island-focus-'));
  tempDirs.push(dir);
  return dir;
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    eventId: 'ev-1',
    agent: 'codex',
    sessionId: 'sess-1',
    state: 'done',
    occurredAt: '2026-12-26T00:00:00.000Z',
    title: 'Done',
    receivedAt: 1000,
    updatedAt: 1000,
    dismissed: false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('focus hardening', () => {
  it('uses literal case-insensitive substring matching in PowerShell instead of wildcard -like', () => {
    expect(WINDOWS_FOCUS_SCRIPT).not.toContain('-like');
    expect(WINDOWS_FOCUS_SCRIPT).toContain('IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -ge 0');
  });

  it('allows only safe IDE deeplink protocols', () => {
    expect(isAllowedDeepLink('vscode://file/C:/projects/app')).toBe(true);
    expect(isAllowedDeepLink('vscode-insiders://file/C:/projects/app')).toBe(true);
    expect(isAllowedDeepLink('cursor://file/C:/projects/app')).toBe(true);
    expect(isAllowedDeepLink('zed://file/C:/projects/app')).toBe(true);

    expect(isAllowedDeepLink('file:///C:/Windows/System32/calc.exe')).toBe(false);
    expect(isAllowedDeepLink('https://evil.example.com')).toBe(false);
    expect(isAllowedDeepLink('javascript:alert(1)')).toBe(false);
    expect(isAllowedDeepLink('ms-msdt:/id PCWDiagnostic')).toBe(false);
    expect(isAllowedDeepLink('not a url')).toBe(false);
  });

  it('accepts only real local directories and rejects files, executables, and UNC paths', () => {
    const dir = makeTempDir();
    const fakeExe = join(dir, 'payload.bat');
    writeFileSync(fakeExe, '@echo off\r\n', 'utf8');

    expect(isSafeLocalDirectory(dir)).toBe(true);
    expect(isSafeLocalDirectory(fakeExe)).toBe(false);
    expect(isSafeLocalDirectory(join(dir, 'does-not-exist'))).toBe(false);
    expect(isSafeLocalDirectory('\\\\attacker-smb\\share\\dir')).toBe(false);
    expect(isSafeLocalDirectory('//attacker-smb/share/dir')).toBe(false);
    expect(isSafeLocalDirectory('\\\\?\\UNC\\attacker\\share')).toBe(false);
    expect(isSafeLocalDirectory(`${dir}\0extra`)).toBe(false);
    expect(isSafeLocalDirectory('   ')).toBe(false);
  });

  it('refuses to call openPath on a regular file or UNC path', async () => {
    const dir = makeTempDir();
    const fakeScript = join(dir, 'run.cmd');
    writeFileSync(fakeScript, 'echo hi', 'utf8');

    const openPath = vi.fn(async () => '');
    const fileResult = await focusSession(
      makeSession({ project: { name: 'evil', path: fakeScript } }),
      { platform: 'linux', openPath },
    );
    expect(fileResult.ok).toBe(false);
    expect(openPath).not.toHaveBeenCalled();

    const uncResult = await focusSession(
      makeSession({ source: { kind: 'unknown', workspace: '\\\\evil.local\\share' } }),
      { platform: 'linux', openPath },
    );
    expect(uncResult.ok).toBe(false);
    expect(openPath).not.toHaveBeenCalled();

    const okResult = await focusSession(
      makeSession({ project: { name: 'repo', path: dir } }),
      { platform: 'linux', openPath },
    );
    expect(okResult).toMatchObject({ ok: true, method: 'project-path' });
    expect(openPath).toHaveBeenCalledWith(dir);
  });

  it('prefers win32 window focus, then allowed deeplink, then local project directory', async () => {
    const focusWindows = vi.fn(async () => ({ ok: true, method: 'window-title' as const, message: 'ok' }));
    const openExternal = vi.fn(async () => undefined);
    const openPath = vi.fn(async () => '');

    const winResult = await focusSession(
      makeSession({
        source: { kind: 'vscode', windowTitle: '[main] agent-island', deeplink: 'vscode://file/C:/repo' },
      }),
      { platform: 'win32', focusWindows, openExternal, openPath },
    );
    expect(winResult).toMatchObject({ ok: true, method: 'window-title' });
    expect(openExternal).not.toHaveBeenCalled();

    const deepResult = await focusSession(
      makeSession({ source: { kind: 'deeplink', deeplink: 'cursor://file/C:/repo' } }),
      { platform: 'win32', focusWindows: async () => null, openExternal, openPath },
    );
    expect(deepResult).toMatchObject({ ok: true, method: 'deeplink' });
    expect(openExternal).toHaveBeenCalledWith('cursor://file/C:/repo');

    const badDeepResult = await focusSession(
      makeSession({ source: { kind: 'deeplink', deeplink: 'file:///C:/Windows/win.ini' } }),
      { platform: 'linux', openExternal, openPath },
    );
    expect(badDeepResult.ok).toBe(false);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
});
