import { afterAll, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { TOTP, URI } from 'otpauth';
import postgres from 'postgres';

import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { AdminTotpService } from '../../../src/auth/embedded-as/totp/AdminTotpService.js';
import * as schema from '../../../src/database/schema/index.js';
import { AeadSecretEncryptionService } from '../../../src/web-console/security/SecretEncryption.js';
import { PostgresConsoleFactorStore } from '../../../src/web-console/stores/PostgresConsoleFactorStore.js';
import { TEST_DB_ADMIN_URL } from './test-db-helpers.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
const ENROLLED_AT = new Date('2026-12-11T12:00:00.000Z');
const PROVED_AT = new Date('2026-12-11T12:05:00.123Z');

required('PostgresConsoleFactorStore recovery codes', () => {
  const updateParameters: unknown[][] = [];
  const client = postgres(TEST_DB_ADMIN_URL, {
    ssl: false,
    debug: (_connection, query, params) => {
      if (query.startsWith('update "account_factor_backup_codes"')) {
        updateParameters.push([...params]);
      }
    },
  });
  const db = drizzle(client, { schema });
  const factors = new PostgresConsoleFactorStore(db);
  let userId: string;
  let now: Date;
  const service = new AdminTotpService({
    authStorage: new InMemoryAuthStorageLayer(),
    factorStore: factors,
    secretEncryption: new AeadSecretEncryptionService({ keyId: 'test-key', key: Buffer.alloc(32, 7) }),
    now: () => now,
  });

  beforeEach(async () => {
    now = ENROLLED_AT;
    updateParameters.length = 0;
    const [user] = await db.insert(schema.users).values({ username: `totp-${randomUUID()}` }).returning();
    userId = user.id;
  });

  afterEach(async () => {
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });

  afterAll(async () => {
    await client.end();
  });

  async function enroll() {
    const pending = await service.beginEnrollment(userId, 'Admin Console');
    const authenticator = URI.parse(pending.otpauthUri) as TOTP;
    const result = await service.confirmEnrollment(
      userId,
      pending.pendingId,
      authenticator.generate({ timestamp: ENROLLED_AT.getTime() }),
    );
    now = PROVED_AT;
    return { ...result, authenticator };
  }

  async function readUsedAt(recoveryCode: string): Promise<Date | null> {
    const codeHash = createHash('sha256').update(recoveryCode).digest();
    const [row] = await db.select({ usedAt: schema.accountFactorBackupCodes.usedAt })
      .from(schema.accountFactorBackupCodes)
      .where(eq(schema.accountFactorBackupCodes.codeHash, codeHash));
    return row.usedAt;
  }

  function expectEncodedRecoveryUpdate() {
    expect(updateParameters).toHaveLength(1);
    const [params] = updateParameters;
    // used_at, created_at cutoff and enrolled_at cutoff all reach postgres.js
    // as encoded timestamps, including the predicate nested inside EXISTS.
    expect(params.filter(param => param === PROVED_AT.toISOString())).toHaveLength(3);
    expect(params.some(param => param instanceof Date)).toBe(false);
  }

  it('rejects a mistyped six-digit TOTP through the real recovery lookup', async () => {
    const { authenticator, backupCodes } = await enroll();
    const timestamp = PROVED_AT.getTime();
    const wrongCode = ['000000', '111111', '222222', '333333'].find(
      token => authenticator.validate({ token, timestamp, window: 1 }) === null,
    )!;

    await expect(service.prove(userId, wrongCode)).resolves.toEqual({ ok: false });
    expectEncodedRecoveryUpdate();
    await expect(readUsedAt(backupCodes[0])).resolves.toBeNull();
  });

  it('consumes a recovery code atomically when two proofs race', async () => {
    const { backupCodes: [code] } = await enroll();

    const proofs = await Promise.all([service.prove(userId, code), service.prove(userId, code)]);

    expect(proofs).toEqual(expect.arrayContaining([
      { ok: true, method: 'backup', authTime: PROVED_AT },
      { ok: false },
    ]));
    await expect(readUsedAt(code)).resolves.toEqual(PROVED_AT);
  });

  it('consumes a recovery code and disables the factor in the shared recovery path', async () => {
    const { backupCodes: [code] } = await enroll();

    await expect(service.disableWithProof(userId, code))
      .resolves.toEqual({ ok: true, method: 'backup', authTime: PROVED_AT });
    expectEncodedRecoveryUpdate();
    await expect(readUsedAt(code)).resolves.toEqual(PROVED_AT);
    await expect(factors.getTotpStatus(userId)).resolves.toMatchObject({ enrolled: false, disabledAt: PROVED_AT });
  });
});
