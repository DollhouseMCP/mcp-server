import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { LogQueryCursor } from '../../../logging/types.js';
import { decodeConsoleCursor, encodeConsoleCursor } from '../../platform/ConsoleCursor.js';
import type { ConsoleLogEntry, ConsoleLogFilters } from './MeLogsModule.js';

// The retained log queues are process-local. Their cursors expire with them.
// Bind the actor and filters without putting them in the client-visible token.
const signingKey = randomBytes(32);

function signature(payload: string, filters: ConsoleLogFilters): string {
  return createHmac('sha256', signingKey).update(JSON.stringify([filters, payload])).digest('base64url');
}

export function signLogCursor(entry: ConsoleLogEntry, direction: LogQueryCursor['direction'], filters: ConsoleLogFilters): string {
  const payload = encodeConsoleCursor({ timestamp: entry.ts, id: entry.id, direction });
  return payload + '.' + signature(payload, filters);
}

export function readLogCursor(token: string, filters: ConsoleLogFilters): LogQueryCursor | undefined {
  if (token.length > 512) return undefined;
  const parts = token.split('.');
  if (parts.length !== 2) return undefined;
  const [payload, mac] = parts;
  const expected = Buffer.from(signature(payload, filters));
  const supplied = Buffer.from(mac);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;

  const key = decodeConsoleCursor(payload);
  if (typeof key?.timestamp !== 'string' || typeof key.id !== 'string') return undefined;
  if (key.direction !== 'older' && key.direction !== 'newer') return undefined;
  return { timestamp: key.timestamp, id: key.id, direction: key.direction };
}
