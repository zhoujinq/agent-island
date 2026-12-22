#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const VALID_STATES = new Set(['waiting_approval', 'error', 'waiting_input', 'done', 'running', 'offline']);
const VALID_ADAPTER_SOURCES = new Set(['claude-code', 'codex', 'openclaw', 'generic']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function safeParseJsonObject(raw) {
  let forbidden = null;
  let parsed;
  try {
    parsed = JSON.parse(raw, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) forbidden = key;
      return value;
    });
  } catch {
    return { ok: false, error: 'Malformed JSON' };
  }
  if (forbidden) return { ok: false, error: `Forbidden key: ${forbidden}` };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Payload must be a JSON object' };
  }
  return { ok: true, value: parsed };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      result._.push(value);
      continue;
    }
    const key = value.slice(2);
    if (key === 'no-auto-source' || key === 'health' || key === 'status' || key === 'stats' || key === 'help') {
      result[key] = true;
    } else {
      result[key] = argv[index + 1];
      index += 1;
    }
  }
  return result;
}

export function defaultConfigPath() {
  if (process.env.AGENT_ISLAND_DATA_DIR) return join(process.env.AGENT_ISLAND_DATA_DIR, 'config.json');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'agent-island', 'config.json');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'agent-island', 'config.json');
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'agent-island', 'config.json');
}

export function loadRuntimeConfig(options = {}) {
  const configPath = options.config ? resolve(options.config) : defaultConfigPath();
  let persisted = {};
  if (existsSync(configPath)) persisted = JSON.parse(readFileSync(configPath, 'utf8'));
  const token = options.token ?? process.env.AGENT_ISLAND_TOKEN ?? persisted.token;
  const port = Number(options.port ?? process.env.AGENT_ISLAND_PORT ?? persisted.port ?? 47831);
  if (!token) throw new Error(`找不到本机令牌。先启动 Agent Island，或设置 AGENT_ISLAND_TOKEN。配置路径：${configPath}`);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('端口号无效');
  return { token, port, configPath };
}

export function detectWindowsSource() {
  if (process.platform !== 'win32') return undefined;
  const script = `
$names = @('WindowsTerminal.exe','Code.exe','Cursor.exe','zed.exe','idea64.exe','devenv.exe','wezterm-gui.exe','alacritty.exe','Tabby.exe','Hyper.exe')
$currentId = [int]$env:AGENT_ISLAND_SOURCE_PID
for ($i = 0; $i -lt 14 -and $currentId -gt 0; $i++) {
  $item = Get-CimInstance Win32_Process -Filter "ProcessId=$currentId" -ErrorAction SilentlyContinue
  if ($null -eq $item) { break }
  if ($names -contains $item.Name) {
    $gui = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
    $kind = if ($item.Name -eq 'Code.exe') { 'vscode' } elseif ($item.Name -eq 'Cursor.exe') { 'cursor' } elseif ($item.Name -eq 'WindowsTerminal.exe') { 'windows-terminal' } else { 'application' }
    [Console]::WriteLine((@{ kind = $kind; process_id = [int]$item.ProcessId; window_title = $gui.MainWindowTitle } | ConvertTo-Json -Compress))
    exit 0
  }
  $currentId = [int]$item.ParentProcessId
}
exit 2
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    env: { ...process.env, AGENT_ISLAND_SOURCE_PID: String(process.ppid ?? process.pid) },
  });
  if (result.status !== 0 || !result.stdout.trim()) return undefined;
  try {
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  } catch {
    return undefined;
  }
}

export async function sendEvent(event, options = {}) {
  const { token, port } = loadRuntimeConfig(options);
  const response = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `事件服务返回 ${response.status}`);
  return result;
}

export async function sendAdapterEvent(source, payload, options = {}) {
  if (!VALID_ADAPTER_SOURCES.has(source)) {
    throw new Error(`不支持的适配器来源：${String(source)}`);
  }
  const { token, port } = loadRuntimeConfig(options);
  const response = await fetch(`http://127.0.0.1:${port}/v1/adapters/${encodeURIComponent(source)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `适配器服务返回 ${response.status}`);
  return result;
}

export function appendJsonlEvent(filePath, payload) {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const line = `${JSON.stringify(payload)}\n`;
  appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 });
  return { ok: true, filePath: target, bytes: Buffer.byteLength(line) };
}

export async function checkHealth(options = {}) {
  const { token, port } = loadRuntimeConfig(options);
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`健康检查失败：${response.status}`);
  return response.json();
}

export async function fetchSessions(options = {}) {
  const { token, port } = loadRuntimeConfig(options);
  const response = await fetch(`http://127.0.0.1:${port}/v1/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`读取队列失败：${response.status}`);
  return response.json();
}

export async function fetchStats(options = {}) {
  const { token, port } = loadRuntimeConfig(options);
  const response = await fetch(`http://127.0.0.1:${port}/v1/stats`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`读取统计失败：${response.status}`);
  return response.json();
}

function printHelp() {
  console.log(`Agent Island 事件发送器与队列查询 CLI

用法：
  node scripts/island-event.mjs --agent claude-code --session my-session --state running --title "正在处理"
  node scripts/island-event.mjs --agent codex --session my-session --state done --title "任务完成"
  node scripts/island-event.mjs --health
  node scripts/island-event.mjs --status
  node scripts/island-event.mjs --stats

必需：--agent、--session、--state、--title（--health / --status / --stats 除外）
状态：waiting_approval、waiting_input、error、done、running、offline
来源：--pid、--window-title、--deeplink、--project-path；Windows 默认自动寻找父级终端或 IDE
连接：--config、--port、--token（优先使用本机 config.json，不显示令牌）
`);
}

async function main() {
  const args = parseArgs();
  if (args.help) {
    printHelp();
    return;
  }
  if (args.health) {
    console.log(JSON.stringify(await checkHealth(args), null, 2));
    return;
  }
  if (args.status) {
    console.log(JSON.stringify(await fetchSessions(args), null, 2));
    return;
  }
  if (args.stats) {
    console.log(JSON.stringify(await fetchStats(args), null, 2));
    return;
  }
  if (!args.agent || !args.session || !VALID_STATES.has(args.state) || !args.title) {
    printHelp();
    process.exitCode = 2;
    return;
  }

  const automaticSource = args['no-auto-source'] ? undefined : detectWindowsSource();
  const explicitSource = args.pid || args['window-title'] || args.deeplink ? {
    kind: args.deeplink ? 'deeplink' : 'application',
    process_id: args.pid ? Number(args.pid) : undefined,
    window_title: args['window-title'],
    deeplink: args.deeplink,
  } : undefined;
  const source = explicitSource ?? automaticSource;

  const projectPath = args['project-path'] ? resolve(args['project-path']) : undefined;
  const event = {
    event_id: args['event-id'] ?? randomUUID(),
    agent: args.agent,
    session_id: args.session,
    state: args.state,
    occurred_at: args['occurred-at'] ?? new Date().toISOString(),
    title: args.title,
    summary: args.summary,
    project: projectPath || args.project ? {
      name: args.project ?? (projectPath ? basename(projectPath) : undefined),
      path: projectPath,
    } : undefined,
    source,
  };

  console.log(JSON.stringify(await sendEvent(event, args), null, 2));
}

const isEntryPoint = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntryPoint) {
  main().catch((error) => {
    console.error(`发送失败：${error.message}`);
    process.exitCode = 1;
  });
}
