import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AntigravityConversationTracker,
  classifyGrokBotNotification,
  CodexTurnTracker,
  createDisabledWin11ObserverStats,
  DoubaoLogTracker,
  GrokBotNotificationTracker,
  isAntigravityMainConversation,
  parseDoubaoAgentFinishedLine,
  parseWin11ObserverEnv,
  WorkBuddySessionTracker,
} from '../shared/observers';
import { formatAgentName, formatNotificationContent } from '../shared/view';
import type { AgentEvent, SessionRecord } from '../shared/types';
import {
  DoubaoLogFileReader,
  ReadOnlySqliteClient,
  Win11AgentObserver,
} from '../electron/observers/win11-observer';
import { MainNotificationDispatcher } from '../electron/core/notifier';
import { NotificationBridge } from '../electron/adapters/notifications';
import { SessionStore } from '../electron/core/store';
import { startEventServer } from '../electron/core/server';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-island-v050-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => {
    exec(sql: string): void;
    close(): void;
  };
}

function createSqliteDb(filePath: string, setupSql: string): void {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite') as NodeSqliteModule;
  const db = new DatabaseSync(filePath);
  try {
    db.exec(setupSql);
  } finally {
    db.close();
  }
}

describe('v0.5.0 agent names and graceful completion notifications', () => {
  it('formats grok-bot, antigravity, and existing desktop agent names', () => {
    expect(formatAgentName('grok-bot')).toBe('Grok Bot');
    expect(formatAgentName('antigravity')).toBe('Antigravity');
    expect(formatAgentName('doubao-work')).toBe('豆包工作');
    expect(formatAgentName('codex')).toBe('Codex');
    expect(formatAgentName('workbuddy')).toBe('WorkBuddy');
  });

  it('formats graceful completion notification copy without leaking generic placeholders', () => {
    const genericDone = formatNotificationContent({
      agent: 'grok-bot',
      state: 'done',
      title: '一轮对话已完成',
    });
    expect(genericDone).toEqual({
      title: 'Grok Bot 做完了',
      body: 'Grok Bot 有一个任务做完了，得空的话可以去看一下',
    });

    const namedDone = formatNotificationContent({
      agent: 'codex',
      state: 'done',
      title: '重构只读观察器测试',
    });
    expect(namedDone).toEqual({
      title: 'Codex 做完了',
      body: 'Codex 有一个任务做完了（重构只读观察器测试），得空的话可以去看一下',
    });

    const approval = formatNotificationContent({
      agent: 'grok-bot',
      state: 'waiting_approval',
      title: '有操作等待审批',
      summary: 'Grok Bot 有操作需要你确认',
    });
    expect(approval).toEqual({
      title: 'Grok Bot · 等待审批',
      body: 'Grok Bot 有操作需要你确认',
    });
  });

  it('uses graceful completion copy in both MainNotificationDispatcher and NotificationBridge', async () => {
    const session: SessionRecord = {
      eventId: 'ev-done-1',
      agent: 'doubao-work',
      sessionId: 'doubao-work-win-c1-1',
      state: 'done',
      occurredAt: '2026-12-24T04:00:00.000Z',
      title: '一轮对话已完成',
      receivedAt: 1000,
      updatedAt: 1000,
      dismissed: false,
    };

    const show = vi.fn();
    const dispatcher = new MainNotificationDispatcher({
      getAttentionMode: () => 'all',
      native: { isSupported: () => true, show },
    });
    await dispatcher.notify({ ok: true, status: 'accepted', changed: true, session });
    expect(show).toHaveBeenCalledWith(session, {
      title: '豆包工作 做完了',
      body: '豆包工作 有一个任务做完了，得空的话可以去看一下',
    });

    const bridge = new NotificationBridge({ platform: 'win32', dryRun: true });
    const bridgeRes = await bridge.dispatch({
      status: 'accepted',
      changed: true,
      session,
      attentionMode: 'all',
    });
    expect(bridgeRes.dispatched).toBe(true);
    expect(bridgeRes.command?.env.AGENT_ISLAND_NOTIFY_TITLE).toBe('豆包工作 做完了');
    expect(bridgeRes.command?.env.AGENT_ISLAND_NOTIFY_BODY).toBe('豆包工作 有一个任务做完了，得空的话可以去看一下');
  });
});

describe('parseWin11ObserverEnv', () => {
  it('enables by default on win32 and respects explicit overrides', () => {
    expect(parseWin11ObserverEnv({}, 'win32')).toEqual({ enabled: true, pollIntervalMs: 1500 });
    expect(parseWin11ObserverEnv({}, 'linux')).toEqual({ enabled: false, pollIntervalMs: 1500 });
    expect(parseWin11ObserverEnv({ AGENT_ISLAND_WIN11_OBSERVER: '0' }, 'win32').enabled).toBe(false);
    expect(parseWin11ObserverEnv({ AGENT_ISLAND_WIN11_OBSERVER: '1', AGENT_ISLAND_WIN11_POLL_MS: '2000' }, 'linux')).toEqual({
      enabled: true,
      pollIntervalMs: 2000,
    });
    expect(parseWin11ObserverEnv({ AGENT_ISLAND_WIN11_POLL_MS: '100' }, 'win32').pollIntervalMs).toBe(500);
  });
});

describe('1. CodexTurnTracker', () => {
  it('suppresses historical completed turns at baseline and emits subsequent transitions', () => {
    const tracker = new CodexTurnTracker();
    const base = tracker.poll([
      { id: 't1', threadId: 'th1', status: 'completed', completedAt: 1700000000000 },
      { id: 't2', threadId: 'th1', status: 'inProgress', startedAt: 1700000001000 },
    ], 1000);
    expect(base).toEqual([]);
    expect(tracker.isInitialized).toBe(true);

    // t2 transitions inProgress -> completed; t3 starts inProgress; t4 fails
    const second = tracker.poll([
      { id: 't1', threadId: 'th1', status: 'completed', completedAt: 1700000000000 },
      { id: 't2', threadId: 'th1', status: 'completed', completedAt: 1700000005000 },
      { id: 't3', threadId: 'th2', status: 'inProgress', startedAt: 1700000006000 },
      { id: 't4', threadId: 'th3', status: 'failed', completedAt: 1700000007000 },
    ], 2000);

    expect(second.map((e) => [e.sessionId, e.state])).toEqual([
      ['codex-win-th1-t2', 'done'],
      ['codex-win-th2-t3', 'running'],
      ['codex-win-th3-t4', 'error'],
    ]);

    // Repeat poll with same rows emits nothing
    expect(tracker.poll([
      { id: 't1', threadId: 'th1', status: 'completed', completedAt: 1700000000000 },
      { id: 't2', threadId: 'th1', status: 'completed', completedAt: 1700000005000 },
      { id: 't3', threadId: 'th2', status: 'inProgress', startedAt: 1700000006000 },
      { id: 't4', threadId: 'th3', status: 'failed', completedAt: 1700000007000 },
    ], 3000)).toEqual([]);

    // t3 interrupted -> error
    const third = tracker.poll([
      { id: 't3', threadId: 'th2', status: 'interrupted', completedAt: 1700000009000 },
    ], 4000);
    expect(third).toHaveLength(1);
    expect(third[0]).toMatchObject({ agent: 'codex', sessionId: 'codex-win-th2-t3', state: 'error' });
  });
});

describe('2. WorkBuddySessionTracker', () => {
  it('suppresses baseline history and tracks active -> completed / error transitions', () => {
    const tracker = new WorkBuddySessionTracker();
    expect(tracker.poll([
      { id: 's-old', status: 'completed' },
      { id: 's-run', status: 'active' },
      { id: 's-arch', status: 'archived' },
    ], 1000)).toEqual([]);

    const events = tracker.poll([
      { id: 's-old', status: 'completed' },
      { id: 's-run', status: 'completed' },
      { id: 's-new', status: 'active' },
      { id: 's-err', status: 'error' },
      { id: 's-term', status: 'terminated' },
    ], 2000);

    expect(events.map((e) => [e.sessionId, e.state])).toEqual([
      ['workbuddy-win-s-run', 'done'],
      ['workbuddy-win-s-new', 'running'],
      ['workbuddy-win-s-err', 'error'],
    ]);
  });
});

describe('3. AntigravityConversationTracker', () => {
  it('filters out sub-conversations (nesting_depth > 0 or non-empty parent) and requires running -> idle transition with killed=0', () => {
    expect(isAntigravityMainConversation({ nestingDepth: 0, parentConversationId: null })).toBe(true);
    expect(isAntigravityMainConversation({ nestingDepth: 1, parentConversationId: null })).toBe(false);
    expect(isAntigravityMainConversation({ nestingDepth: 0, parentConversationId: 'parent-1' })).toBe(false);

    const tracker = new AntigravityConversationTracker();
    expect(tracker.poll([
      { id: 'main-idle', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 0, nestingDepth: 0 },
      { id: 'main-busy', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, killed: 0, nestingDepth: 0 },
      { id: 'main-kill', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, killed: 0, nestingDepth: 0 },
      { id: 'sub-1', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, killed: 0, nestingDepth: 1, parentConversationId: 'main-busy' },
    ], 1000)).toEqual([]);

    const events = tracker.poll([
      { id: 'main-idle', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 0, nestingDepth: 0 },
      { id: 'main-busy', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 0, nestingDepth: 0 },
      { id: 'main-kill', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 1, nestingDepth: 0 },
      { id: 'sub-1', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 0, nestingDepth: 1, parentConversationId: 'main-busy' },
      { id: 'main-new', status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 1, killed: 0, nestingDepth: 0 },
    ], 2000);

    // Only main-busy -> done and main-new (notFullyIdle=1) -> running; sub-1 and killed main-kill ignored!
    expect(events.map((e) => [e.sessionId, e.state])).toEqual([
      ['antigravity-win-main-busy', 'done'],
      ['antigravity-win-main-new', 'running'],
    ]);
  });
});

describe('4. DoubaoLogTracker & DoubaoLogFileReader', () => {
  it('parses ws main_agent dispatched agent-finished lines and ignores http-api history loads', () => {
    const validKv = '2026-12-24 11:20:01 ["agent-finished"] command=6004 agent_type=main_agent source=ws stage=emit status=dispatched conversation_id=conv_abc123';
    const validJson = '2026-12-24 11:20:02 ["agent-finished"] {"agent_type":"main_agent","source":"ws","status":"dispatched","conversation_id":"conv_xyz"}';
    const httpHistory = '2026-12-24 11:20:03 ["agent-finished"] agent_type=main_agent source=http-api status=dispatched conversation_id=conv_old';
    const subAgent = '2026-12-24 11:20:04 ["agent-finished"] agent_type=sub_agent source=ws status=dispatched conversation_id=conv_sub';

    expect(parseDoubaoAgentFinishedLine(validKv)).toEqual({ conversationId: 'conv_abc123' });
    expect(parseDoubaoAgentFinishedLine(validJson)).toEqual({ conversationId: 'conv_xyz' });
    expect(parseDoubaoAgentFinishedLine(httpHistory)).toBeNull();
    expect(parseDoubaoAgentFinishedLine(subAgent)).toBeNull();

    const tracker = new DoubaoLogTracker({ dedupWindowMs: 3000 });
    const first = tracker.processLines([validKv, validKv, validJson, httpHistory], 10_000);
    // Duplicate conv_abc123 within 3s is deduplicated; conv_xyz is isolated and emitted
    expect(first.map((e) => [e.agent, e.sessionId, e.state])).toEqual([
      ['doubao-work', 'doubao-work-win-conv_abc123-1', 'done'],
      ['doubao-work', 'doubao-work-win-conv_xyz-1', 'done'],
    ]);

    // After dedup window expires, next turn in conv_abc123 increments turnSeq so it notifies again
    const later = tracker.processLines([validKv], 15_000);
    expect(later).toHaveLength(1);
    expect(later[0].sessionId).toBe('doubao-work-win-conv_abc123-2');
  });

  it('starts from EOF on baseline, tails partial lines, and follows daily log rotation', () => {
    const dir = createTempDir();
    const day1 = join(dir, 'saman_frontend_2026-12-24.log');
    writeFileSync(day1, 'OLD ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=hist\n', 'utf8');

    const reader = new DoubaoLogFileReader();
    const baseline = reader.pollNewLines(dir);
    expect(baseline).toEqual({ available: true, lines: [] });

    // Append partial line, then finish it
    appendFileSync(day1, '2026-12-24 ["agent-finished"] agent_type=main_agent ', 'utf8');
    expect(reader.pollNewLines(dir).lines).toEqual([]);
    appendFileSync(day1, 'source=ws status=dispatched conversation_id=live1\n', 'utf8');
    const tailed = reader.pollNewLines(dir);
    expect(tailed.lines).toEqual(['2026-12-24 ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=live1']);

    // Daily rotation: new file appears
    const day2 = join(dir, 'saman_frontend_2026-12-25.log');
    writeFileSync(day2, '2026-12-25 ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=day2\n', 'utf8');
    const rotated = reader.pollNewLines(dir);
    expect(rotated.lines).toEqual(['2026-12-25 ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=day2']);
  });
});

describe('5. GrokBotNotificationTracker', () => {
  it('classifies approval vs done, enforces baseline watermark, and NEVER leaks private chat payload', () => {
    expect(classifyGrokBotNotification('<toast><text>请求批准：执行本机脚本</text></toast>')).toBe('waiting_approval');
    expect(classifyGrokBotNotification('<toast><text>机密私人对话内容 ABC-999</text></toast>')).toBe('done');
    expect(classifyGrokBotNotification('<toast><text>已连接</text></toast>')).toBe('ignore');

    const tracker = new GrokBotNotificationTracker();
    const base = tracker.poll([
      { id: 100, type: 'toast', arrivalTime: 134110000000000000, payloadText: '<toast><text>历史消息</text></toast>' },
    ], 1000);
    expect(base).toEqual([]);

    const secretText = 'SUPER_SECRET_PRIVATE_MESSAGE_DO_NOT_LEAK';
    const next = tracker.poll([
      { id: 100, type: 'toast', arrivalTime: 134110000000000000, payloadText: '<toast><text>历史消息</text></toast>' },
      { id: 101, type: 'toast', arrivalTime: 134110000100000000, payloadText: `<toast><text>${secretText}</text></toast>` },
      { id: 102, type: 'toastCondensed', arrivalTime: 134110000200000000, payloadText: '<toast><text>等待审批：运行只读检查</text></toast>' },
      { id: 103, type: 'badge', arrivalTime: 134110000300000000, payloadText: '<badge value="1"/>' },
    ], 2000);

    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ agent: 'grok-bot', state: 'done', title: '一轮对话已完成' });
    expect(next[1]).toMatchObject({ agent: 'grok-bot', state: 'waiting_approval', title: '有操作等待审批' });
    expect(JSON.stringify(next)).not.toContain(secretText);
  });
});

describe('Win11AgentObserver end-to-end with real SQLite + log files + /v1/stats', () => {
  it('observes all 5 local sources read-only, suppresses startup history, and exposes /v1/stats win11_observer', async () => {
    const dir = createTempDir();
    const codexDb = join(dir, 'thread_history_1.sqlite');
    const wbDb = join(dir, 'workbuddy.db');
    const agDb = join(dir, 'conversation_summaries.db');
    const wpnDb = join(dir, 'wpndatabase.db');
    const doubaoDir = join(dir, 'doubao-logs');
    const doubaoLog = join(doubaoDir, 'saman_frontend_2026-12-24.log');

    createSqliteDb(codexDb, `
      CREATE TABLE thread_turns (id TEXT, thread_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER);
      INSERT INTO thread_turns VALUES ('turn-old', 'th-1', 'completed', 1700000000000, 1700000001000);
      INSERT INTO thread_turns VALUES ('turn-live', 'th-2', 'inProgress', 1700000002000, NULL);
    `);
    createSqliteDb(wbDb, `
      CREATE TABLE sessions (id TEXT, status TEXT, updated_at INTEGER);
      INSERT INTO sessions VALUES ('wb-old', 'completed', 1700000000000);
      INSERT INTO sessions VALUES ('wb-live', 'active', 1700000002000);
    `);
    createSqliteDb(agDb, `
      CREATE TABLE conversation_summaries (id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, nesting_depth INTEGER, parent_conversation_id TEXT, updated_at INTEGER);
      INSERT INTO conversation_summaries VALUES ('ag-main', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 0, NULL, 1700000002000);
      INSERT INTO conversation_summaries VALUES ('ag-sub', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 1, 'ag-main', 1700000002000);
    `);
    createSqliteDb(wpnDb, `
      CREATE TABLE NotificationHandler (RecordId INTEGER PRIMARY KEY, PrimaryId TEXT);
      CREATE TABLE Notification (Id INTEGER PRIMARY KEY, HandlerId INTEGER, Type TEXT, ArrivalTime INTEGER, Payload BLOB);
      INSERT INTO NotificationHandler VALUES (1, 'electron.app.Grok Bot');
      INSERT INTO Notification VALUES (50, 1, 'toast', 134110000000000000, '<toast><text>旧通知</text></toast>');
    `);
    const fs = await import('node:fs');
    fs.mkdirSync(doubaoDir, { recursive: true });
    writeFileSync(doubaoLog, 'OLD ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=old\n', 'utf8');

    const emitted: AgentEvent[] = [];
    const observer = new Win11AgentObserver({
      paths: {
        codexDbPath: codexDb,
        workbuddyDbPath: wbDb,
        antigravityDbPath: agDb,
        doubaoLogDir: doubaoDir,
        wpnDbPath: wpnDb,
      },
      onEvent: (event) => emitted.push(event),
    });

    // Baseline poll: zero events emitted, all 5 sources available & initialized
    await observer.pollOnce();
    expect(emitted).toEqual([]);
    const baseStats = observer.getStats();
    expect(baseStats.sqliteBackend).toBe('node:sqlite');
    expect(baseStats.sources.codex.initialized).toBe(true);
    expect(baseStats.sources.workbuddy.initialized).toBe(true);
    expect(baseStats.sources.antigravity.initialized).toBe(true);
    expect(baseStats.sources['doubao-work'].initialized).toBe(true);
    expect(baseStats.sources['grok-bot'].initialized).toBe(true);

    // Mutate all 5 sources to simulate completions
    createSqliteDb(codexDb, `UPDATE thread_turns SET status = 'completed', completed_at = 1700000010000 WHERE id = 'turn-live';`);
    createSqliteDb(wbDb, `UPDATE sessions SET status = 'completed', updated_at = 1700000010000 WHERE id = 'wb-live';`);
    createSqliteDb(agDb, `
      UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE id = 'ag-main';
      UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE id = 'ag-sub';
    `);
    createSqliteDb(wpnDb, `INSERT INTO Notification VALUES (51, 1, 'toast', 134110000500000000, '<toast><text>PRIVATE_BODY_NEVER_EXPOSE</text></toast>');`);
    appendFileSync(doubaoLog, 'LIVE ["agent-finished"] agent_type=main_agent source=ws status=dispatched conversation_id=live_conv\n', 'utf8');

    await observer.pollOnce();
    expect(emitted.map((e) => [e.agent, e.state]).sort()).toEqual([
      ['antigravity', 'done'],
      ['codex', 'done'],
      ['doubao-work', 'done'],
      ['grok-bot', 'done'],
      ['workbuddy', 'done'],
    ]);
    expect(JSON.stringify(emitted)).not.toContain('PRIVATE_BODY_NEVER_EXPOSE');

    // Verify /v1/stats exposes win11_observer
    const store = new SessionStore();
    const server = startEventServer({
      config: { version: 1, port: 0, token: 'test-token' },
      store,
      getWin11ObserverStats: () => observer.getStats(),
    });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/v1/stats`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.win11_observer).toMatchObject({
        enabled: true,
        totalPolls: 2,
        totalEventsEmitted: 5,
      });
      expect(body.win11_observer.sources.codex.eventsEmitted).toBe(1);
      expect(body.win11_observer.sources['grok-bot'].eventsEmitted).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('gracefully skips missing files and supports python sqlite3 fallback', async () => {
    const dir = createTempDir();
    const missingObserver = new Win11AgentObserver({
      paths: {
        codexDbPath: join(dir, 'missing-codex.sqlite'),
        workbuddyDbPath: join(dir, 'missing-wb.db'),
        antigravityDbPath: join(dir, 'missing-ag.db'),
        doubaoLogDir: join(dir, 'missing-doubao'),
        wpnDbPath: join(dir, 'missing-wpn.db'),
      },
      onEvent: () => {},
    });
    await missingObserver.pollOnce();
    const stats = missingObserver.getStats();
    expect(stats.totalEventsEmitted).toBe(0);
    expect(stats.sources.codex.available).toBe(false);
    expect(stats.sources.codex.errors).toBe(0);

    // Verify Python fallback backend directly against a real SQLite file
    const sampleDb = join(dir, 'py-fallback.sqlite');
    createSqliteDb(sampleDb, `CREATE TABLE items (id TEXT, status TEXT); INSERT INTO items VALUES ('x1', 'completed');`);
    const pyClient = new ReadOnlySqliteClient({ preferPython: true });
    const rows = await pyClient.query(sampleDb, 'SELECT id, status FROM items');
    expect(rows).toEqual([{ id: 'x1', status: 'completed' }]);
    expect(pyClient.backend).toBe('python');
    expect(createDisabledWin11ObserverStats().enabled).toBe(false);
  });
});
