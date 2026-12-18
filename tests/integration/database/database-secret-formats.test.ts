import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { eq, ne } from 'drizzle-orm';
import { env } from '../../../src/config/env.js';
import { withSystemContext } from '../../../src/database/admin.js';
import { migrateDatabaseSecrets } from '../../../src/database/databaseSecretMigration.js';
import { auditHmacKeys, authSigningKeys } from '../../../src/database/schema/index.js';
import { AuditHmacKeyResolver, DENY_KEY_ID } from '../../../src/security/auditHmacKey.js';
import { databaseSecrets, requireEnvelope } from '../../../src/security/keys/databaseSecrets.js';
import { DatabaseSecretEnvelope } from '../../../src/security/keys/DatabaseSecretEnvelope.js';
import { EnvVarMasterKeyProvider } from '../../../src/security/keys/EnvVarMasterKeyProvider.js';
import { DatabaseTokenStore } from '../../../src/security/tokenStores/DatabaseTokenStore.js';
import { PostgresSigningKeyStore } from '../../../src/storage/signingKeys/PostgresSigningKeyStore.js';
import {
  closeTestDb, ensureTestUser, getTestAdminDb, getTestDb, isDatabaseAvailable, TEST_DB_ADMIN_URL, TEST_DB_URL,
} from './test-db-helpers.js';

const legacy = { writeFormat: 1 } as const;
const masterBytes = randomBytes(32).toString('base64');
const master = new EnvVarMasterKeyProvider(masterBytes);
const signing = (kid: string) => ({
  kid, kind: 'cookie' as const, payload: { secret: randomBytes(32).toString('base64'), length: 32 },
});
const connections = () => ({ system: getTestAdminDb(), app: getTestDb() });
const keys = () => ({ envelope: requireEnvelope(databaseSecrets()), master });
const digest = (key: Buffer) => createHmac('sha256', key).update('fixture').digest('hex');

async function cleanFixtures() {
  await withSystemContext(getTestAdminDb(), async tx => {
    await tx.delete(authSigningKeys);
    await tx.delete(auditHmacKeys).where(ne(auditHmacKeys.kid, DENY_KEY_ID));
  });
  await new DatabaseTokenStore(getTestDb(), master).deleteToken(await ensureTestUser());
}

async function coldCli(args: string[]) {
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'scripts/migrate-database-secret-formats.ts', ...args], {
      env: {
        ...process.env, DOLLHOUSE_DATABASE_URL: TEST_DB_URL, DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL,
        DOLLHOUSE_DATABASE_SSL: 'disable', DOLLHOUSE_MASTER_ENCRYPTION_KEY: masterBytes,
      },
    });
  expect(stderr).toHaveLength(0);
  expect(stdout.includes(masterBytes)).toBe(false);
  expect(stdout.includes(env.DOLLHOUSE_DB_SECRET_KEK!)).toBe(false);
  return JSON.parse(stdout);
}

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
describePg('PostgreSQL secret migration', () => {
  beforeAll(async () => {
    if (!await isDatabaseAvailable()) throw new Error('PostgreSQL required');
    await cleanFixtures();
  });
  afterEach(cleanFixtures);
  afterAll(closeTestDb);

  it('keeps history, HMACs, owner tokens and timestamps across mixed writes and a cold CLI restart', async () => {
    const { system: db, app } = connections();
    const first = signing('first');
    const old = await new PostgresSigningKeyStore({ db, secrets: legacy }).rotate(first);
    const store = new PostgresSigningKeyStore({ db });
    await store.rotateAndRetirePrior(signing('second'));
    expect((await store.getByKid(first.kid))?.payload).toEqual(first.payload);
    const audit = await new AuditHmacKeyResolver({ database: db, secrets: legacy }).resolve();
    const before = digest(audit.key);
    await withSystemContext(db, tx => tx.update(auditHmacKeys).set({ active: false }).where(eq(auditHmacKeys.kid, audit.keyId)));
    const user = await ensureTestUser();
    await new DatabaseTokenStore(app, master, 1).storeToken(user, 'preserved');
    expect((await coldCli([])).signing).toMatchObject({ v1: 1, v2: 1, updated: 0 });
    const applied = await coldCli(['--apply']);
    expect(applied.signing.updated).toBe(1);
    expect(applied.tokens.updated).toBe(1);
    expect(applied.audit.updated).toBe(1);
    const repeated = await coldCli(['--apply']);
    expect(repeated.signing).toMatchObject({ v1: 0, verified: 2, updated: 0 });
    expect(repeated.audit.v1).toBe(0);
    expect(repeated.tokens).toMatchObject({ v1: 0, verified: 1 });
    const fresh = new PostgresSigningKeyStore({ db });
    expect(await fresh.getByKid(first.kid)).toMatchObject({ payload: first.payload, createdAt: old.createdAt, active: false });
    expect((await fresh.getByKid(first.kid))?.retiredAt).toBeDefined();
    const historical = await new AuditHmacKeyResolver({ database: db }).resolveForKeyId(audit.keyId);
    expect(digest(historical!.key)).toBe(before);
    expect(await new DatabaseTokenStore(app, master).retrieveToken(user)).toBe('preserved');
    const [raw] = await withSystemContext(db, tx => tx.select().from(auditHmacKeys).where(eq(auditHmacKeys.kid, audit.keyId)));
    expect(raw.secret).toMatch(/^v2:/);
    expect(raw.secret.includes(audit.key.toString('base64'))).toBe(false);
  }, 90000);

  it('migrates each signing key once across the 100-row page boundary', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => signing(String(i)));
    await withSystemContext(getTestAdminDb(), tx => tx.insert(authSigningKeys).values(rows));
    const applied = await migrateDatabaseSecrets(connections(), keys());
    expect(applied.signing).toEqual({ v1: 101, v2: 0, updated: 101, verified: 0, conflicts: 0 });
    const inventory = await migrateDatabaseSecrets(connections());
    expect(inventory.signing).toMatchObject({ v1: 0, v2: 101 });
  });

  it('wipes the current master key copy after verifying a v2 token', async () => {
    await new DatabaseTokenStore(getTestDb(), master).storeToken(await ensureTestUser(), 'current');
    const copy = await master.getCurrentKey();
    const result = await migrateDatabaseSecrets(connections(), {
      envelope: keys().envelope,
      master: { getCurrentKey: async () => copy, getKey: version => master.getKey(version) },
    });
    expect(result.tokens.verified).toBe(1);
    expect(copy.key.every(byte => byte === 0)).toBe(true);
  });

  it('resumes a partially committed page without rewriting completed rows', async () => {
    const db = getTestAdminDb();
    const store = new PostgresSigningKeyStore({ db, secrets: legacy });
    await store.rotate(signing('a'));
    await withSystemContext(db, tx => tx.insert(authSigningKeys).values({ kid: 'b', kind: 'cookie', payload: {} }));
    await expect(migrateDatabaseSecrets(connections(), keys())).rejects.toThrow(/material/);
    const [raw] = await withSystemContext(db, tx => tx.select().from(authSigningKeys).where(eq(authSigningKeys.kid, 'a')));
    expect(raw.formatVersion).toBe(2);
    await withSystemContext(db, tx => tx.update(authSigningKeys).set({ payload: signing('b').payload }).where(eq(authSigningKeys.kid, 'b')));
    const resumed = await migrateDatabaseSecrets(connections(), keys());
    expect(resumed.signing).toMatchObject({ updated: 1, verified: 1, conflicts: 0 });
    const [same] = await withSystemContext(db, tx => tx.select().from(authSigningKeys).where(eq(authSigningKeys.kid, 'a')));
    expect(same).toEqual(raw);
  });

  it('retains only one parallel first-use winner and rejects missing KEKs without replacing it', async () => {
    const database = getTestAdminDb();
    const [one, two] = await Promise.all([1, 2].map(() => new AuditHmacKeyResolver({ database }).resolve()));
    expect(one).toEqual(two);
    await expect(new AuditHmacKeyResolver({ database, secrets: legacy }).resolve()).rejects.toThrow(/KEK/);
    await expect(new AuditHmacKeyResolver({ database }).resolve()).resolves.toEqual(one);
    await expect(new AuditHmacKeyResolver({ database }).resolveForKeyId(DENY_KEY_ID)).resolves.toBeNull();
  });

  it('supports retained readers and reseals old KEKs and token versions on a second pass', async () => {
    const { system: db, app } = connections();
    const key = signing('rotate');
    await new PostgresSigningKeyStore({ db }).rotate(key);
    const user = await ensureTestUser();
    await new DatabaseTokenStore(app, master).storeToken(user, 'old');
    const next = { keyId: 'next', key: randomBytes(32) };
    const previous = { keyId: env.DOLLHOUSE_DB_SECRET_KEK_ID!, key: Buffer.from(env.DOLLHOUSE_DB_SECRET_KEK!, 'base64') };
    const envelope = new DatabaseSecretEnvelope(next, [previous]);
    const newMaster = randomBytes(32).toString('base64');
    const rotated = new EnvVarMasterKeyProvider(newMaster, 9, '1=' + masterBytes);
    const fresh = new PostgresSigningKeyStore({ db, secrets: { writeFormat: 2, envelope: new DatabaseSecretEnvelope(next) } });
    await expect(fresh.getActive('cookie')).rejects.toThrow();
    await migrateDatabaseSecrets(connections(), { envelope, master: rotated });
    expect((await fresh.getActive('cookie'))?.payload).toEqual(key.payload);
    expect(await new DatabaseTokenStore(app, new EnvVarMasterKeyProvider(newMaster, 9)).retrieveToken(user)).toBe('old');
    // Restore the suite-wide wrapping key for any retained deny fixture.
    await migrateDatabaseSecrets(connections(), { envelope: new DatabaseSecretEnvelope(previous, [next]), master: rotated });
  });

  it('independently denies both system tables to the app even after blanket grants', async () => {
    const { system: db, app } = connections();
    await new PostgresSigningKeyStore({ db }).rotate(signing('system'));
    await new AuditHmacKeyResolver({ database: db }).resolve();
    expect(await app.select().from(authSigningKeys)).toHaveLength(0);
    expect(await app.select().from(auditHmacKeys)).toHaveLength(0);
    await expect(app.insert(authSigningKeys).values(signing('forbidden'))).rejects.toThrow();
    await expect(app.insert(auditHmacKeys).values({ kid: 'forbidden', secret: 'invalid' })).rejects.toThrow();
  });
});
