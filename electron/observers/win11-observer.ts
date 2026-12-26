import { execFile } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentEvent } from '../../shared/types';
import { JsonlLineBuffer } from '../adapters/jsonl';
import {
  AntigravityConversationTracker,
  CodexTurnTracker,
  createEmptyObserverSourceStats,
  DoubaoLogTracker,
  GrokBotNotificationTracker,
  OBSERVED_AGENTS,
  WorkBuddySessionTracker,
} from '../../shared/observers';
import type {
  AntigravityConversationRow,
  CodexTurnRow,
  GrokBotNotificationRow,
  ObservedAgent,
  ObserverSourceStats,
  SqliteBackendKind,
  Win11ObserverStats,
  WorkBuddySessionRow,
} from '../../shared/observers';

const execFileAsync = promisify(execFile);

export interface Win11ObserverPaths {
  codexDbPath: string;
  workbuddyDbPath: string;
  antigravityDbPath: string;
  doubaoLogDir: string;
  wpnDbPath: string;
}

export function resolveDefaultWin11ObserverPaths(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
): Win11ObserverPaths {
  const localAppData = env.LOCALAPPDATA?.trim() || join(homeDir, 'AppData', 'Local');
  return {
    codexDbPath: join(homeDir, '.codex', 'thread_history_1.sqlite'),
    workbuddyDbPath: join(homeDir, '.workbuddy', 'workbuddy.db'),
    antigravityDbPath: join(homeDir, '.gemini', 'antigravity', 'conversation_summaries.db'),
    doubaoLogDir: join(localAppData, 'DoubaoWork', 'User Data', 'sdk_storage', 'log'),
    wpnDbPath: join(localAppData, 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db'),
  };
}

export type SqliteRow = Record<string, unknown>;

export interface ReadOnlySqliteOptions {
  allowSnapshotFallback?: boolean;
}

export interface SqliteQueryClient {
  readonly backend: SqliteBackendKind;
  query(dbPath: string, sql: string, options?: ReadOnlySqliteOptions): Promise<SqliteRow[] | null>;
}

interface NodeSqliteDatabase {
  prepare(sql: string): { all(...params: unknown[]): SqliteRow[] };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean; open?: boolean; readBigInts?: boolean }) => NodeSqliteDatabase;
}

const PYTHON_SQLITE_QUERY_SCRIPT = [
  'import json, sqlite3, sys, urllib.request',
  'db_path, sql = sys.argv[1], sys.argv[2]',
  'uri = "file:" + urllib.request.pathname2url(db_path) + "?mode=ro"',
  'conn = sqlite3.connect(uri, uri=True, timeout=1.0)',
  'conn.row_factory = sqlite3.Row',
  'try:',
  '    cur = conn.execute(sql)',
  '    rows = []',
  '    for r in cur.fetchall():',
  '        item = {}',
  '        for k in r.keys():',
  '            v = r[k]',
  '            if isinstance(v, bytes):',
  '                v = v.decode("utf-8", errors="replace")',
  '            item[k] = v',
  '        rows.append(item)',
  '    sys.stdout.write(json.dumps(rows, ensure_ascii=False))',
  'finally:',
  '    conn.close()',
].join('\n');

function isSqliteBusyOrLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|EBUSY|EPERM|EACCES|SQLITE_CANTOPEN/i.test(message);
}

function tryLoadNodeSqlite(): NodeSqliteModule | null {
  try {
    const req = typeof require === 'function' ? require : createRequire(__filename);
    const modName = 'node:sqlite';
    const loaded = req(modName) as Partial<NodeSqliteModule>;
    if (loaded && typeof loaded.DatabaseSync === 'function') {
      return loaded as NodeSqliteModule;
    }
    return null;
  } catch {
    return null;
  }
}

export function discoverPythonCandidates(
  customPath?: string,
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
): string[] {
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(customPath.trim());
  if (env.AGENT_ISLAND_PYTHON?.trim()) candidates.push(env.AGENT_ISLAND_PYTHON.trim());
  const codexPython = join(
    homeDir,
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
    'dependencies',
    'python',
    'python.exe',
  );
  if (existsSync(codexPython)) candidates.push(codexPython);
  candidates.push('python', 'python3', 'py');
  return Array.from(new Set(candidates));
}

export class ReadOnlySqliteClient implements SqliteQueryClient {
  private readonly nodeSqlite: NodeSqliteModule | null;
  private pythonPath: string | null = null;
  private pythonPromise: Promise<string | null> | null = null;
  private readonly pythonCandidates: string[];

  constructor(options: { preferPython?: boolean; pythonPath?: string; homeDir?: string } = {}) {
    this.nodeSqlite = options.preferPython ? null : tryLoadNodeSqlite();
    this.pythonCandidates = discoverPythonCandidates(options.pythonPath, process.env, options.homeDir);
  }

  get backend(): SqliteBackendKind {
    if (this.nodeSqlite) return 'node:sqlite';
    if (this.pythonPath) return 'python';
    return 'none';
  }

  private resolvePython(): Promise<string | null> {
    if (this.pythonPromise) return this.pythonPromise;
    this.pythonPromise = (async () => {
      for (const candidate of this.pythonCandidates) {
        try {
          await execFileAsync(candidate, ['-c', 'import sqlite3'], {
            shell: false,
            windowsHide: true,
            timeout: 3000,
          });
          this.pythonPath = candidate;
          return candidate;
        } catch {
          // Try next candidate
        }
      }
      return null;
    })();
    return this.pythonPromise;
  }

  private queryWithNodeSqlite(dbPath: string, sql: string): SqliteRow[] {
    if (!this.nodeSqlite) throw new Error('node:sqlite unavailable');
    const db = new this.nodeSqlite.DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    try {
      const rawRows = db.prepare(sql).all();
      return rawRows.map((row) => {
        const normalized: SqliteRow = {};
        for (const [key, value] of Object.entries(row)) {
          if (value instanceof Uint8Array) {
            normalized[key] = Buffer.from(value).toString('utf8');
          } else if (typeof value === 'bigint') {
            normalized[key] = Number(value);
          } else {
            normalized[key] = value;
          }
        }
        return normalized;
      });
    } finally {
      db.close();
    }
  }

  private async queryWithPython(dbPath: string, sql: string): Promise<SqliteRow[]> {
    const py = await this.resolvePython();
    if (!py) throw new Error('No Python sqlite3 runtime available');
    const { stdout } = await execFileAsync(py, ['-c', PYTHON_SQLITE_QUERY_SCRIPT, dbPath, sql], {
      shell: false,
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout || '[]');
    return Array.isArray(parsed) ? (parsed as SqliteRow[]) : [];
  }

  private async executeRaw(dbPath: string, sql: string): Promise<SqliteRow[]> {
    if (this.nodeSqlite) {
      return this.queryWithNodeSqlite(dbPath, sql);
    }
    return this.queryWithPython(dbPath, sql);
  }

  private async queryViaSnapshot(dbPath: string, sql: string): Promise<SqliteRow[] | null> {
    const snapshotDir = mkdtempSync(join(tmpdir(), 'agent-island-ro-'));
    try {
      const targetDb = join(snapshotDir, basename(dbPath));
      copyFileSync(dbPath, targetDb);
      for (const suffix of ['-wal', '-shm']) {
        const companion = `${dbPath}${suffix}`;
        if (existsSync(companion)) {
          try {
            copyFileSync(companion, `${targetDb}${suffix}`);
          } catch {
            // Optional WAL/SHM companion
          }
        }
      }
      return await this.executeRaw(targetDb, sql);
    } catch (error) {
      if (isSqliteBusyOrLockError(error)) return null;
      throw error;
    } finally {
      try {
        rmSync(snapshotDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  async query(dbPath: string, sql: string, options: ReadOnlySqliteOptions = {}): Promise<SqliteRow[] | null> {
    if (!existsSync(dbPath)) return null;
    try {
      return await this.executeRaw(dbPath, sql);
    } catch (error) {
      if (isSqliteBusyOrLockError(error)) {
        if (options.allowSnapshotFallback) {
          return this.queryViaSnapshot(dbPath, sql);
        }
        return null;
      }
      throw error;
    }
  }
}

// ============================================================================
// Incremental Read-Only File Tailer for Doubao Work (saman_frontend_*.log)
// ============================================================================

const DOUBAO_LOG_NAME_RE = /^saman_frontend_.*\.log$/i;
const MAX_DOUBAO_READ_BYTES = 2 * 1024 * 1024;
const MAX_DOUBAO_LINE_BYTES = 256 * 1024;

export class DoubaoLogFileReader {
  private activeFile: string | null = null;
  private offset = 0;
  private readonly lineBuffer = new JsonlLineBuffer(MAX_DOUBAO_LINE_BYTES);
  private initialized = false;

  get isInitialized(): boolean {
    return this.initialized;
  }

  get currentFile(): string | null {
    return this.activeFile;
  }

  private findLatestLogFile(logDir: string): string | null {
    if (!existsSync(logDir)) return null;
    const entries = readdirSync(logDir).filter((name) => DOUBAO_LOG_NAME_RE.test(name));
    if (entries.length === 0) return null;

    const withStats = entries
      .map((name) => {
        const fullPath = join(logDir, name);
        try {
          const stat = statSync(fullPath);
          return stat.isFile() ? { name, fullPath, mtimeMs: stat.mtimeMs, size: stat.size } : null;
        } catch {
          return null;
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    if (withStats.length === 0) return null;
    withStats.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
    return withStats[0].fullPath;
  }

  pollNewLines(logDir: string): { available: boolean; lines: string[] } {
    const latestFile = this.findLatestLogFile(logDir);
    if (!latestFile) {
      return { available: false, lines: [] };
    }

    let stat;
    try {
      stat = statSync(latestFile);
    } catch {
      return { available: false, lines: [] };
    }

    if (!this.initialized) {
      // Baseline watermark: start from current EOF so historical logs are never replayed.
      this.activeFile = latestFile;
      this.offset = stat.size;
      this.lineBuffer.reset();
      this.initialized = true;
      return { available: true, lines: [] };
    }

    if (latestFile !== this.activeFile) {
      // Daily log rotation detected: follow the new file from offset 0.
      this.activeFile = latestFile;
      this.offset = 0;
      this.lineBuffer.reset();
    } else if (stat.size < this.offset) {
      // File truncated or replaced.
      this.offset = 0;
      this.lineBuffer.reset();
    }

    if (stat.size <= this.offset) {
      return { available: true, lines: [] };
    }

    const bytesToRead = Math.min(stat.size - this.offset, MAX_DOUBAO_READ_BYTES);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let bytesRead = 0;
    let fd: number;
    try {
      fd = openSync(latestFile, 'r');
    } catch {
      return { available: false, lines: [] };
    }
    try {
      bytesRead = readSync(fd, buffer, 0, bytesToRead, this.offset);
    } finally {
      closeSync(fd);
    }

    this.offset += bytesRead;
    const lines = this.lineBuffer.push(buffer.subarray(0, bytesRead)).filter((line) => line.length > 0);
    return {
      available: true,
      lines,
    };
  }
}

// ============================================================================
// Unified Win11AgentObserver
// ============================================================================

export interface Win11AgentObserverOptions {
  paths?: Partial<Win11ObserverPaths>;
  pollIntervalMs?: number;
  sqliteClient?: SqliteQueryClient;
  onEvent: (event: AgentEvent) => void;
  now?: () => number;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return '';
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pickColumn(columns: ReadonlySet<string>, candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (columns.has(candidate)) return candidate;
  }
  return null;
}

export class Win11AgentObserver {
  private readonly paths: Win11ObserverPaths;
  private readonly pollIntervalMs: number;
  private readonly sqlite: SqliteQueryClient;
  private readonly onEvent: (event: AgentEvent) => void;
  private readonly now: () => number;

  private readonly codexTracker = new CodexTurnTracker();
  private readonly workbuddyTracker = new WorkBuddySessionTracker();
  private readonly antigravityTracker = new AntigravityConversationTracker();
  private readonly doubaoReader = new DoubaoLogFileReader();
  private readonly doubaoTracker = new DoubaoLogTracker();
  private readonly grokTracker = new GrokBotNotificationTracker();

  private readonly tableColumnsCache = new Map<string, Set<string>>();
  private readonly sourceStats: Record<ObservedAgent, ObserverSourceStats> = {
    codex: createEmptyObserverSourceStats('codex'),
    workbuddy: createEmptyObserverSourceStats('workbuddy'),
    antigravity: createEmptyObserverSourceStats('antigravity'),
    'doubao-work': createEmptyObserverSourceStats('doubao-work'),
    'grok-bot': createEmptyObserverSourceStats('grok-bot'),
  };

  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private running = false;
  private stopped = false;
  private totalPolls = 0;
  private totalEventsEmitted = 0;

  constructor(options: Win11AgentObserverOptions) {
    const defaults = resolveDefaultWin11ObserverPaths();
    this.paths = {
      codexDbPath: options.paths?.codexDbPath ?? defaults.codexDbPath,
      workbuddyDbPath: options.paths?.workbuddyDbPath ?? defaults.workbuddyDbPath,
      antigravityDbPath: options.paths?.antigravityDbPath ?? defaults.antigravityDbPath,
      doubaoLogDir: options.paths?.doubaoLogDir ?? defaults.doubaoLogDir,
      wpnDbPath: options.paths?.wpnDbPath ?? defaults.wpnDbPath,
    };
    this.pollIntervalMs = Math.max(500, Math.min(10_000, Math.round(options.pollIntervalMs ?? 1500)));
    this.sqlite = options.sqliteClient ?? new ReadOnlySqliteClient();
    this.onEvent = options.onEvent;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.stopped = false;
    this.running = true;
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStats(): Win11ObserverStats {
    const sources = {} as Record<ObservedAgent, ObserverSourceStats>;
    for (const agent of OBSERVED_AGENTS) {
      sources[agent] = { ...this.sourceStats[agent] };
    }
    return {
      enabled: true,
      running: this.running,
      pollIntervalMs: this.pollIntervalMs,
      sqliteBackend: this.sqlite.backend,
      totalPolls: this.totalPolls,
      totalEventsEmitted: this.totalEventsEmitted,
      sources,
    };
  }

  private async getTableColumns(dbPath: string, tableName: string, options?: ReadOnlySqliteOptions): Promise<Set<string> | null> {
    const cacheKey = `${dbPath}::${tableName}`;
    const cached = this.tableColumnsCache.get(cacheKey);
    if (cached) return cached;
    const rows = await this.sqlite.query(dbPath, `PRAGMA table_info(${tableName})`, options);
    if (!rows || rows.length === 0) return null;
    const cols = new Set(rows.map((r) => asString(r.name)).filter(Boolean));
    if (cols.size > 0) this.tableColumnsCache.set(cacheKey, cols);
    return cols;
  }

  private emitEvents(agent: ObservedAgent, events: readonly AgentEvent[], now: number): void {
    if (this.stopped) return;
    const stat = this.sourceStats[agent];
    for (const event of events) {
      if (this.stopped) return;
      try {
        this.onEvent(event);
        stat.eventsEmitted += 1;
        stat.lastEventAt = now;
        this.totalEventsEmitted += 1;
      } catch (error) {
        stat.errors += 1;
        stat.lastError = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
      }
    }
  }

  private async pollCodex(now: number): Promise<void> {
    const stat = this.sourceStats.codex;
    stat.polls += 1;
    stat.lastPollAt = now;

    if (!existsSync(this.paths.codexDbPath)) {
      stat.available = false;
      return;
    }

    const cols = await this.getTableColumns(this.paths.codexDbPath, 'thread_turns');
    if (!cols || !cols.has('status')) {
      stat.available = false;
      return;
    }

    const idCol = pickColumn(cols, ['id', 'turn_id']) ?? 'rowid';
    const threadCol = pickColumn(cols, ['thread_id', 'conversation_id']);
    const startedCol = pickColumn(cols, ['started_at', 'created_at']);
    const completedCol = pickColumn(cols, ['completed_at', 'finished_at']);
    const updatedCol = pickColumn(cols, ['updated_at', 'completed_at', 'started_at']);

    const selectCols = [
      `${idCol} AS turn_id`,
      threadCol ? `${threadCol} AS thread_id` : `'default' AS thread_id`,
      'status',
      startedCol ? `${startedCol} AS started_at` : 'NULL AS started_at',
      completedCol ? `${completedCol} AS completed_at` : 'NULL AS completed_at',
      updatedCol ? `${updatedCol} AS updated_at` : 'NULL AS updated_at',
    ];
    const orderExpr = updatedCol ? `${updatedCol} DESC` : 'rowid DESC';
    const rows = await this.sqlite.query(
      this.paths.codexDbPath,
      `SELECT ${selectCols.join(', ')} FROM thread_turns ORDER BY ${orderExpr} LIMIT 200`,
    );
    if (!rows) return;

    stat.available = true;
    const mapped: CodexTurnRow[] = rows.map((row) => ({
      id: asString(row.turn_id),
      threadId: asString(row.thread_id) || 'default',
      status: asString(row.status),
      startedAt: (row.started_at as number | string | null | undefined) ?? null,
      completedAt: (row.completed_at as number | string | null | undefined) ?? null,
      updatedAt: (row.updated_at as number | string | null | undefined) ?? null,
    }));

    const events = this.codexTracker.poll(mapped, now);
    stat.initialized = this.codexTracker.isInitialized;
    this.emitEvents('codex', events, now);
  }

  private async pollWorkBuddy(now: number): Promise<void> {
    const stat = this.sourceStats.workbuddy;
    stat.polls += 1;
    stat.lastPollAt = now;

    if (!existsSync(this.paths.workbuddyDbPath)) {
      stat.available = false;
      return;
    }

    const cols = await this.getTableColumns(this.paths.workbuddyDbPath, 'sessions');
    if (!cols || !cols.has('status')) {
      stat.available = false;
      return;
    }

    const idCol = pickColumn(cols, ['id', 'session_id']) ?? 'rowid';
    const updatedCol = pickColumn(cols, ['updated_at', 'modified_at', 'created_at']);
    const selectCols = [
      `${idCol} AS session_id`,
      'status',
      updatedCol ? `${updatedCol} AS updated_at` : 'NULL AS updated_at',
    ];
    const orderExpr = updatedCol ? `${updatedCol} DESC` : 'rowid DESC';
    const rows = await this.sqlite.query(
      this.paths.workbuddyDbPath,
      `SELECT ${selectCols.join(', ')} FROM sessions ORDER BY ${orderExpr} LIMIT 200`,
    );
    if (!rows) return;

    stat.available = true;
    const mapped: WorkBuddySessionRow[] = rows.map((row) => ({
      id: asString(row.session_id),
      status: asString(row.status),
      updatedAt: (row.updated_at as number | string | null | undefined) ?? null,
    }));

    const events = this.workbuddyTracker.poll(mapped, now);
    stat.initialized = this.workbuddyTracker.isInitialized;
    this.emitEvents('workbuddy', events, now);
  }

  private async pollAntigravity(now: number): Promise<void> {
    const stat = this.sourceStats.antigravity;
    stat.polls += 1;
    stat.lastPollAt = now;

    if (!existsSync(this.paths.antigravityDbPath)) {
      stat.available = false;
      return;
    }

    const cols = await this.getTableColumns(this.paths.antigravityDbPath, 'conversation_summaries');
    if (!cols || !cols.has('status')) {
      stat.available = false;
      return;
    }

    const idCol = pickColumn(cols, ['id', 'conversation_id']) ?? 'rowid';
    const updatedCol = pickColumn(cols, ['updated_at', 'last_modified_at', 'created_at']);
    const selectCols = [
      `${idCol} AS conv_id`,
      'status',
      cols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
      cols.has('killed') ? 'killed' : '0 AS killed',
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
      cols.has('parent_conversation_id') ? 'parent_conversation_id' : 'NULL AS parent_conversation_id',
      updatedCol ? `${updatedCol} AS updated_at` : 'NULL AS updated_at',
    ];
    const orderExpr = updatedCol ? `${updatedCol} DESC` : 'rowid DESC';
    const rows = await this.sqlite.query(
      this.paths.antigravityDbPath,
      `SELECT ${selectCols.join(', ')} FROM conversation_summaries ORDER BY ${orderExpr} LIMIT 200`,
    );
    if (!rows) return;

    stat.available = true;
    const mapped: AntigravityConversationRow[] = rows.map((row) => ({
      id: asString(row.conv_id),
      status: asString(row.status),
      notFullyIdle: asNullableNumber(row.not_fully_idle),
      killed: asNullableNumber(row.killed),
      nestingDepth: asNullableNumber(row.nesting_depth),
      parentConversationId: row.parent_conversation_id ? asString(row.parent_conversation_id) : null,
      updatedAt: (row.updated_at as number | string | null | undefined) ?? null,
    }));

    const events = this.antigravityTracker.poll(mapped, now);
    stat.initialized = this.antigravityTracker.isInitialized;
    this.emitEvents('antigravity', events, now);
  }

  private pollDoubao(now: number): void {
    const stat = this.sourceStats['doubao-work'];
    stat.polls += 1;
    stat.lastPollAt = now;

    const readResult = this.doubaoReader.pollNewLines(this.paths.doubaoLogDir);
    stat.available = readResult.available;
    stat.initialized = this.doubaoReader.isInitialized;
    if (!readResult.available || readResult.lines.length === 0) return;

    const events = this.doubaoTracker.processLines(readResult.lines, now);
    this.emitEvents('doubao-work', events, now);
  }

  private async pollGrokBot(now: number): Promise<void> {
    const stat = this.sourceStats['grok-bot'];
    stat.polls += 1;
    stat.lastPollAt = now;

    if (!existsSync(this.paths.wpnDbPath)) {
      stat.available = false;
      return;
    }

    const sql = [
      'SELECT n.Id AS id, n.Type AS type, n.ArrivalTime AS arrival_time, CAST(n.Payload AS TEXT) AS payload_text',
      'FROM Notification n',
      'INNER JOIN NotificationHandler h ON n.HandlerId = h.RecordId',
      "WHERE h.PrimaryId = 'electron.app.Grok Bot' OR h.PrimaryId LIKE '%Grok Bot%'",
      'ORDER BY n.Id DESC',
      'LIMIT 100',
    ].join(' ');

    const rows = await this.sqlite.query(this.paths.wpnDbPath, sql, { allowSnapshotFallback: true });
    if (!rows) return;

    stat.available = true;
    const mapped: GrokBotNotificationRow[] = rows.map((row) => ({
      id: asNullableNumber(row.id) ?? 0,
      type: row.type ? asString(row.type) : null,
      arrivalTime: asNullableNumber(row.arrival_time),
      payloadText: row.payload_text ? asString(row.payload_text) : null,
    }));

    const events = this.grokTracker.poll(mapped, now);
    stat.initialized = this.grokTracker.isInitialized;
    this.emitEvents('grok-bot', events, now);
  }

  private async runIsolated(agent: ObservedAgent, fn: () => Promise<void> | void): Promise<void> {
    try {
      await fn();
    } catch (error) {
      const stat = this.sourceStats[agent];
      stat.errors += 1;
      stat.lastError = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
    }
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const now = this.now();
    this.totalPolls += 1;
    try {
      await Promise.all([
        this.runIsolated('codex', () => this.pollCodex(now)),
        this.runIsolated('workbuddy', () => this.pollWorkBuddy(now)),
        this.runIsolated('antigravity', () => this.pollAntigravity(now)),
        this.runIsolated('doubao-work', () => this.pollDoubao(now)),
        this.runIsolated('grok-bot', () => this.pollGrokBot(now)),
      ]);
    } finally {
      this.polling = false;
    }
  }
}
