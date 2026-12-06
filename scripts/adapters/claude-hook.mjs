#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { detectWindowsSource, sendEvent } from '../island-event.mjs';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function mapHook(payload) {
  const hook = payload.hook_event_name;
  if (hook === 'PermissionRequest') return ['waiting_approval', '等待工具审批'];
  if (hook === 'Notification') {
    const message = String(payload.message ?? '');
    return /permission|approval|approve|deny|批准|审批/i.test(message)
      ? ['waiting_approval', 'Claude Code 等待审批']
      : ['waiting_input', 'Claude Code 需要你'];
  }
  if (hook === 'Stop') return ['done', 'Claude Code 本轮已完成'];
  if (hook === 'SubagentStop') return ['running', '子 Agent 已完成，主任务继续'];
  if (hook === 'SessionEnd') return ['offline', 'Claude Code 会话已结束'];
  if (['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(hook)) {
    return ['running', hook === 'UserPromptSubmit' ? 'Claude Code 正在处理新任务' : 'Claude Code 正在运行'];
  }
  return null;
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return;
  const payload = JSON.parse(raw);
  const mapped = mapHook(payload);
  if (!mapped) return;

  const [state, title] = mapped;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
  const sessionId = String(payload.session_id ?? `claude-${Buffer.from(cwd).toString('hex').slice(0, 16)}`);
  const source = detectWindowsSource() ?? { kind: 'unknown', workspace: cwd };
  if (!source.workspace) source.workspace = cwd;

  await sendEvent({
    event_id: `claude:${String(payload.tool_use_id ?? randomUUID())}`,
    agent: 'claude-code',
    session_id: sessionId,
    state,
    occurred_at: new Date().toISOString(),
    title,
    summary: String(payload.message ?? payload.tool_name ?? payload.last_assistant_message ?? '').slice(0, 4000) || undefined,
    project: { name: basename(cwd), path: cwd },
    source,
  });
  console.log(`Agent Island: ${state}`);
}

main().catch((error) => {
  console.error(`Agent Island Claude 适配器：${error.message}`);
  process.exitCode = 1;
});
