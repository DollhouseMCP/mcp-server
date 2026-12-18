import { sql } from 'drizzle-orm';
import type { ImportDates } from './IStorageLayer.js';

/** Used only on exclusive inserts. The database clock is the final upper bound. */
export function importDateColumns(dates?: ImportDates) {
  if (!dates) return {};
  const bounded = (value: Date) => sql`LEAST(${value.toISOString()}::timestamptz, NOW())`;
  return { createdAt: bounded(dates.created), updatedAt: bounded(dates.modified) };
}
