import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfigToDatabaseMigration as migrate } from '../../../src/storage/migration/configToDatabase.js';
import { InMemoryOperatorConfigStore } from '../../../src/storage/operatorConfig/InMemoryOperatorConfigStore.js';
import { InMemorySigningKeyStore } from '../../../src/storage/signingKeys/InMemorySigningKeyStore.js';
import { InMemoryUserConfigStore } from '../../../src/storage/userConfig/InMemoryUserConfigStore.js';

const userId = '00000000-0000-0000-0000-000000000123';
const yaml = 'version: "1"\nuser:\n  username: ada\n';

function stores(legacyConfigRoot: string, backend: 'filesystem' | 'postgres') {
  return {
    legacyConfigRoot, userId,
    operatorStore: Object.assign(new InMemoryOperatorConfigStore(), { backend }),
    userStore: Object.assign(new InMemoryUserConfigStore(), { backend }),
    signingKeyStore: Object.assign(new InMemorySigningKeyStore(), { backend }),
  };
}

describe('config migration destinations', () => {
  let root: string;
  let files: ReturnType<typeof stores>;
  let db: ReturnType<typeof stores>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'config-destinations-'));
    await mkdir(join(root, 'run'));
    await writeFile(join(root, 'config.yml'), yaml);
    await writeFile(join(root, 'run', 'cookie-signing-secret.bin'), Buffer.alloc(32));
    await writeFile(join(root, 'run', 'oauth-signing-key.json'), JSON.stringify({
      kid: 'legacy', publicKey: {}, privateKey: {},
    }));
    files = stores(root, 'filesystem');
    db = stores(root, 'postgres');
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('imports into empty PostgreSQL stores after a filesystem run and remembers both destinations', async () => {
    await migrate(files);
    expect((await migrate(db)).status).toBe('migrated');
    expect((await db.operatorStore.load()).defaultsConfig.version).toBe('1');
    expect((await db.userStore.load(userId)).userIdentityConfig.username).toBe('ada');
    expect((await db.signingKeyStore.getActive('jwks'))?.kid).toBe('legacy');
    expect(await db.signingKeyStore.getActive('cookie')).not.toBeNull();
    expect((await migrate(files)).status).toBe('skipped-already-migrated');
  });

  it('switches only signing keys without re-reading or rewriting completed config', async () => {
    await migrate({ ...db, signingKeyStore: files.signingKeyStore });
    const operator = jest.spyOn(db.operatorStore, 'save');
    const user = jest.spyOn(db.userStore, 'save');
    await writeFile(join(root, 'config.yml'), 'invalid: [');
    const preview = await migrate({ ...db, dryRun: true });
    expect(preview).toMatchObject({ status: 'preview', configMigrated: false, jwksMigrated: true });
    expect(await db.signingKeyStore.getActive('jwks')).toBeNull();
    expect(await migrate(db)).toMatchObject({
      status: 'migrated', configMigrated: false, jwksMigrated: true, cookieSecretMigrated: true,
    });
    expect((await db.signingKeyStore.getActive('jwks'))?.kid).toBe('legacy');
    expect(await db.signingKeyStore.getActive('cookie')).not.toBeNull();
    expect(operator).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
  });

  it('tracks operator and user config independently without replaying keys', async () => {
    await migrate(files);
    const rotate = jest.spyOn(files.signingKeyStore, 'rotate');
    const user = jest.spyOn(files.userStore, 'save');
    await migrate({ ...files, operatorStore: db.operatorStore });
    expect((await db.operatorStore.load()).defaultsConfig.version).toBe('1');
    expect(user).not.toHaveBeenCalled();
    const operator = jest.spyOn(db.operatorStore, 'save');
    await migrate({ ...db, signingKeyStore: files.signingKeyStore });
    expect((await db.userStore.load(userId)).userIdentityConfig.username).toBe('ada');
    expect(operator).not.toHaveBeenCalled();
    expect(rotate).not.toHaveBeenCalled();
  });

  it('skips a completed destination without touching its stores or marker', async () => {
    const { markerPath } = await migrate(db);
    const original = await readFile(markerPath, 'utf8');
    const keys = jest.spyOn(db.signingKeyStore, 'getActive');
    const user = jest.spyOn(db.userStore, 'save');
    const operator = jest.spyOn(db.operatorStore, 'save');
    expect((await migrate(db)).status).toBe('skipped-already-migrated');
    expect(keys).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
    expect(operator).not.toHaveBeenCalled();
    expect(await readFile(markerPath, 'utf8')).toBe(original);
  });

  it('preserves the original database owner across an intervening filesystem migration', async () => {
    const { markerPath } = await migrate(db);
    await writeFile(markerPath, JSON.stringify({ version: 1, migratedAt: 1, fromConfig: true }));
    const otherUser = '00000000-0000-0000-0000-000000000456';
    expect((await migrate({ ...db, userId: otherUser })).status).toBe('skipped-already-migrated');
    expect((await migrate(files)).status).toBe('migrated');
    expect((await migrate({ ...db, userId: otherUser })).status).toBe('skipped-already-migrated');
    expect((await db.userStore.load(otherUser)).updatedAt).toBe(0);
    expect((await db.userStore.load(userId)).userIdentityConfig.username).toBe('ada');
  });

  it('allows a separate user import after extending an unscoped marker with only the new operator', async () => {
    const { markerPath } = await migrate(files);
    await writeFile(markerPath, JSON.stringify({ version: 1, migratedAt: 1, fromConfig: true }));
    await migrate({ ...files, operatorStore: db.operatorStore });
    await migrate(db);
    expect((await db.userStore.load(userId)).userIdentityConfig.username).toBe('ada');
  });

  it('resolves unscoped version 1 markers against the actual destination contents', async () => {
    const { markerPath } = await migrate(files);
    await writeFile(markerPath, JSON.stringify({
      version: 1, migratedAt: 1, fromConfig: true, fromJwks: true, fromCookieSecret: true,
    }));
    await writeFile(join(root, 'config.yml'), yaml.replace('ada', 'grace'));
    expect((await migrate(files)).status).toBe('skipped-already-migrated');
    expect((await files.userStore.load(userId)).userIdentityConfig.username).toBe('ada');
    expect((await migrate(db)).status).toBe('migrated');
    expect((await db.userStore.load(userId)).userIdentityConfig.username).toBe('grace');
    expect((await migrate(files)).status).toBe('skipped-already-migrated');
  });
});
