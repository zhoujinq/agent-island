import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(first.port).toBe(47831);
    expect(second.token).toBe(first.token);
    expect(paths.configPath).toBe(join(directory, 'config.json'));
  });

  it('preserves a valid custom port and replaces invalid ports with the default', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-config-port-'));
    directories.push(directory);
    const paths = getRuntimePaths(directory);
    const validToken = 'a'.repeat(48);

    writeFileSync(paths.configPath, JSON.stringify({ version: 1, port: 49001, token: validToken }));
    expect(loadOrCreateConfig(paths)).toEqual({ version: 1, port: 49001, token: validToken });

    for (const badPort of [0, -1, 65536, 12.5, '47831', null]) {
      writeFileSync(paths.configPath, JSON.stringify({ version: 1, port: badPort, token: validToken }));
      expect(loadOrCreateConfig(paths)).toEqual({ version: 1, port: 47831, token: validToken });
    }
  });

  it('regenerates config when token is too short or JSON is corrupted', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-island-config-bad-'));
    directories.push(directory);
    const paths = getRuntimePaths(directory);

    writeFileSync(paths.configPath, JSON.stringify({ version: 1, port: 47831, token: 'short-token' }));
    const replaced = loadOrCreateConfig(paths);
    expect(replaced.token).toHaveLength(48);
    expect(replaced.token).not.toBe('short-token');
    expect(JSON.parse(readFileSync(paths.configPath, 'utf8')).token).toBe(replaced.token);

    writeFileSync(paths.configPath, '{broken-json');
    const recovered = loadOrCreateConfig(paths);
    expect(recovered.token).toHaveLength(48);
    expect(recovered.port).toBe(47831);
  });
});
