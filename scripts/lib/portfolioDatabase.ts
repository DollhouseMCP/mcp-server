import { createDatabaseConnection, type DatabaseInstance } from '../../src/database/connection.js';
import { isInternalUserId, isInternalUsername } from '../../src/database/internalUsers.js';
import { UserIdentityService } from '../../src/services/UserIdentityService.js';

export const USER_HELP = '--user <subject-or-username> resolves the OAuth subject first (auth_accounts.user_id). ' +
  'An eligible unlinked login can be provisioned as on the server. Detached accounts are refused. ' +
  'Without an OAuth account, it resolves or creates a local username.';

export interface PortfolioDatabase {
  db: DatabaseInstance;
  userId: string;
}

export async function resolvePortfolioUser(
  service: Pick<UserIdentityService, 'resolveUserForSub'>,
  user: string,
): Promise<string> {
  // resolveUserForSub also handles users without an auth account. Keep the
  // reserved-name guard of resolveOrCreateUser for that local fallback.
  if (!user.trim() || isInternalUsername(user)) throw new Error('Missing or reserved --user.');
  const userId = await service.resolveUserForSub(user);
  if (isInternalUserId(userId)) throw new Error('Cannot use an internal account.');
  return userId;
}

export async function withPortfolioDatabase<T>(
  user: string | undefined,
  run: (connection: PortfolioDatabase) => Promise<T>,
): Promise<T> {
  if (!user) throw new Error('Missing --user. ' + USER_HELP);
  const connectionUrl = process.env.DOLLHOUSE_DATABASE_URL;
  if (!connectionUrl) throw new Error('DOLLHOUSE_DATABASE_URL is not set.');
  const ssl = (process.env.DOLLHOUSE_DATABASE_SSL as 'disable' | 'prefer' | 'require') || 'prefer';
  const connection = createDatabaseConnection({ connectionUrl, poolSize: 5, ssl });
  try {
    const service = new UserIdentityService({
      db: connection.db,
      adminConnectionUrl: process.env.DOLLHOUSE_DATABASE_ADMIN_URL,
      appConnectionUrl: connectionUrl,
      ssl,
    });
    const userId = await resolvePortfolioUser(service, user);
    console.log(`OAuth subject first, local username fallback. Resolved user ID: ${userId}`);
    return await run({ db: connection.db, userId });
  } finally {
    await connection.close();
  }
}
