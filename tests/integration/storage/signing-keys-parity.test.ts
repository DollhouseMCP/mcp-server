/**
 * ISigningKeyStore parity tests.
 *
 * Same suite runs against all three implementations (InMemory, Filesystem,
 * Postgres). Postgres backend gated on Docker Postgres reachability via
 * `DOLLHOUSE_REQUIRE_PG_AUTH_TESTS=1`.
 *
 * The central concern is rotation semantics: at most one active key per
 * kind, audit trail of rotated keys preserved, and the partial unique
 * index (Postgres) catches concurrent rotation races.
 *
 * @since Phase 4.5 storage completion — Phase D
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from '@jest/globals';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import os from 'node:os';
import { sql } from 'drizzle-orm';

import {
  InMemorySigningKeyStore,
  FilesystemSigningKeyStore,
  type ISigningKeyStore,
  type SigningKeyWrite,
} from '../../../src/storage/signingKeys/index.js';
import { PostgresSigningKeyStore } from '../../../src/storage/signingKeys/PostgresSigningKeyStore.js';
import { withSystemContext } from '../../../src/database/admin.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable } from '../database/test-db-helpers.js';

let kidCounter = 0;
function freshKid(prefix: string = 'kid'): string {
  kidCounter++;
  return `${prefix}-${Date.now()}-${kidCounter}`;
}

function makeJwksWrite(overrides: Partial<SigningKeyWrite> = {}): SigningKeyWrite {
  return {
    kid: freshKid('jwk'),
    kind: 'jwks',
    payload: {
      kty: 'EC',
      crv: 'P-256',
      alg: 'ES256',
      x: 'test-x-coord',
      y: 'test-y-coord',
      d: 'test-d-private',
    },
    ...overrides,
  };
}

function makeCookieWrite(overrides: Partial<SigningKeyWrite> = {}): SigningKeyWrite {
  return {
    kid: freshKid('cookie'),
    kind: 'cookie',
    payload: {
      secret: randomBytes(32).toString('base64'),
      length: 32,
    },
    ...overrides,
  };
}

function makeInviteWrite(overrides: Partial<SigningKeyWrite> = {}): SigningKeyWrite {
  return {
    kid: freshKid('invite'),
    kind: 'invite',
    payload: {
      secret: randomBytes(32).toString('base64'),
      length: 32,
    },
    ...overrides,
  };
}

function runContractSuite(
  factory: () => Promise<ISigningKeyStore>,
  cleanup: (store: ISigningKeyStore) => Promise<void>,
): void {
  let store: ISigningKeyStore;

  beforeEach(async () => {
    store = await factory();
  });

  afterEach(async () => {
    await cleanup(store);
  });

  describe('getActive() / getByKid() / listByKind()', () => {
    it('getActive returns null when no key of that kind exists', async () => {
      expect(await store.getActive('jwks')).toBeNull();
      expect(await store.getActive('cookie')).toBeNull();
    });

    it('getByKid returns null for unknown kid', async () => {
      expect(await store.getByKid('does-not-exist')).toBeNull();
    });

    it('listByKind returns empty when no keys exist', async () => {
      expect(await store.listByKind('jwks')).toEqual([]);
      expect(await store.listByKind('cookie')).toEqual([]);
    });

    it('after rotate, getActive returns the new key', async () => {
      const write = makeJwksWrite();
      await store.rotate(write);
      const active = await store.getActive('jwks');
      expect(active?.kid).toBe(write.kid);
      expect(active?.active).toBe(true);
      expect(active?.kind).toBe('jwks');
      expect(active?.payload).toEqual(write.payload);
    });

    it('after rotate, getByKid finds the key', async () => {
      const write = makeJwksWrite();
      await store.rotate(write);
      const found = await store.getByKid(write.kid);
      expect(found?.kid).toBe(write.kid);
    });

    it('createdAt is populated on rotate', async () => {
      const write = makeJwksWrite();
      const before = Date.now();
      await store.rotate(write);
      const after = Date.now();
      const found = await store.getByKid(write.kid);
      expect(found?.createdAt).toBeGreaterThanOrEqual(before);
      expect(found?.createdAt).toBeLessThanOrEqual(after + 100);
      expect(found?.rotatedAt).toBeUndefined();
    });
  });

  describe('rotate() semantics', () => {
    it('marks the previous active key inactive when rotating', async () => {
      const oldKey = makeJwksWrite();
      const newKey = makeJwksWrite();
      await store.rotate(oldKey);
      await store.rotate(newKey);

      const oldFound = await store.getByKid(oldKey.kid);
      expect(oldFound?.active).toBe(false);
      expect(oldFound?.rotatedAt).toBeGreaterThan(0);

      const active = await store.getActive('jwks');
      expect(active?.kid).toBe(newKey.kid);
    });

    it('does not affect keys of other kinds', async () => {
      const jwks = makeJwksWrite();
      const cookie = makeCookieWrite();
      const invite = makeInviteWrite();
      await store.rotate(jwks);
      await store.rotate(cookie);
      await store.rotate(invite);

      // Rotating jwks again should NOT mark the HMAC keys inactive.
      const newJwks = makeJwksWrite();
      await store.rotate(newJwks);

      const cookieFound = await store.getByKid(cookie.kid);
      expect(cookieFound?.active).toBe(true);
      const inviteFound = await store.getByKid(invite.kid);
      expect(inviteFound?.active).toBe(true);
    });

    it('supports invite keys as an independent active kind', async () => {
      const oldInvite = makeInviteWrite();
      const newInvite = makeInviteWrite();
      await store.rotate(oldInvite);
      await store.rotate(newInvite);

      expect((await store.getByKid(oldInvite.kid))?.active).toBe(false);
      const active = await store.getActive('invite');
      expect(active?.kid).toBe(newInvite.kid);
      expect(active?.payload).toEqual(newInvite.payload);
    });

    it('throws when rotating with a duplicate kid', async () => {
      const write = makeJwksWrite();
      await store.rotate(write);
      await expect(store.rotate(write)).rejects.toThrow(/kid/);
    });

    it('listByKind returns active and rotated keys, ordered by createdAt desc', async () => {
      const k1 = makeJwksWrite();
      await store.rotate(k1);
      // small wait to ensure distinct timestamps
      await new Promise((r) => setTimeout(r, 5));
      const k2 = makeJwksWrite();
      await store.rotate(k2);
      await new Promise((r) => setTimeout(r, 5));
      const k3 = makeJwksWrite();
      await store.rotate(k3);

      const list = await store.listByKind('jwks');
      expect(list.length).toBe(3);
      // newest first
      expect(list[0].kid).toBe(k3.kid);
      expect(list[1].kid).toBe(k2.kid);
      expect(list[2].kid).toBe(k1.kid);
      // only k3 is active
      expect(list[0].active).toBe(true);
      expect(list[1].active).toBe(false);
      expect(list[2].active).toBe(false);
    });
  });

  describe('rotateAndRetirePrior() semantics', () => {
    it('retires every prior key of the kind while preserving other kinds', async () => {
      const first = makeJwksWrite();
      const second = makeJwksWrite();
      const replacement = makeJwksWrite();
      const cookie = makeCookieWrite();
      await store.rotate(first);
      await store.rotate(second);
      await store.rotate(cookie);

      const active = await store.rotateAndRetirePrior(replacement);

      expect(active).toMatchObject({ kid: replacement.kid, active: true });
      expect(await store.getByKid(first.kid)).toMatchObject({
        active: false,
        retiredAt: expect.any(Number),
      });
      expect(await store.getByKid(second.kid)).toMatchObject({
        active: false,
        retiredAt: expect.any(Number),
      });
      expect(await store.getActive('jwks')).toMatchObject({ kid: replacement.kid });
      expect(await store.getActive('cookie')).toMatchObject({ kid: cookie.kid });
    });

    it('rolls back retirement when the replacement kid is a duplicate', async () => {
      const first = makeJwksWrite();
      await store.rotate(first);

      await expect(store.rotateAndRetirePrior(first)).rejects.toThrow(/kid/);

      expect(await store.getActive('jwks')).toMatchObject({ kid: first.kid });
      const preserved = await store.getByKid(first.kid);
      expect(preserved).toMatchObject({ active: true });
      expect(preserved?.retiredAt).toBeUndefined();
    });
  });

  describe('pruneRotatedBefore()', () => {
    it('removes only inactive keys with rotatedAt < cutoff', async () => {
      const k1 = makeJwksWrite();
      await store.rotate(k1);
      await new Promise((r) => setTimeout(r, 10));
      const k2 = makeJwksWrite();
      await store.rotate(k2); // k1 now rotated

      // small pause to ensure rotatedAt of k1 is in the past
      await new Promise((r) => setTimeout(r, 10));
      const cutoff = Date.now();

      const removed = await store.pruneRotatedBefore(cutoff);
      expect(removed).toBe(1); // only k1 (rotated, before cutoff)
      expect(await store.getByKid(k1.kid)).toBeNull();
      expect(await store.getByKid(k2.kid)).not.toBeNull();
    });

    it('never removes an active key, even if its createdAt is ancient', async () => {
      const k = makeJwksWrite();
      await store.rotate(k);
      const removed = await store.pruneRotatedBefore(Date.now() + 1_000_000);
      expect(removed).toBe(0);
      expect(await store.getByKid(k.kid)).not.toBeNull();
    });

    it('returns 0 when nothing is eligible', async () => {
      const k = makeJwksWrite();
      await store.rotate(k);
      const removed = await store.pruneRotatedBefore(0);
      expect(removed).toBe(0);
    });
  });

  describe('retire() / delete()', () => {
    it('retires an active key so no active key remains for that kind', async () => {
      const write = makeCookieWrite();
      await store.rotate(write);
      const retired = await store.retire(write.kid, Date.now());

      expect(retired).toMatchObject({ kid: write.kid, active: false });
      expect(retired?.retiredAt).toBeGreaterThan(0);
      expect(await store.getActive('cookie')).toBeNull();
    });

    it('requires retirement before ordinary hard delete and removes key material after retire', async () => {
      const write = makeInviteWrite();
      await store.rotate(write);

      expect(await store.delete(write.kid)).toBe(false);
      await store.retire(write.kid, Date.now());
      expect(await store.delete(write.kid)).toBe(true);
      expect(await store.getByKid(write.kid)).toBeNull();
    });

    it('supports emergency force delete for inactive compromised material', async () => {
      const oldKey = makeJwksWrite();
      const activeKey = makeJwksWrite();
      await store.rotate(oldKey);
      await store.rotate(activeKey);

      expect(await store.delete(oldKey.kid)).toBe(false);
      expect(await store.delete(oldKey.kid, { force: true })).toBe(true);
      expect(await store.getByKid(oldKey.kid)).toBeNull();
      expect((await store.getActive('jwks'))?.kid).toBe(activeKey.kid);
    });
  });

  describe('isolation', () => {
    it('mutating a returned key does not affect the stored row', async () => {
      const write = makeJwksWrite();
      await store.rotate(write);
      const a = await store.getActive('jwks');
      if (!a) throw new Error('expected active signing key');
      a.payload.x = 'tampered';
      const b = await store.getActive('jwks');
      expect(b?.payload.x).toBe('test-x-coord');
    });
  });
}

// ── InMemory ───────────────────────────────────────────────────────────

describe('ISigningKeyStore contract: InMemorySigningKeyStore', () => {
  runContractSuite(
    () => Promise.resolve(new InMemorySigningKeyStore()),
    async () => { /* GC'd. */ },
  );
});

// ── Filesystem ────────────────────────────────────────────────────────

describe('ISigningKeyStore contract: FilesystemSigningKeyStore', () => {
  runContractSuite(
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'signkeys-fs-'));
      return new FilesystemSigningKeyStore({ rootDir: dir });
    },
    async (store) => {
      const fsStore = store as FilesystemSigningKeyStore;
      const rootDir = (fsStore as unknown as { rootDir: string }).rootDir;
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  );
});

// ── Postgres (gated) ───────────────────────────────────────────────────

let pgAvailable = false;
beforeAll(async () => {
  pgAvailable = await isDatabaseAvailable();
  if (!pgAvailable) {
    console.warn(
      '[storage-parity] Skipping PostgresSigningKeyStore suite — local Docker Postgres unreachable.',
    );
  }
});

afterAll(async () => {
  if (pgAvailable) await closeTestDb();
});

const pgRequired = process.env.DOLLHOUSE_REQUIRE_PG_AUTH_TESTS === '1';
const describePg = pgRequired ? describe : describe.skip;

describePg('ISigningKeyStore contract: PostgresSigningKeyStore', () => {
  const reset = async () => {
    const db = getTestAdminDb();
    await withSystemContext(db, async (tx) => {
      await tx.execute(sql`DELETE FROM auth_signing_keys`);
    });
  };

  beforeAll(() => {
    if (!pgAvailable) {
      throw new Error(
        'PostgresSigningKeyStore parity tests required ' +
        '(DOLLHOUSE_REQUIRE_PG_AUTH_TESTS=1) but Postgres was not reachable.',
      );
    }
  });

  it('persists only a tagged v2 object and opens historical payloads on restart', async () => {
    await reset();
    const db = getTestAdminDb();
    const key = makeJwksWrite();
    const store = new PostgresSigningKeyStore({ db });
    await store.rotate(key);
    await store.rotateAndRetirePrior(makeJwksWrite());
    const [raw] = await withSystemContext(db, tx => tx.execute(sql`
      SELECT payload, format_version FROM auth_signing_keys WHERE kid = ${key.kid}
    `));
    expect(raw.format_version).toBe(2);
    expect(raw.payload).toEqual({ envelopeV2: expect.any(String) });
    expect(JSON.stringify(raw.payload)).not.toContain(key.payload.d);
    expect((await new PostgresSigningKeyStore({ db }).getByKid(key.kid))?.payload).toEqual(key.payload);
    await reset();
  });

  runContractSuite(
    async () => {
      await reset();
      return new PostgresSigningKeyStore({ db: getTestAdminDb() });
    },
    async () => {
      if (pgAvailable) await reset();
    },
  );
});

// ── Filesystem durability ──────────────────────────────────────────────

describe('FilesystemSigningKeyStore — durable across instances', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'signkeys-fs-restart-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('active key survives a fresh instance pointed at the same directory', async () => {
    const a = new FilesystemSigningKeyStore({ rootDir: dir });
    const write = makeJwksWrite();
    await a.rotate(write);

    const b = new FilesystemSigningKeyStore({ rootDir: dir });
    const found = await b.getActive('jwks');
    expect(found?.kid).toBe(write.kid);
  });

  it('rotation history survives a fresh instance', async () => {
    const a = new FilesystemSigningKeyStore({ rootDir: dir });
    const k1 = makeJwksWrite();
    await a.rotate(k1);
    // Brief delay to ensure k2.createdAt > k1.createdAt — Date.now() has
    // millisecond resolution and back-to-back rotations can collide,
    // making listByKind's sort-by-createdAt-desc indeterminate.
    await new Promise((r) => setTimeout(r, 5));
    const k2 = makeJwksWrite();
    await a.rotate(k2);

    const b = new FilesystemSigningKeyStore({ rootDir: dir });
    const list = await b.listByKind('jwks');
    expect(list.length).toBe(2);
    expect(list[0].kid).toBe(k2.kid);
    expect(list[0].active).toBe(true);
    expect(list[1].kid).toBe(k1.kid);
    expect(list[1].active).toBe(false);
  });
});
