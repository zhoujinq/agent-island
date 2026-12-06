#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { detectWindowsSource, sendEvent } from '../island-event.mjs';

async function main() {
  const raw = process.argv[2];
  if (!raw) throw new Error('Codex notify 未提供 JSON 参数');
  const payload = JSON.parse(raw);
  if (payload.type !== 'agent-turn-complete') return;

  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
  const source = detectWindowsSource() ?? { kind: 'unknown', workspace: cwd };
  if (!source.workspace) source.workspace = cwd;

  await sendEvent({
    event_id: `codex:${String(payload['turn-id'] ?? randomUUID())}`,
    agent: 'codex',
    session_id: String(payload['thread-id'] ?? `codex-${basename(cwd)}`),
    state: 'done',
    occurred_at: new Date().toISOString(),
    title: 'Codex 本轮已完成',
    summary: String(payload['last-assistant-message'] ?? '').slice(0, 4000) || undefined,
    project: { name: basename(cwd), path: cwd },
    source,
  });
  console.log('Agent Island: done');
}

main().catch((error) => {
  console.error(`Agent Island Codex 适配器：${error.message}`);
  process.exitCode = 1;
});
