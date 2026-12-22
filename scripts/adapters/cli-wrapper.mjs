#!/usr/bin/env node
/**
 * v0.4.0 Generic / Doubao CLI lifecycle wrapper (zero external dependencies, shell-free).
 *
 * Wraps any local CLI command via child_process.spawn(..., { shell: false }):
 *   - On launch: emits canonical 'session_start' (running)
 *   - On exit 0: emits canonical 'completed' (done)
 *   - On non-zero exit / signal / spawn error: emits canonical 'error' (error)
 *
 * Events are delivered to POST /v1/adapters/generic (default) or appended to
 * --jsonl <path> / AGENT_ISLAND_JSONL_OUT. Preserves the child process exit code.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendJsonlEvent, sendAdapterEvent } from '../island-event.mjs';

export function parseCliWrapperArgs(argv = process.argv.slice(2)) {
  const separatorIndex = argv.indexOf('--');
  const flagTokens = separatorIndex === -1 ? argv : argv.slice(0, separatorIndex);
  const commandTokens = separatorIndex === -1 ? [] : argv.slice(separatorIndex + 1);

  const options = {
    agent: process.env.AGENT_ISLAND_AGENT || 'cli-wrapper',
    session: undefined,
    title: undefined,
    cwd: undefined,
    port: undefined,
    token: undefined,
    config: undefined,
    jsonl: undefined,
    strict: false,
    help: false,
  };

  for (let index = 0; index < flagTokens.length; index += 1) {
    const token = flagTokens[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--strict') {
      options.strict = true;
      continue;
    }
    if (
      token === '--agent'
      || token === '--session'
      || token === '--title'
      || token === '--cwd'
      || token === '--port'
      || token === '--token'
      || token === '--config'
      || token === '--jsonl'
    ) {
      const value = flagTokens[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`参数 ${token} 缺少取值`);
      options[token.slice(2)] = value;
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${token}（子命令请放在 -- 之后）`);
  }

  return {
    options,
    command: commandTokens[0],
    commandArgs: commandTokens.slice(1),
  };
}

export function buildLifecyclePayload(kind, context) {
  return {
    kind,
    agent: context.agent,
    session_id: context.sessionId,
    title: context.title,
    summary: context.summary,
    event_id: `${context.agent}:${context.sessionId}:${kind}:${randomUUID().slice(0, 8)}`,
    occurred_at: new Date().toISOString(),
    cwd: context.cwd,
  };
}

export async function deliverGenericEvent(payload, options = {}) {
  const jsonlPath = options.jsonl ?? process.env.AGENT_ISLAND_JSONL_OUT;
  if (jsonlPath) {
    return { mode: 'jsonl', ...appendJsonlEvent(jsonlPath, payload) };
  }
  const response = await sendAdapterEvent('generic', payload, {
    port: options.port,
    token: options.token,
    config: options.config ?? process.env.AGENT_ISLAND_CONFIG,
  });
  return { mode: 'http', response };
}

function runChildCommand(command, commandArgs, cwd) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolvePromise(outcome);
    };

    const child = spawn(command, commandArgs, {
      shell: false,
      stdio: 'inherit',
      cwd,
    });

    child.on('error', (error) => {
      finish({ ok: false, exitCode: 1, signal: null, errorMessage: error.message });
    });

    child.on('close', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, exitCode: 0, signal: null });
      } else {
        finish({
          ok: false,
          exitCode: typeof code === 'number' ? code : 1,
          signal: signal ?? null,
        });
      }
    });
  });
}

function printHelp() {
  console.log(`Agent Island 通用 / 豆包 CLI 生命周期包装器（v0.4.0）

用法：
  node scripts/adapters/cli-wrapper.mjs \
    --agent doubao-cli \
    --session task-001 \
    --title "执行批量整理" \
    [--port 47831 --token <token> | --config <path> | --jsonl <path>] \
    [--cwd <dir>] [--strict] \
    -- <command> [args...]

说明：
  - 使用 shell: false 直接拉起子进程，不经由 shell 拼接参数，防止命令注入。
  - 启动发送 session_start（running），退出码 0 发送 completed（done），非 0 或异常发送 error（error）。
  - 保留子进程原始退出码。
`);
}

export async function runCliWrapper(argv = process.argv.slice(2)) {
  const { options, command, commandArgs } = parseCliWrapperArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }
  if (!command) {
    printHelp();
    return 2;
  }

  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const sessionId = options.session ?? `${options.agent}-${randomUUID().slice(0, 8)}`;
  const baseTitle = options.title ?? `${options.agent}: ${basename(command)}`;
  const startedAt = Date.now();

  const emitSafely = async (kind, title, summary) => {
    const payload = buildLifecyclePayload(kind, {
      agent: options.agent,
      sessionId,
      title,
      summary,
      cwd,
    });
    try {
      await deliverGenericEvent(payload, options);
      return true;
    } catch (error) {
      console.error(`Agent Island CLI 包装器上报失败（${kind}）：${error.message}`);
      if (options.strict) throw error;
      return false;
    }
  };

  await emitSafely('session_start', baseTitle, `启动命令：${basename(command)}`);
  const outcome = await runChildCommand(command, commandArgs, cwd);
  const elapsedMs = Math.max(0, Date.now() - startedAt);

  if (outcome.ok) {
    await emitSafely('completed', baseTitle, `执行完成（exit 0，耗时 ${elapsedMs}ms）`);
    return 0;
  }

  const reason = outcome.errorMessage
    ? `启动失败：${outcome.errorMessage}`
    : outcome.signal
      ? `被信号终止：${outcome.signal}（耗时 ${elapsedMs}ms）`
      : `执行失败（exit ${outcome.exitCode}，耗时 ${elapsedMs}ms）`;
  await emitSafely('error', baseTitle, reason);
  return outcome.exitCode;
}

const isEntryPoint = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntryPoint) {
  runCliWrapper()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`Agent Island CLI 包装器：${error.message}`);
      process.exitCode = 1;
    });
}
