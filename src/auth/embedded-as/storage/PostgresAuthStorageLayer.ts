/**
 * PostgresAuthStorageLayer
 *
 * Database-backed implementation of IAuthStorageLayer using Drizzle
 * against the Phase 4 PostgreSQL infrastructure. Tables defined in
 * src/database/schema/auth.ts (migration 0009).
 *
 * **Identity model (Option C):**
 *   - The Phase 4 `users` table stays the canonical user record.
 *   - `auth_accounts(provider, external_sub, sub, user_id)` is the
 *     OAuth identity mapping. `user_id` is an optional FK to `users.id`;
 *     null when the OAuth identity exists without a Phase 4 user record.
 *   - This layer reads `users` for authentication eligibility;
 *     creating a Phase 4 user is a higher-level concern (Phase 4 path).
 *
 * **RLS:** auth tables are AS-internal infrastructure, not per-user
 * tenant data. All operations run inside `withSystemContext(db, ...)`,
 * which clears the user context for the transaction. The auth tables
 * intentionally do not enable row-level security.
 *
 * **Index strategy:** `auth_kv` has two partial expression indexes
 * (`Session.uid` and `Grant.accountId`) so `genericFindByUid` and
 * `findGrantsByAccountId` are O(log n) instead of the in-memory backend's
 * linear scan. See migration 0009 for index definitions.
 *
 * @module auth/embedded-as/storage/PostgresAuthStorageLayer
 */

import { and, eq, gte, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../database/connection.js';
import type { DrizzleTx } from '../../../database/db-utils.js';
import { subjectDeniedWithTx } from '../../../database/allowlistTombstone.js';
import { lockAuthPrincipalsWithTx } from '../../../database/authPrincipalLock.js';
import { withSystemContext } from '../../../database/admin.js';
import {
  authAccounts,
  authIdentityEvents,
  authKv,
} from '../../../database/schema/auth.js';
import { authAllowlist } from '../../../database/schema/authAllowlist.js';
import { reportIdentityAuditFailure } from '../identityAudit.js';
import { normalizeAuthAllowlistValue } from '../allowlistIdentity.js';
import type {
  AllowlistAddInput,
  AllowlistMatchValues,
  AllowlistUpdatePatch,
  AuthAllowlistEntry,
  AuthAllowlistKind,
  BootstrapState,
  IAuthStorageLayer,
  IdentityAuditEvent,
  IdentityEventFilter,
  StoredAccount,
} from './IAuthStorageLayer.js';
import { DEFAULT_IDENTITY_EVENTS_LIMIT } from './IAuthStorageLayer.js';
import { assertInvitationIdentityWriteAllowed, invitationIdentityAllowedSql } from '../../InvitationAuthenticationPolicy.js';
import { isSubjectAccountAllowed } from '../../AccountAccess.js';
import { InProcessKeyedLock } from './InProcessKeyedLock.js';

// Shared across storage instances and lock names. A lock owner may need one
// additional pooled connection for nested storage work, so only one local
// owner may consume that connection budget when the supported pool size is 2.
const POSTGRES_GENERIC_LOCKS = new InProcessKeyedLock();
const POSTGRES_GENERIC_POOL_GATE = 'auth-storage-advisory-lock-pool-gate';

function stringifyJsonValue(value: unknown): string | undefined {
  // Runtime JSON.stringify returns undefined for values such as symbols and functions even though
  // the active TypeScript library declaration models this call as always returning a string.
  return JSON.stringify(value);
}

export interface PostgresAuthStorageLayerOptions {
  /** Drizzle DB instance. Pass the same instance the rest of the app uses. */
  db: DatabaseInstance;
}

interface AuthAccountRow {
  provider: string;
  externalSub: string;
  sub: string;
  userId: string | null;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  rawProfile: unknown;
  passwordHash: string | null;
  lastAuthAt: number | null;
  createdAt: Date;
  updatedAt: Date;
}

interface IdentityEventRow {
  id: string;
  type: string;
  sub: string | null;
  provider: string | null;
  externalSub: string | null;
  details: unknown;
  timestamp: number;
  createdAt: Date;
}

export class PostgresAuthStorageLayer implements IAuthStorageLayer {
  private readonly db: DatabaseInstance;

  constructor(options: PostgresAuthStorageLayerOptions) {
    this.db = options.db;
  }

  /** Bootstrap identity check; does not expose the database handle. */
  usesDatabase(database: DatabaseInstance): boolean { return this.db === database; }

  isAccountAllowed(sub: string): Promise<boolean> {
    return isSubjectAccountAllowed(this.db, sub);
  }

  // ---- Accounts (must-fix #18) ----

  async findAccountByExternalId(provider: string, externalSub: string): Promise<StoredAccount | null> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select().from(authAccounts)
        .where(and(eq(authAccounts.provider, provider), eq(authAccounts.externalSub, externalSub)))
        .limit(1),
    );
    return rows.length > 0 ? rowToStoredAccount(rows[0]) : null;
  }

  upsertAccount(account: StoredAccount): Promise<void> {
    return this.persistAccount(account);
  }

  upsertAccountWithIdentityEvent(account: StoredAccount, event: IdentityAuditEvent): Promise<void> {
    return this.persistAccount(account, event);
  }

  private async persistAccount(account: StoredAccount, event?: IdentityAuditEvent): Promise<void> {
    const owned = structuredClone({ account, event });
    await withSystemContext(this.db, async tx => {
      if (!await upsertAuthAccountWithTx(tx, owned.account, owned.event)) {
        throw new Error('Authentication method is not available for this account');
      }
    });
  }

  async getAccount(sub: string): Promise<StoredAccount | null> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select().from(authAccounts).where(eq(authAccounts.sub, sub)).limit(1),
    );
    return rows.length > 0 ? rowToStoredAccount(rows[0]) : null;
  }

  async updateAccountLastAuth(sub: string, lastAuthAt: number): Promise<boolean> {
    // Single-statement UPDATE under row-level locking by Postgres; can't
    // race against concurrent upserts the way a get-then-upsert would.
    const result = await withSystemContext(this.db, (tx) =>
      tx
        .update(authAccounts)
        .set({ lastAuthAt, updatedAt: new Date() })
        .where(eq(authAccounts.sub, sub))
        .returning({ sub: authAccounts.sub }),
    );
    return result.length > 0;
  }

  // ---- Bootstrap state (must-fix #22) ----
  //
  // Stored as a single row in auth_kv with model='AuthBootstrap', id='state'.
  // Reuses the existing K/V plane rather than introducing a new table for
  // a single-row resource — schema churn cost > new-table benefit here.

  async getBootstrapState(): Promise<BootstrapState> {
    const payload = await this.genericGet('AuthBootstrap', 'state') as
      BootstrapState | null;
    if (!payload || typeof payload.completed !== 'boolean') {
      return { completed: false };
    }
    return payload;
  }

  async markBootstrapComplete(
    adminSub: string,
    adminMethod: 'local-password' | 'magic-link' | 'github',
  ): Promise<void> {
    // Round 5 / B2: single atomic UPSERT with a conflict-resolution
    // WHERE clause. Earlier shape did read-then-write across separate
    // withSystemContext calls (each opens its own transaction), so two
    // concurrent CLI runs could both observe completed:false and both
    // write — last-writer-wins for the bootstrap admin claim.
    //
    // The Drizzle `.onConflictDoUpdate({ where })` expression filters
    // the conflict path at the SQL level: when adminSub matches the
    // existing row, the UPDATE fires (idempotent re-run). When it
    // differs, the WHERE blocks the UPDATE and Postgres returns zero
    // rows from RETURNING — we read existing state for the error
    // message, but the rejection is already atomic at the DB level.
    const payload = {
      completed: true,
      adminSub,
      adminMethod,
      completedAt: Date.now(),
    };
    const rows = await withSystemContext(this.db, (tx) =>
      tx.insert(authKv)
        .values({
          model: 'AuthBootstrap',
          id: 'state',
          payload,
          expiresAt: null,
        })
        .onConflictDoUpdate({
          target: [authKv.model, authKv.id],
          set: { payload },
          where: sql`auth_kv.payload->>'adminSub' = ${adminSub}`,
        })
        .returning({ id: authKv.id }),
    );
    if (rows.length === 0) {
      // The conflict-resolution WHERE filtered out our UPDATE — there's
      // an existing row with a DIFFERENT adminSub. Read it back for the
      // error message; the transfer was already rejected atomically by
      // the SQL above.
      const existing = await this.getBootstrapState();
      throw new Error(
        `bootstrap already completed for admin '${existing.adminSub}'; ` +
        `re-running with a different admin '${adminSub}' is rejected (admin transfer is a separate operation)`,
      );
    }
  }

  // ---- Audit (must-fix #21) ----

  async recordIdentityEvent(event: IdentityAuditEvent): Promise<void> {
    const owned = structuredClone(event);
    await withSystemContext(this.db, tx => insertIdentityEventWithTx(tx, owned));
  }

  async listIdentityEvents(filter?: IdentityEventFilter): Promise<IdentityAuditEvent[]> {
    const clauses: SQL[] = [];
    if (filter?.type) clauses.push(eq(authIdentityEvents.type, filter.type));
    if (filter?.sub) clauses.push(eq(authIdentityEvents.sub, filter.sub));
    if (filter?.since !== undefined) clauses.push(gte(authIdentityEvents.timestamp, filter.since));

    // Cycle-12 fix: cap the result set at the SQL layer so a long-
    // running deployment's audit log doesn't pull millions of rows
    // into Node memory on a single admin call.
    const limit = filter?.limit ?? DEFAULT_IDENTITY_EVENTS_LIMIT;

    const rows = await withSystemContext(this.db, (tx) => {
      const baseSelect = tx.select().from(authIdentityEvents);
      const filtered = clauses.length > 0 ? baseSelect.where(and(...clauses)) : baseSelect;
      const ordered = filtered.orderBy(authIdentityEvents.timestamp);
      return limit > 0 ? ordered.limit(limit) : ordered;
    });

    return (rows as IdentityEventRow[]).map(rowToIdentityEvent);
  }

  // ---- Grants (Phase 5 H14) ----

  async findGrantsByAccountId(sub: string): Promise<string[]> {
    // Uses idx_auth_kv_grant_account partial expression index.
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select({ id: authKv.id }).from(authKv).where(
        and(
          eq(authKv.model, 'Grant'),
          sql`${authKv.payload}->>'accountId' = ${sub}`,
          notExpired(),
        ),
      ),
    );
    return rows.map((r) => r.id);
  }

  // ---- Generic K/V (oidc-provider adapter sink) ----

  async genericGet(model: string, id: string): Promise<unknown> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select({ payload: authKv.payload, expiresAt: authKv.expiresAt })
        .from(authKv)
        .where(and(eq(authKv.model, model), eq(authKv.id, id)))
        .limit(1),
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
      // Lazy expiry; best-effort cleanup.
      void this.genericDestroy(model, id);
      return null;
    }
    return row.payload;
  }

  async genericSet(model: string, id: string, payload: unknown, expiresInSec?: number): Promise<void> {
    const expiresAt = expiresInSec ? new Date(Date.now() + expiresInSec * 1000) : null;
    await withSystemContext(this.db, async (tx) => {
      await tx.insert(authKv).values({
        model,
        id,
        payload,
        expiresAt,
      }).onConflictDoUpdate({
        target: [authKv.model, authKv.id],
        set: { payload, expiresAt },
      });
    });
  }

  async genericInsertIfAbsent(
    model: string,
    id: string,
    payload: unknown,
    expiresInSec?: number,
  ): Promise<boolean> {
    const expiresAt = expiresInSec ? new Date(Date.now() + expiresInSec * 1000) : null;
    // Cycle-15 fix: align with InMemory/Filesystem semantics where an
    // expired row is treated as absent — INSERT ... ON CONFLICT DO
    // UPDATE ... WHERE auth_kv.expires_at < NOW() lets a new insert
    // succeed when the existing row has aged out. Without this, the
    // Postgres backend was strictly more restrictive than the other
    // two: a TTL'd row blocked re-insert forever, while InMemory/FS
    // would have allowed it after expiry. The storage-parity rule
    // caught the drift in cycle 15.
    //
    // Atomicity: still single-statement. Two concurrent inserts of
    // the same id with no live row both attempt the UPSERT; Postgres
    // serializes at the row level and exactly one .returning() row
    // is emitted (the winner). Concurrent inserts where a live row
    // exists both hit the conflict path with the WHERE clause
    // rejecting both — `returning` is empty and both correctly
    // return false.
    const rows = await withSystemContext(this.db, (tx) =>
      tx.insert(authKv)
        .values({
          model,
          id,
          payload,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: [authKv.model, authKv.id],
          set: {
            payload,
            expiresAt,
          },
          // Only overwrite when the existing row has expired. Live
          // rows stay untouched.
          where: sql`${authKv.expiresAt} IS NOT NULL AND ${authKv.expiresAt} < NOW()`,
        })
        .returning({ id: authKv.id }),
    );
    return rows.length > 0;
  }

  async genericCompareAndSet(
    model: string,
    id: string,
    expectedPayload: unknown,
    payload: unknown,
    expiresInSec?: number,
  ): Promise<boolean> {
    const expectedJson = stringifyJsonValue(expectedPayload);
    if (expectedJson === undefined) {
      throw new Error('genericCompareAndSet expectedPayload must be JSON-compatible');
    }
    const expiresAt = expiresInSec ? new Date(Date.now() + expiresInSec * 1000) : null;
    const rows = await withSystemContext(this.db, (tx) =>
      tx.update(authKv)
        .set({ payload, expiresAt })
        .where(and(
          eq(authKv.model, model),
          eq(authKv.id, id),
          notExpired(),
          sql`${authKv.payload} = ${expectedJson}::jsonb`,
        ))
        .returning({ id: authKv.id }),
    );
    return rows.length > 0;
  }

  async withGenericLock<T>(
    model: string,
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const lockName = `auth-kv:${model}:${id}`;
    return POSTGRES_GENERIC_LOCKS.withLock(POSTGRES_GENERIC_POOL_GATE, () =>
      withSystemContext(this.db, async (tx) => {
        // Transaction-scoped advisory ownership survives application awaits but
        // is released by PostgreSQL automatically on commit, rollback, or a
        // crashed/disconnected process. The process-wide gate above keeps local
        // owners and waiters from consuming the spare connection needed by
        // nested work, while another process waits against its own pool.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockName}, 0))`);
        return operation();
      }),
    );
  }

  async genericConsume(model: string, id: string): Promise<boolean> {
    // Single-statement CAS: jsonb_set the `consumed` field only when the
    // row exists, isn't expired, and isn't already consumed. RETURNING
    // tells us whether a row was actually marked. Two concurrent
    // consume() calls cannot both report true because Postgres
    // serializes the row update at the page level — one wins, the
    // other's WHERE clause now sees consumed != null and matches no
    // rows.
    const rows = await withSystemContext(this.db, (tx) =>
      tx.execute<{ id: string }>(sql`
        UPDATE auth_kv
           SET payload = jsonb_set(
             payload,
             '{consumed}',
             to_jsonb((EXTRACT(EPOCH FROM NOW()) * 1000)::bigint)
           )
         WHERE model = ${model}
           AND id = ${id}
           AND (expires_at IS NULL OR expires_at > NOW())
           AND (NOT (payload ? 'consumed') OR jsonb_typeof(payload->'consumed') <> 'number')
        RETURNING id
      `),
    );
    return rows.length > 0;
  }

  async genericDestroy(model: string, id: string): Promise<void> {
    await withSystemContext(this.db, async (tx) => {
      await tx.delete(authKv).where(and(eq(authKv.model, model), eq(authKv.id, id)));
    });
  }

  async clearGenericByModels(models: readonly string[]): Promise<number> {
    if (models.length === 0) return 0;
    const result = await withSystemContext(this.db, (tx) =>
      tx.delete(authKv).where(inArray(authKv.model, [...models])).returning({ id: authKv.id }),
    );
    return result.length;
  }

  async sweepExpiredKv(): Promise<number> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx
        .delete(authKv)
        .where(sql`${authKv.expiresAt} IS NOT NULL AND ${authKv.expiresAt} < NOW()`)
        .returning({ id: authKv.id }),
    );
    return rows.length;
  }

  async genericRevokeByGrantId(grantId: string): Promise<void> {
    // Delete both the Grant row itself (model='Grant', id=grantId) and
    // every entry whose payload.grantId references it (tokens, sessions,
    // codes). Single statement via OR.
    await withSystemContext(this.db, async (tx) => {
      await tx.delete(authKv).where(or(
        and(eq(authKv.model, 'Grant'), eq(authKv.id, grantId)),
        sql`${authKv.payload}->>'grantId' = ${grantId}`,
      ));
    });
  }

  /** Uses idx_auth_kv_session_uid partial expression index. */
  async genericFindByUid(uid: string): Promise<unknown> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select({ payload: authKv.payload }).from(authKv).where(
        and(
          eq(authKv.model, 'Session'),
          sql`${authKv.payload}->>'uid' = ${uid}`,
          notExpired(),
        ),
      ).limit(1),
    );
    return rows.length > 0 ? rows[0].payload : null;
  }

  // ---- Sign-in allowlist ----

  async allowlistList(): Promise<AuthAllowlistEntry[]> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select().from(authAllowlist),
    );
    return rows.map(rowToAllowlistEntry);
  }

  async allowlistFind(id: string): Promise<AuthAllowlistEntry | null> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select().from(authAllowlist).where(eq(authAllowlist.id, id)).limit(1),
    );
    return rows.length > 0 ? rowToAllowlistEntry(rows[0]) : null;
  }

  async allowlistAdd(input: AllowlistAddInput): Promise<AuthAllowlistEntry> {
    const value = normalizeAuthAllowlistValue(input.kind, input.value);
    try {
      const rows = await withSystemContext(this.db, (tx) =>
        tx.insert(authAllowlist).values({
          kind: input.kind,
          value,
          note: input.note ?? null,
          createdBy: input.createdBy ?? null,
        }).returning(),
      );
      return rowToAllowlistEntry(rows[0]);
    } catch (err) {
      // The (kind, value) unique index fires on duplicate. Normalize the
      // Postgres-specific error (code 23505 = unique_violation) to the
      // same message shape InMemory + Filesystem throw, so callers (the
      // CLI, future UI) can pattern-match without backend-sniffing.
      // Drizzle wraps the underlying pg error on `.cause`; check both
      // for resilience to driver-layer changes.
      const direct = err as { code?: string };
      const wrapped = (err as { cause?: { code?: string } }).cause;
      if (direct.code === '23505' || wrapped?.code === '23505') {
        throw new Error(`allowlist entry already exists for kind=${input.kind} value=${value}`);
      }
      throw err;
    }
  }

  async allowlistUpdate(id: string, patch: AllowlistUpdatePatch): Promise<AuthAllowlistEntry | null> {
    // Only `note` is mutable. If the patch has no fields, treat as a no-op
    // round-trip (return the current row).
    if (patch.note === undefined) {
      return this.allowlistFind(id);
    }
    const rows = await withSystemContext(this.db, (tx) =>
      tx.update(authAllowlist)
        .set({ note: patch.note ?? null })
        .where(eq(authAllowlist.id, id))
        .returning(),
    );
    return rows.length > 0 ? rowToAllowlistEntry(rows[0]) : null;
  }

  async allowlistRemove(id: string): Promise<boolean> {
    const result = await withSystemContext(this.db, (tx) =>
      tx.delete(authAllowlist).where(eq(authAllowlist.id, id)).returning({ id: authAllowlist.id }),
    );
    return result.length > 0;
  }

  async allowlistMatchesIdentity(values: AllowlistMatchValues): Promise<boolean> {
    // Build the OR predicate over whichever identity values were supplied.
    // No values supplied → trivially false (no possible match).
    const predicates: SQL[] = [];
    if (values.email) {
      const pred = and(
        eq(authAllowlist.kind, 'email'),
        eq(authAllowlist.value, normalizeAuthAllowlistValue('email', values.email))
      );
      if (pred) predicates.push(pred);
    }
    if (values.githubUsername) {
      const pred = and(
        eq(authAllowlist.kind, 'github_username'),
        eq(authAllowlist.value, normalizeAuthAllowlistValue('github_username', values.githubUsername))
      );
      if (pred) predicates.push(pred);
    }
    if (values.githubId) {
      const pred = and(
        eq(authAllowlist.kind, 'github_id'),
        eq(authAllowlist.value, normalizeAuthAllowlistValue('github_id', values.githubId))
      );
      if (pred) predicates.push(pred);
    }
    if (predicates.length === 0) return false;

    const rows = await withSystemContext(this.db, (tx) =>
      tx.select({ id: authAllowlist.id }).from(authAllowlist).where(or(...predicates)).limit(1),
    );
    return rows.length > 0;
  }
}

export async function insertIdentityEventWithTx(tx: DrizzleTx, event: IdentityAuditEvent): Promise<void> {
  await tx.insert(authIdentityEvents).values({
    type: event.type,
    sub: event.sub ?? null,
    provider: event.provider ?? null,
    externalSub: event.externalSub ?? null,
    details: event.details ?? null,
    timestamp: event.timestamp,
  });
}

/** Transaction-aware account upsert shared with the authoritative sign-in gate. */
export async function upsertAuthAccountWithTx(
  tx: DrizzleTx, account: StoredAccount, successAuditEvent?: IdentityAuditEvent,
): Promise<boolean> {
  const event = structuredClone(successAuditEvent);
  account = structuredClone(account);
  if (account.provider === 'apple' || account.provider === 'microsoft') {
    // Reentrant for the console gate. Cover direct storage writes too.
    await lockAuthPrincipalsWithTx(tx, [account.sub]);
    if (await subjectDeniedWithTx(tx, account.provider, account.sub)) return false;
  }
  await assertInvitationIdentityWriteAllowed(tx, account);
  const row = storedAccountToRow(account);
  const existingUser = sql`COALESCE("auth_accounts"."user_id",
    (SELECT id FROM users WHERE username = "auth_accounts"."sub"))`;
  const written = await tx.insert(authAccounts).values(row).onConflictDoUpdate({
    target: [authAccounts.provider, authAccounts.externalSub],
    set: {
      sub: row.sub,
      userId: sql`COALESCE(${authAccounts.userId}, excluded.user_id)`,
      email: row.email,
      emailVerified: row.emailVerified,
      // Concurrent Apple logins may both read an absent account. Preserve
      // the first non-empty name even if a later upsert saw no user field.
      displayName: account.provider === 'apple'
        ? sql`COALESCE(${authAccounts.displayName}, excluded.display_name)`
        : row.displayName,
      rawProfile: row.rawProfile,
      passwordHash: row.passwordHash,
      lastAuthAt: row.lastAuthAt,
      updatedAt: row.updatedAt,
    },
    setWhere: and(invitationIdentityAllowedSql(existingUser, authAccounts),
      invitationIdentityAllowedSql(existingUser, account)),
  }).returning({ sub: authAccounts.sub });
  if (written.length !== 1) throw new Error('Authentication method is not available for this account');
  if (event) {
    try {
      await insertIdentityEventWithTx(tx, event);
    } catch (error) {
      reportIdentityAuditFailure('committed', account.provider);
      throw error;
    }
  }
  return true;
}

function notExpired(): SQL {
  return sql`(${authKv.expiresAt} IS NULL OR ${authKv.expiresAt} > NOW())`;
}

function storedAccountToRow(account: StoredAccount): typeof authAccounts.$inferInsert {
  return {
    provider: account.provider,
    externalSub: account.externalSub,
    sub: account.sub,
    // IAuthStorageLayer has no userId field. The conflict upsert preserves
    // any pre-linked auth_accounts.user_id created by console invite issuance.
    userId: null,
    email: account.email ?? null,
    emailVerified: account.emailVerified,
    displayName: account.displayName ?? null,
    rawProfile: account.rawProfile ?? null,
    passwordHash: account.credentials?.passwordHash ?? null,
    lastAuthAt: account.lastAuthAt ?? null,
    createdAt: new Date(account.createdAt),
    updatedAt: new Date(account.updatedAt),
  };
}

function rowToStoredAccount(row: AuthAccountRow): StoredAccount {
  const account: StoredAccount = {
    sub: row.sub,
    provider: row.provider,
    externalSub: row.externalSub,
    emailVerified: row.emailVerified,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
  if (row.email !== null) account.email = row.email;
  if (row.displayName !== null) account.displayName = row.displayName;
  if (row.rawProfile !== null) account.rawProfile = row.rawProfile as Record<string, unknown>;
  if (row.passwordHash !== null) account.credentials = { passwordHash: row.passwordHash };
  if (row.lastAuthAt !== null) account.lastAuthAt = row.lastAuthAt;
  return account;
}

function rowToIdentityEvent(row: IdentityEventRow): IdentityAuditEvent {
  const event: IdentityAuditEvent = {
    type: row.type,
    timestamp: row.timestamp,
  };
  if (row.sub !== null) event.sub = row.sub;
  if (row.provider !== null) event.provider = row.provider;
  if (row.externalSub !== null) event.externalSub = row.externalSub;
  if (row.details !== null) event.details = row.details as Record<string, unknown>;
  return event;
}

function rowToAllowlistEntry(row: typeof authAllowlist.$inferSelect): AuthAllowlistEntry {
  return {
    id: row.id,
    kind: row.kind as AuthAllowlistKind,
    value: row.value,
    note: row.note,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}
