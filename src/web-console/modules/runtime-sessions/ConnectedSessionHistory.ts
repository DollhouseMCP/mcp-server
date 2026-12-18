import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withSystemContext } from '../../../database/admin.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';

/** Includes disconnected/expired presence and persisted MCP state. Console logins
 * use a separate table and must not make a new account look onboarded. */
export function connectedSessionHistory(db: DatabaseInstance): (userId: string) => Promise<boolean> {
  return async userId => {
    assertUuid(userId, 'userId');
    const rows = await withSystemContext(db, tx => tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM runtime_session_presence WHERE user_id = ${userId}::uuid)
          OR EXISTS (SELECT 1 FROM sessions WHERE user_id = ${userId}::uuid) AS connected
    `)) as Array<{ connected: boolean }>;
    if (typeof rows[0]?.connected !== 'boolean') throw new Error('Connection history unavailable');
    return rows[0].connected;
  };
}
