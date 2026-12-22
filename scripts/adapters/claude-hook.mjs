#!/usr/bin/env node
/**
 * v0.4.0 Claude Code Hook adapter script (zero external dependencies, shell-free).
 *
 * Reads Claude Code hook JSON from stdin and either:
 *   - POSTs it to http://127.0.0.1:<port>/v1/adapters/claude-code (default), or
 *   - Appends a single JSONL line to --jsonl <path> / AGENT_ISLAND_JSONL_OUT.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendJsonlEvent, safeParseJsonObject, sendAdapterEvent } from '../island-event.mjs';

const MAX_STDIN_BYTES = 64 * 1024;

export function parseClaudeHookArgs(argv = process.argv.slice(2)) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--port' || arg === '--token' || arg === '--config' || arg === '--jsonl') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少取值`);
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return options;
}

export async function readStdinBounded(stream = process.stdin, maxBytes = MAX_STDIN_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Hook 输入超过 64 KiB 上限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function deliverClaudeHook(rawInput, options = {}) {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: true, skipped: true, reason: 'empty_stdin' };

  const parsed = safeParseJsonObject(trimmed);
  if (!parsed.ok) {
    throw new Error(`无效的 Claude Code Hook JSON：${parsed.error}`);
  }

  const payload = parsed.value;
  if (typeof payload.hook_event_name !== 'string' || !payload.hook_event_name.trim()) {
    throw new Error('Claude Code Hook JSON 缺少 hook_event_name 字段');
  }
  if (typeof payload.cwd !== 'string' || !payload.cwd.trim()) {
    payload.cwd = process.cwd();
  }

  const jsonlPath = options.jsonl ?? process.env.AGENT_ISLAND_JSONL_OUT;
  if (jsonlPath) {
    const written = appendJsonlEvent(jsonlPath, payload);
    return { ok: true, mode: 'jsonl', ...written };
  }

  const response = await sendAdapterEvent('claude-code', payload, {
    port: options.port,
    token: options.token,
    config: options.config ?? process.env.AGENT_ISLAND_CONFIG,
  });
  return { ok: true, mode: 'http', response };
}

function printHelp() {
  console.log(`Agent Island Claude Code Hook 适配器（v0.4.0）

用法：
  claude-hook < hook.json
  node scripts/adapters/claude-hook.mjs [--port 47831] [--token <token>] [--config <path>]
  node scripts/adapters/claude-hook.mjs --jsonl ./events.jsonl

环境变量：
  AGENT_ISLAND_PORT / AGENT_ISLAND_TOKEN / AGENT_ISLAND_CONFIG / AGENT_ISLAND_JSONL_OUT
`);
}

async function main() {
  const options = parseClaudeHookArgs();
  if (options.help) {
    printHelp();
    return;
  }
  const raw = await readStdinBounded();
  const result = await deliverClaudeHook(raw, options);
  if (result.skipped) return;
  if (result.mode === 'jsonl') {
    console.log(`Agent Island (jsonl): appended ${result.bytes} bytes`);
  } else {
    console.log(`Agent Island (claude-code): ${result.response?.status ?? 'ok'}`);
  }
}

const isEntryPoint = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`Agent Island Claude 适配器：${error.message}`);
    process.exitCode = 1;
  });
}
