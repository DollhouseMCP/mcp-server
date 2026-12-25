import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, jest } from '@jest/globals';
import { users } from '../../../src/database/schema/users.js';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import { ElementUnreadableError } from '../../../src/elements/base/ElementReadError.js';
import {
  AeadSecretEncryptionService, ConsolePortfolioSyncExecutor, ConsolePortfolioSyncWorker,
  InMemoryPortfolioElementStore, InMemoryPortfolioSyncJobStore, integrationSecretContext,
} from '../../../src/web-console/index.js';
import { PostgresPortfolioSyncJobStore } from '../../../src/web-console/stores/PostgresPortfolioSyncJobStore.js';
import { assertUserIntegrationProvider } from '../../../src/web-console/stores/IUserIntegrationStore.js';
import { PostgresUserIntegrationStore } from '../../../src/web-console/stores/PostgresUserIntegrationStore.js';
import { closeTestDb, getTestAdminDb } from './test-db-helpers.js';

afterAll(closeTestDb);

it.each(['example', '日本語'])('persists complete failure lines near both job limits for %s', async prefix => {
  const rollback = new Error('Discard the isolated sync fixture');
  await expect(getTestAdminDb().transaction(async tx => {
    const db = tx as unknown as DatabaseInstance;
    const userId = randomUUID();
    await tx.insert(users).values({id: userId, username: 'sync-' + userId});
    const integrationStore = new PostgresUserIntegrationStore(db);
    const secretEncryption = new AeadSecretEncryptionService({keyId: 'test', key: Buffer.alloc(32, 7)});
    const now = new Date();
    const provider = 'github';
    assertUserIntegrationProvider(provider);
    const integration = await integrationStore.connect({
      userId, provider, externalAccountLabel: 'alice', externalInstallationId: null,
      authorizedPermissions: {repository_selection: 'selected', permissions: {contents: 'write'}},
      accessTokenCiphertext: secretEncryption.encrypt(Buffer.from('test'), integrationSecretContext('access_token', userId, provider)),
      refreshTokenCiphertext: null, credentialKeyVersion: 'test', connectedAt: now,
    });
    const portfolioStore = new InMemoryPortfolioElementStore();
    const failures = Array.from({length: 120}, (_, i) => ({
      reference: prefix + i + '.md', error: new ElementUnreadableError('unavailable'),
    }));
    jest.spyOn(portfolioStore, 'listByUser').mockResolvedValue({complete: false, items: [], failures});
    const executor = new ConsolePortfolioSyncExecutor({portfolioStore, integrationStore, secretEncryption,
      fetch: async () => { throw new Error('Unexpected remote call'); }});
    for (const store of [new InMemoryPortfolioSyncJobStore(), new PostgresPortfolioSyncJobStore(db)]) {
      const job = await store.create({userId, integrationId: integration.id, direction: 'push', conflictPolicy: 'fail', createdAt: now});
      const worker = new ConsolePortfolioSyncWorker({store, executor, workerId: 'worker'});
      expect(await worker.runOnce()).toMatchObject({claimed: 1, failed: 1});
      const saved = await store.findById(userId, job.id);
      expect(saved?.status).toBe('failed');
      const result = saved?.resultSummary as {failures: string[]; omitted_failures: number};
      expect(result).toBeTruthy();
      const bytes = Buffer.byteLength(JSON.stringify(result));
      expect(bytes).toBeGreaterThan(3900);
      expect(bytes).toBeLessThanOrEqual(4096);
      expect(result.omitted_failures).toBeGreaterThan(0);
      expect(result.failures).toEqual(failures.slice(0, failures.length - result.omitted_failures)
        .map(item => item.reference + ': Local definition unavailable'));
    }
    throw rollback;
  })).rejects.toBe(rollback);
});
