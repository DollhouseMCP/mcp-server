import { describe, expect, it } from '@jest/globals';

import { MemoryLogSink } from '../../../../src/logging/sinks/MemoryLogSink.js';
import type { UnifiedLogEntry } from '../../../../src/logging/types.js';
import {
  createMeLogsModule,
  createMemoryConsoleLogSource,
  type ConsoleLogPageDto,
} from '../../../../src/web-console/modules/me-logs/index.js';
import type { ConsoleRequest } from '../../../../src/web-console/index.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';

const TS = '2026-07-06T12:00:00.000Z';

function entry(id: number, overrides: Partial<UnifiedLogEntry> = {}): UnifiedLogEntry {
  return {
    id: `LOG-1234-${id}`, timestamp: TS, level: 'warn', category: 'application',
    source: 'Importer', message: 'Sync complete', userId: USER_ID, sessionId: 'session', correlationId: 'trace',
    ...overrides,
  };
}

function request(query: Record<string, string | string[]>, userId = USER_ID): ConsoleRequest {
  return {
    params: {},
    query,
    body: {},
    headers: {},
    consoleAuthentication: {
      sessionIdHash: Buffer.alloc(32, 7),
      userId,
      authSub: 'github_user-7',
      authzVersion: 1,
      grantedCapabilities: ['console:self'],
      elevation: null,
    },
  } as unknown as ConsoleRequest;
}

function fixture(count: number) {
  const sink = new MemoryLogSink({ appCapacity: 2000, securityCapacity: 20, perfCapacity: 20, telemetryCapacity: 20 });
  for (let i = 1; i <= count; i++) sink.write(entry(i));
  const route = createMeLogsModule({ logSource: createMemoryConsoleLogSource(sink) }).routes[0];
  async function read(query: Record<string, string> = {}) {
    const result = await route.handler(request(query));
    expect(result.status).toBe(200);
    return route.privacyProjector!(result.body) as ConsoleLogPageDto;
  }
  return { sink, read, handler: route.handler };
}

describe('MeLogsModule', () => {
  it('preserves the first page for cursorless clients and caps each request', async () => {
    const { read } = fixture(510);
    const first = await read();
    expect(first.items).toHaveLength(200);
    expect(first.page).toMatchObject({ limit: 200, cursor: null, has_more: true, next_cursor: expect.any(String) });
    expect(first.items[0]).toEqual({
      id: 'LOG-1234-510', ts: TS, level: 'warn', category: 'application',
      source: 'Importer', message: 'Sync complete', session_id: 'session', correlation_id: 'trace',
    });
    expect((await read({ limit: '5000' })).items).toHaveLength(500);
  });

  it('walks filtered history beyond 500 ties without duplicates when newer rows arrive', async () => {
    const { read, sink } = fixture(503);
    const filters = {
      limit: '200', category: 'application', level: 'warn', source: 'PORT', message: 'sync',
      session_id: 'session', correlation_id: 'trace', since: '2026-07-06T11:00:00.000Z', until: '2026-07-06T13:00:00.000Z',
    };
    const excluded: Partial<UnifiedLogEntry>[] = [
      { userId: 'other' }, { category: 'security' }, { level: 'info' }, { source: 'other' },
      { message: 'other' }, { sessionId: 'other' }, { correlationId: 'other' },
      { timestamp: filters.since }, { timestamp: filters.until },
    ];
    excluded.forEach((overrides, i) => sink.write(entry(600 + i, overrides)));
    for (let i = 700; i < 1300; i++) sink.write(entry(i, { message: 'noise' }));

    const first = await read(filters);
    sink.write(entry(1300));
    const second = await read({ ...filters, cursor: first.page.next_cursor! });
    const last = await read({ ...filters, cursor: second.page.next_cursor! });
    expect(second.page.cursor).toBe(first.page.next_cursor);
    expect(last.page).toMatchObject({ next_cursor: null, has_more: false });
    expect([...first.items, ...second.items, ...last.items].map(row => row.id))
      .toEqual(Array.from({ length: 503 }, (_, i) => entry(503 - i).id));
  });

  it('normalizes equivalent time bounds before testing strict ISO endpoints', async () => {
    const { read, handler } = fixture(1);
    expect((await read({ until: '2026-07-06T12:00:00Z' })).items).toEqual([]);
    expect((await read({ since: '2026-07-06T08:00:00-04:00' })).items).toEqual([]);
    expect((await handler(request({ until: 'unknown' }))).status).toBe(400);
  });

  it('follows the live boundary across bursts and timestamp ties', async () => {
    const { read, sink } = fixture(9);
    const first = await read();
    for (let i = 10; i <= 14; i++) sink.write(entry(i));
    const burst = await read({ limit: '3', cursor: first.page.tail_cursor! });
    expect(burst.items.map(row => row.id)).toEqual([12, 11, 10].map(i => entry(i).id));
    expect(burst.page.has_more).toBe(true);
    const rest = await read({ cursor: burst.page.next_cursor! });
    expect(rest.items.map(row => row.id)).toEqual([entry(14).id, entry(13).id]);
    expect(rest.page.next_cursor).toBeNull();
    expect((await read({ cursor: rest.page.tail_cursor! })).items).toEqual([]);
  });

  it('rejects malformed, tampered, repeated and out-of-scope cursors with 400', async () => {
    const { read, handler } = fixture(3);
    const first = await read({ limit: '1' });
    const token = first.page.next_cursor!;
    const invalid = ['', 'not-a-cursor', 'x'.repeat(513), token + '!', 'a' + token.slice(1), [token, token]];
    const requests = invalid.map(cursor => request({ cursor }));
    requests.push(request({ cursor: token, level: 'error' }), request({ cursor: token }, 'other-user'));
    const results = await Promise.all(requests.map(req => handler(req)));
    for (const result of results) expect(result).toMatchObject({ status: 400, body: { code: 'invalid_cursor' } });
  });
});
