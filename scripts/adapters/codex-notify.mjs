#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectWindowsSource, safeParseJsonObject, sendEvent } from '../island-event.mjs';

const MAX_NOTIFY_BYTES = 64 * 1024;

export function parseCodexNotifyPayload(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Codex notify 未提供 JSON 参数');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_NOTIFY_BYTES) {
    throw new Error('Codex notify 输入超过 64 KiB 上限');
  }
  const parsed = safeParseJsonObject(raw);
  if (!parsed.ok) {
    throw new Error(`无效的 Codex notify JSON：${parsed.error}`);
  }
  return parsed.value;
}

export async function runCodexNotify(raw, options = {}) {
  const payload = parseCodexNotifyPayload(raw);
  if (payload.type !== 'agent-turn-complete') return { ok: true, skipped: true };

  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
  const source = detectWindowsSource() ?? { kind: 'unknown', workspace: cwd };
  if (!source.workspace) source.workspace = cwd;

  const event = {
    event_id: `codex:${String(payload['turn-id'] ?? randomUUID())}`,
    agent: 'codex',
    session_id: String(payload['thread-id'] ?? `codex-${basename(cwd)}`),
    state: 'done',
    occurred_at: new Date().toISOString(),
    title: 'Codex 本轮已完成',
    summary: String(payload['last-assistant-message'] ?? '').slice(0, 4000) || undefined,
    project: { name: basename(cwd), path: cwd },
    source,
  };

  await (options.send ?? sendEvent)(event, options);
  return { ok: true, skipped: false, event };
}

const isEntryPoint = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntryPoint) {
  runCodexNotify(process.argv[2])
    .then((result) => {
      if (!result.skipped) console.log('Agent Island: done');
    })
    .catch((error) => {
      console.error(`Agent Island Codex 适配器：${error.message}`);
      process.exitCode = 1;
    });
}
