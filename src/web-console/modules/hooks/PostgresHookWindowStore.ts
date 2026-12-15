import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withSystemContext } from '../../../database/admin.js';
import type { IRateLimitStore, RateLimitUpdate, RateLimitUpdateOptions } from '../../../auth/embedded-as/storage/IRateLimitStore.js';

/** Row locking avoids CAS retry exhaustion during a legitimate 60-call burst.
 * Only hook namespaces use this adapter; other limiter behavior is unchanged. */
export class PostgresHookWindowStore implements Pick<IRateLimitStore, 'update'> {
  constructor(private readonly db: DatabaseInstance) {}
  async update<TState, TResult = void>(scope: string, key: string,
    compute: (previous: TState | null) => RateLimitUpdate<TState, TResult>,
    options: RateLimitUpdateOptions = {}): Promise<RateLimitUpdate<TState, TResult>> {
    if (!scope.startsWith('hook:') || key.length > 200) throw new Error('Invalid hook quota namespace');
    return withSystemContext(this.db, async tx => {
      await tx.execute(sql`INSERT INTO rate_limit_state (scope, key, state)
        VALUES (${scope}, ${key}, 'null'::jsonb) ON CONFLICT (scope, key) DO NOTHING`);
      const rows = await tx.execute(sql`SELECT state FROM rate_limit_state
        WHERE scope = ${scope} AND key = ${key} FOR UPDATE`) as Array<{ state: TState | null }>;
      if (!rows[0]) throw new Error('Hook quota row unavailable');
      const next = compute(rows[0].state);
      if (next.state === null) await tx.execute(sql`DELETE FROM rate_limit_state WHERE scope = ${scope} AND key = ${key}`);
      else {
        const expiresAt = options.expiresAt === undefined ? null : new Date(options.expiresAt).toISOString();
        await tx.execute(sql`UPDATE rate_limit_state SET state = ${JSON.stringify(next.state)}::jsonb,
          version = version + 1, updated_at = NOW(), expires_at = ${expiresAt}::timestamptz
          WHERE scope = ${scope} AND key = ${key}`);
      }
      return next;
    });
  }
}
