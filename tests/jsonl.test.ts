import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlLineBuffer, JsonlWatcherAdapter } from '../electron/adapters/jsonl';
import { AdapterObservability } from '../electron/adapters/observability';
import type { AgentEvent } from '../shared/types';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');

function nativeLine(id: string, state = 'running'): string {
  return JSON.stringify({ event_id: id, agent: 'log-agent', session_id: 'sess', state, occurred_at: '2026-12-22T10:00:00Z', title: `event ${id}` });
}

describe('JsonlLineBuffer', () => {
  it('buffers partial lines across chunks', () => {
    const buffer = new JsonlLineBuffer();
    expect(buffer.push(Buffer.from('{"a":'))).toEqual([]);
    expect(buffer.pendingBytes).toBe(5);
    expect(buffer.push(Buffer.from('1}\n{"b":2}\n{"c"'))).toEqual(['{"a":1}', '{"b":2}']);
    expect(buffer.push(Buffer.from(':3}\r\n'))).toEqual(['{"c":3}']);
  });

  it('handles multibyte characters split across chunks', () => {
    const buffer = new JsonlLineBuffer();
    const bytes = Buffer.from('{"t":"灵动岛"}\n');
    expect(buffer.push(bytes.subarray(0, 7))).toEqual([]);
    expect(buffer.push(bytes.subarray(7))).toEqual(['{"t":"灵动岛"}']);
  });

  it('drops overlong lines and resynchronizes at the next newline', () => {
    const buffer = new JsonlLineBuffer(16);
    expect(buffer.push(Buffer.from('x'.repeat(40)))).toEqual([]);
    expect(buffer.pendingBytes).toBe(0);
    expect(buffer.push(Buffer.from('tail\nok\n'))).toEqual(['ok']);
    expect(buffer.droppedOverlong).toBe(1);
  });
});

describe('JsonlWatcherAdapter', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-island-jsonl-'));
    file = join(dir, 'events.jsonl');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setup(source?: 'generic' | 'claude-code') {
    const events: AgentEvent[] = [];
    const rejected: string[] = [];
    const observability = new AdapterObservability();
    const watcher = new JsonlWatcherAdapter({
      filePath: file,
      source,
      observability,
      pollIntervalMs: 60_000,
      now: () => NOW,
      onEvent: (event) => events.push(event),
      onRejected: (outcome) => rejected.push(outcome.result.ok ? '' : outcome.result.error),
    });
    return { events, rejected, observability, watcher };
  }

  it('reads incrementally and only new bytes', async () => {
    writeFileSync(file, `${nativeLine('a')}\n`);
    const { events, watcher } = setup();
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['a']);
    await watcher.poll();
    expect(events).toHaveLength(1);
    appendFileSync(file, `${nativeLine('b', 'done')}\n`);
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['a', 'b']);
    watcher.stop();
  });

  it('waits for a partial trailing line to complete', async () => {
    const line = nativeLine('partial');
    writeFileSync(file, line.slice(0, 20));
    const { events, watcher } = setup();
    await watcher.poll();
    expect(events).toHaveLength(0);
    appendFileSync(file, `${line.slice(20)}\n`);
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['partial']);
  });

  it('isolates malformed JSON and invalid events while continuing', async () => {
    writeFileSync(file, [
      nativeLine('ok1'),
      '{not json',
      JSON.stringify({ event_id: 'bad', agent: 'x', session_id: 's', state: 'nope', occurred_at: '2026-12-22T10:00:00Z', title: 't' }),
      '{"__proto__": {"polluted": true}}',
      '',
      nativeLine('ok2'),
      '',
    ].join('\n'));
    const { events, rejected, observability, watcher } = setup();
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['ok1', 'ok2']);
    expect(rejected).toHaveLength(3);
    expect(observability.snapshot()).toMatchObject({ jsonlLinesRead: 5, jsonlMalformedLines: 2, rejectedEvents: 3 });
  });

  it('restarts from the beginning after truncation', async () => {
    writeFileSync(file, `${nativeLine('a')}\n${nativeLine('b')}\n`);
    const { events, observability, watcher } = setup();
    await watcher.poll();
    writeFileSync(file, `${nativeLine('c')}\n`);
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['a', 'b', 'c']);
    expect(observability.snapshot().jsonlTruncations).toBe(1);
  });

  it('follows rotation when the file is renamed and recreated', async () => {
    writeFileSync(file, `${nativeLine('a')}\n${nativeLine('b')}\n`);
    const { events, observability, watcher } = setup();
    await watcher.poll();
    renameSync(file, join(dir, 'events.jsonl.1'));
    writeFileSync(file, `${nativeLine('rotated-1')}\n${nativeLine('rotated-2')}\n${nativeLine('rotated-3')}\n`);
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['a', 'b', 'rotated-1', 'rotated-2', 'rotated-3']);
    expect(observability.snapshot().jsonlRotations).toBe(1);
  });

  it('tolerates a missing file and reads it once created', async () => {
    const { events, watcher } = setup();
    await watcher.poll();
    expect(events).toHaveLength(0);
    writeFileSync(file, `${nativeLine('late')}\n`);
    await watcher.poll();
    expect(events.map((e) => e.eventId)).toEqual(['late']);
  });

  it('maps vendor payloads using the configured source and counts ignored events', async () => {
    writeFileSync(file, [
      JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'c1', tool_use_id: 'tu1' }),
      JSON.stringify({ hook_event_name: 'UnknownHook', session_id: 'c1' }),
      JSON.stringify({ hook_event_name: 'Stop', session_id: 'c1' }),
      '',
    ].join('\n'));
    const { events, observability, watcher } = setup('claude-code');
    await watcher.poll();
    expect(events.map((e) => e.state)).toEqual(['waiting_approval', 'done']);
    expect(observability.snapshot().ignoredEvents).toBe(1);
  });

  it('isolates consumer errors and supports tail mode via start/stop', async () => {
    writeFileSync(file, `${nativeLine('old')}\n`);
    const observability = new AdapterObservability();
    let calls = 0;
    const watcher = new JsonlWatcherAdapter({
      filePath: file,
      fromEnd: true,
      pollIntervalMs: 20,
      observability,
      onEvent: () => {
        calls += 1;
        throw new Error('consumer failure');
      },
    });
    await watcher.start();
    await watcher.start();
    appendFileSync(file, `${nativeLine('new')}\n`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await watcher.poll();
    watcher.stop();
    expect(calls).toBe(1);
  });
});
