import { open, stat } from 'node:fs/promises';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { mapAdapterPayload } from '../../shared/adapters';
import type { AdapterMapResult, AdapterSource } from '../../shared/adapters';
import { safeJsonParse } from '../../shared/protocol';
import type { AgentEvent } from '../../shared/types';
import type { AdapterObservability } from './observability';

export const MAX_JSONL_LINE_BYTES = 64 * 1024;

export interface JsonlLineOutcome {
  line: number;
  result: AdapterMapResult | { ok: false; source: string; error: string; issues: [] };
}

/**
 * Splits a byte stream into complete UTF-8 lines, keeping a partial trailing
 * line in a buffer across reads. Overlong lines are dropped (and the rest of
 * that line skipped) so a hostile writer cannot grow memory without bound.
 */
export class JsonlLineBuffer {
  private pending = Buffer.alloc(0);
  private skippingOverlong = false;
  droppedOverlong = 0;

  constructor(private readonly maxLineBytes = MAX_JSONL_LINE_BYTES) {}

  get pendingBytes(): number {
    return this.pending.length;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
    this.skippingOverlong = false;
  }

  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let data = chunk;
    if (this.skippingOverlong) {
      const newline = data.indexOf(0x0a);
      if (newline === -1) return lines;
      this.skippingOverlong = false;
      data = data.subarray(newline + 1);
    }
    this.pending = this.pending.length === 0 ? Buffer.from(data) : Buffer.concat([this.pending, data]);

    let newline = this.pending.indexOf(0x0a);
    while (newline !== -1) {
      const raw = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      if (raw.length > this.maxLineBytes) this.droppedOverlong += 1;
      else lines.push(stripTrailingCr(raw).toString('utf8'));
      newline = this.pending.indexOf(0x0a);
    }

    if (this.pending.length > this.maxLineBytes) {
      this.droppedOverlong += 1;
      this.pending = Buffer.alloc(0);
      this.skippingOverlong = true;
    } else if (this.pending.length === 0) {
      this.pending = Buffer.alloc(0);
    } else if (this.pending.buffer.byteLength > this.pending.length * 4 && this.pending.buffer.byteLength > 4096) {
      this.pending = Buffer.from(this.pending);
    }
    return lines;
  }
}

function stripTrailingCr(buffer: Buffer): Buffer {
  return buffer.length > 0 && buffer[buffer.length - 1] === 0x0d ? buffer.subarray(0, buffer.length - 1) : buffer;
}

export interface JsonlWatcherOptions {
  filePath: string;
  source?: AdapterSource;
  /** Receives every fully mapped and validated event. Errors thrown here are isolated. */
  onEvent: (event: AgentEvent, context: { source: AdapterSource; line: number }) => void;
  onRejected?: (outcome: JsonlLineOutcome) => void;
  observability?: AdapterObservability;
  pollIntervalMs?: number;
  /** Start at end of file (tail) instead of reading existing history. */
  fromEnd?: boolean;
  now?: () => number;
}

/**
 * Incrementally tails a local .jsonl event stream.
 *
 * - Reads only bytes appended since the last poll.
 * - Detects truncation (size < offset) and rotation (inode change or file
 *   recreated) and restarts from the beginning of the new file.
 * - Buffers partial lines and isolates malformed JSON / invalid events.
 */
export class JsonlWatcherAdapter {
  private offset = 0;
  private inode: number | null = null;
  private readonly buffer = new JsonlLineBuffer();
  private timer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private polling: Promise<void> | null = null;
  private rescanRequested = false;
  private started = false;
  private lineCounter = 0;
  private initialized = false;

  constructor(private readonly options: JsonlWatcherOptions) {}

  get position(): number {
    return this.offset;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.poll();
    if (!this.started) return;
    const interval = this.options.pollIntervalMs ?? 1000;
    this.timer = setInterval(() => void this.poll(), interval);
    this.timer.unref?.();
    try {
      // Watch the directory so rotation (rename + recreate) is noticed promptly.
      this.watcher = watch(dirname(this.options.filePath), (_event, filename) => {
        if (!filename || filename === basename(this.options.filePath)) void this.poll();
      });
      this.watcher.on('error', () => undefined);
    } catch {
      // Directory watching is best-effort; polling still works.
    }
  }

  stop(): void {
    this.started = false;
    this.rescanRequested = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }

  /** Reads newly appended content once. Serialized so concurrent polls never interleave. */
  poll(): Promise<void> {
    if (this.polling) {
      this.rescanRequested = true;
      return this.polling;
    }
    this.polling = (async () => {
      do {
        this.rescanRequested = false;
        await this.readNew().catch(() => undefined);
      } while (this.rescanRequested);
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async readNew(): Promise<void> {
    let info;
    try {
      info = await stat(this.options.filePath);
    } catch {
      return; // File not created yet or temporarily missing during rotation.
    }
    if (!info.isFile()) return;
    const metrics = this.options.observability;

    if (!this.initialized) {
      this.initialized = true;
      this.inode = info.ino;
      if (this.options.fromEnd) {
        this.offset = info.size;
        return;
      }
    } else if (this.inode !== null && info.ino !== this.inode) {
      metrics?.increment('jsonlRotations');
      this.resetToStart(info.ino);
    } else if (info.size < this.offset) {
      metrics?.increment('jsonlTruncations');
      this.resetToStart(info.ino);
    }

    if (info.size === this.offset) return;

    const handle = await open(this.options.filePath, 'r');
    try {
      while (true) {
        const length = Math.min(256 * 1024, Number.MAX_SAFE_INTEGER);
        const chunk = Buffer.alloc(length);
        const { bytesRead } = await handle.read(chunk, 0, length, this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;
        const lines = this.buffer.push(chunk.subarray(0, bytesRead));
        for (const line of lines) this.handleLine(line);
        if (bytesRead < length) break;
      }
    } finally {
      await handle.close();
    }
  }

  private resetToStart(inode: number): void {
    this.offset = 0;
    this.inode = inode;
    this.buffer.reset();
  }

  private handleLine(line: string): void {
    const trimmed = line.replace(/^\uFEFF/, '').trim();
    if (trimmed.length === 0) return;
    this.lineCounter += 1;
    const lineNumber = this.lineCounter;
    const metrics = this.options.observability;
    metrics?.increment('jsonlLinesRead');
    const source = this.options.source ?? 'generic';

    const parsed = safeJsonParse(trimmed);
    if (!parsed.ok) {
      metrics?.increment('jsonlMalformedLines');
      metrics?.increment('rejectedEvents');
      this.reject({ line: lineNumber, result: { ok: false, source, error: parsed.error, issues: [] } });
      return;
    }

    let result: AdapterMapResult;
    try {
      result = mapAdapterPayload(source, parsed.value, { now: this.options.now?.() });
    } catch (error) {
      result = {
        ok: false,
        source,
        error: error instanceof Error ? error.message : 'Adapter mapping failed',
        issues: [],
      };
    }

    if (!result.ok) {
      metrics?.increment('rejectedEvents');
      this.reject({ line: lineNumber, result });
      return;
    }
    if (result.status === 'ignored') {
      metrics?.increment('ignoredEvents');
      return;
    }
    try {
      this.options.onEvent(result.event, { source: result.source, line: lineNumber });
    } catch {
      // A failing consumer must not stop the watcher.
    }
  }

  private reject(outcome: JsonlLineOutcome): void {
    try {
      this.options.onRejected?.(outcome);
    } catch {
      // Ignore consumer errors.
    }
  }
}
