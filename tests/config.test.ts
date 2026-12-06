import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getRuntimePaths, loadOrCreateConfig } from '../electron/core/config';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('runtime config', () => {
  it('creates a strong local token once and reuses it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-config-'));
    directories.push(directory);
    const paths = getRuntimePaths(directory);
    const first = loadOrCreateConfig(paths);
    const second = loadOrCreateConfig(paths);
    expect(first.token).toHaveLength(48);
    expect(second.token).toBe(first.token);
    expect(paths.configPath).toBe(join(directory, 'config.json'));
  });
});
