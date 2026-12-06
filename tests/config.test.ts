import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePaths, loadOrCreateConfig } from '../electron/core/config';

test('config is created locally with a strong random token', () => {
  const paths = getRuntimePaths(mkdtempSync(join(tmpdir(), 'island-config-')));
  const first = loadOrCreateConfig(paths);
  const second = loadOrCreateConfig(paths);

  assert.equal(first.port, 47831);
  assert.ok(first.token.length >= 48);
  assert.deepEqual(second, first);
  assert.ok(!readFileSync(paths.configPath, 'utf8').includes('public'));
});
