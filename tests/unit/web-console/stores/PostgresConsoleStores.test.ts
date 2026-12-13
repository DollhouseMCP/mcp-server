import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHmac } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import type { ConsoleSessionRecord } from '../../../../src/web-console/stores/IConsoleSessionStore.js';
import type { ConsoleLoginTransaction } from '../../../../src/web-console/stores/ILoginTransactionStore.js';
import type { UserIntegrationRecord } from '../../../../src/web-console/stores/IUserIntegrationStore.js';
import type { PortfolioSyncJobRecord } from '../../../../src/web-console/stores/IPortfolioSyncJobStore.js';
import type {
  IdempotencyClaim,
  IdempotencyRecord,
  IdempotencyRequestIdentity,
} from '../../../../src/web-console/stores/IIdempotencyStore.js';
import type { ConsoleAdminActorRole, ConsoleAdminAuditEvent } from '../../../../src/web-console/audit/IAdminAuditWriter.js';

let transaction: Record<string, jest.Mock>;
const withSystemContextMock = jest.fn(async (
  _db: unknown,
  callback: (tx: Record<string, jest.Mock>) => Promise<unknown>,
) => callback(transaction));

jest.unstable_mockModule('../../../../src/database/admin.js', () => ({
  withSystemContext: withSystemContextMock,
}));

const { PostgresConsoleSessionStore } = await import(
  '../../../../src/web-console/stores/PostgresConsoleSessionStore.js'
);
const { PostgresLoginTransactionStore } = await import(
  '../../../../src/web-console/stores/PostgresLoginTransactionStore.js'
);
const { PostgresUserIntegrationStore } = await import(
  '../../../../src/web-console/stores/PostgresUserIntegrationStore.js'
);
const { PostgresIntegrationDescriptorStore } = await import(
  '../../../../src/web-console/stores/PostgresIntegrationDescriptorStore.js'
);
const { integrationDescriptorRoutingFingerprint } = await import(
  '../../../../src/web-console/modules/integrations/IntegrationDescriptorRoutingFingerprint.js'
);
const { PostgresIntegrationOpenApiSpecStore } = await import(
  '../../../../src/web-console/stores/PostgresIntegrationOpenApiSpecStore.js'
);
const { PostgresPortfolioSyncJobStore } = await import(
  '../../../../src/web-console/stores/PostgresPortfolioSyncJobStore.js'
);
const { PostgresIdempotencyStore } = await import(
  '../../../../src/web-console/stores/PostgresIdempotencyStore.js'
);
const { PostgresConsoleFactorStore } = await import(
  '../../../../src/web-console/stores/PostgresConsoleFactorStore.js'
);
const { PostgresConsoleAccountAdminStore } = await import(
  '../../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js'
);
const { PostgresConsoleAccountAllowlistStore } = await import(
  '../../../../src/web-console/stores/PostgresConsoleAccountAllowlistStore.js'
);
const { denyKeyRow, useAllowlistDenyKey } = await import('../../../helpers/web-console/allowlistDenyKey.js');
const { PostgresConsoleSecurityInvalidationStore } = await import(
  '../../../../src/web-console/services/invalidation/PostgresConsoleSecurityInvalidationStore.js'
);
const { PostgresRuntimeSessionControlStore } = await import(
  '../../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js'
);
const { PostgresAdminAuditWriter } = await import(
  '../../../../src/web-console/audit/PostgresAdminAuditWriter.js'
);
const { PostgresAccountAdminMutationTransactionRunner } = await import(
  '../../../../src/web-console/modules/account-admin/AccountAdminMutationTransaction.js'
);
const { PostgresConsoleIdentityResolver } = await import(
  '../../../../src/web-console/identity/PostgresConsoleIdentityResolver.js'
);
const { desc, lte } = await import('drizzle-orm');
const { accountFactors, consoleLoginTransactions } = await import('../../../../src/database/schema/index.js');
const { CONSUMED_TRANSACTION_COMPLETION_LEASE_MS } = await import(
  '../../../../src/web-console/stores/ILoginTransactionStore.js'
);
const {
  ConsoleStoreConflictError,
  ConsoleStoreValidationError,
  IntegrationDescriptorChangedError,
} = await import(
  '../../../../src/web-console/stores/ConsoleStoreValidation.js'
);
const { PortfolioSyncAlreadyPendingError } = await import(
  '../../../../src/web-console/stores/IPortfolioSyncJobStore.js'
);

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const READ_ISSUES_SCOPE = 'read:issues';
const FRESH_ACCESS_TOKEN = 'fresh-access';
const ENCRYPTED_ACCESS_TOKEN = 'encrypted-access-token';
const ROUTED_API_HOST = 'mail.example.test';
const REFRESHED_KEY_VERSION = 'integration-key-v2';
const SECOND_USER_ID = '718c692b-d62b-418b-a495-8255e125ff51';
const DESCRIPTOR_ID = '19b9f7d7-0bf5-4cc0-9892-cf00d0f4f74d';
const SPEC_ID = '1f518305-ae82-4fe2-a696-dfdd2d4d4025';
const SPEC_HASH = 'a'.repeat(64);
const PRIMARY_SUB = 'github_user-7';
const AUDIT_KEY_ID = 'audit-key-test';
const BEFORE_NOW = new Date('2026-05-26T11:59:00.000Z');
const NOW = new Date('2026-05-26T12:00:00.000Z');
const FOUR_MINUTES = new Date('2026-05-26T12:04:00.000Z');
const FIVE_MINUTES = new Date('2026-05-26T12:05:00.000Z');
const THIRTY_MINUTES = new Date('2026-05-26T12:30:00.000Z');
const ONE_HOUR = new Date('2026-05-26T13:00:00.000Z');
const ALICE_EMAIL = 'alice@example.test';
const ALICE_DISPLAY_EMAIL = 'Alice@Example.Test';
const ACCOUNT_CORRELATION_ID = '7d0e5e89-52d0-4f88-a7bc-8f2f65a708b8';
const ALLOWLIST_ID = 'f0a8d9e6-b1a1-4d94-b600-bef99c8d4ed1';
const INTEGRATION_ID = '35e22a52-dc56-4cd0-9d13-b2802524fbd3';
const RUNTIME_SESSION_ID = 'mcp-session-1';
const RUNTIME_COMMAND_ID = '9f8a54b9-f195-41f0-802d-d0ec2fdfb30f';
const SELF_CAPABILITY = 'console:self';

function hash(byte: number): Buffer {
  return Buffer.alloc(32, byte);
}

function sessionRow(overrides: Partial<ConsoleSessionRecord & {
  elevatedCapabilities: string[];
  elevationExpiresAt: Date | null;
  elevationAcr: string | null;
  elevationAmr: string[] | null;
  elevationAuthTime: Date | null;
}> = {}) {
  return {
    idHash: hash(1),
    userId: USER_ID,
    authSub: PRIMARY_SUB,
    csrfTokenHash: hash(2),
    grantedCapabilities: [SELF_CAPABILITY],
    elevatedCapabilities: [],
    elevationExpiresAt: null,
    elevationAcr: null,
    elevationAmr: null,
    elevationAuthTime: null,
    createdAt: NOW,
    lastUsedAt: NOW,
    idleExpiresAt: THIRTY_MINUTES,
    absoluteExpiresAt: ONE_HOUR,
    revokedAt: null,
    lastIp: null,
    userAgent: null,
    ...overrides,
  };
}

function loginTransaction(): ConsoleLoginTransaction {
  return {
    idHash: hash(3),
    flowKind: 'login',
    stateHash: hash(4),
    pkceVerifierEnc: Buffer.from('ciphertext'),
    userId: null,
    consoleSessionIdHash: null,
    requestedCapability: null,
    returnTo: '/api/v1/me',
    createdAt: NOW,
    expiresAt: FIVE_MINUTES,
    consumedAt: null,
  };
}

function userIntegrationRow(overrides: Partial<UserIntegrationRecord> = {}) {
  return {
    id: INTEGRATION_ID,
    userId: USER_ID,
    provider: 'github',
    externalAccountLabel: 'alice',
    externalInstallationId: 'installation-123',
    authorizedPermissions: {
      repository_selection: 'selected',
      permissions: { contents: 'read' },
    },
    accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
    refreshTokenCiphertext: Buffer.from('encrypted-refresh-token'),
    credentialKeyVersion: 'integration-key-v1',
    status: 'connected',
    errorReason: null,
    cleanupAttemptCount: 0,
    cleanupNextAttemptAt: null,
    cleanupLeaseId: null,
    cleanupLeaseExpiresAt: null,
    connectedAt: NOW,
    lastSyncAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function integrationDescriptorRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: DESCRIPTOR_ID,
    provider: 'gmail',
    ownership: 'byo',
    ownerUserId: USER_ID,
    displayName: 'Gmail',
    category: 'email',
    authStrategy: 'oauth2_authorization_code',
    apiHosts: ['gmail.googleapis.com'],
    oauth: {
      clientId: 'gmail-client-id',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      pkce: 'required',
      refresh: 'rotating',
      tokenExchange: { style: 'form' },
      accountLabel: { field: 'email' },
    },
    staticApiKey: null,
    clientSecretCiphertext: Buffer.from('encrypted-client-secret'),
    clientSecretRevision: '00000000-0000-4000-8000-000000000201',
    credentialKeyVersion: 'integration-key-v1',
    operationPromotion: { operations: ['gmail.users.messages.list'] },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function integrationDescriptorInput(overrides: Partial<Parameters<InstanceType<typeof PostgresIntegrationDescriptorStore>['upsert']>[0]> = {}) {
  return {
    provider: 'gmail',
    ownership: 'byo' as const,
    ownerUserId: USER_ID,
    displayName: 'Gmail',
    category: 'email',
    authStrategy: 'oauth2_authorization_code' as const,
    apiHosts: ['gmail.googleapis.com'],
    oauth: {
      clientId: 'gmail-client-id',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      pkce: 'required' as const,
      refresh: 'rotating' as const,
      tokenExchange: { style: 'form' },
      accountLabel: { field: 'email' },
    },
    staticApiKey: null,
    clientSecretCiphertext: Buffer.from('encrypted-client-secret'),
    clientSecretRevision: '00000000-0000-4000-8000-000000000201',
    credentialKeyVersion: 'integration-key-v1',
    operationPromotion: { operations: ['gmail.users.messages.list'] },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function openApiSpecRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: SPEC_ID,
    descriptorId: DESCRIPTOR_ID,
    spec: {
      openapi: '3.1.0',
      paths: {},
    },
    sourceUrl: 'https://gmail.googleapis.com/openapi.json',
    specHash: SPEC_HASH,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function openApiSpecInput(overrides: Partial<Parameters<InstanceType<typeof PostgresIntegrationOpenApiSpecStore>['upsert']>[0]> = {}) {
  return {
    descriptorId: DESCRIPTOR_ID,
    spec: {
      openapi: '3.1.0',
      paths: {},
    },
    sourceUrl: 'https://gmail.googleapis.com/openapi.json',
    specHash: SPEC_HASH,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function portfolioSyncJobRow(overrides: Partial<PortfolioSyncJobRecord> = {}) {
  return {
    id: '90dc6b61-d6d8-455a-adb1-a227e7fdbf77',
    userId: USER_ID,
    integrationId: INTEGRATION_ID,
    direction: 'pull',
    conflictPolicy: 'fail',
    status: 'queued',
    claimVersion: 0,
    claimedByWorkerId: null,
    leaseUntil: null,
    attemptCount: 0,
    resultSummary: null,
    operationalErrorCode: null,
    createdAt: NOW,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function idempotencyIdentity(): IdempotencyRequestIdentity {
  return {
    consoleSessionIdHash: hash(1),
    idempotencyKey: 'a51d7564-c85e-4e11-b319-dbc156d26f70',
    httpMethod: 'POST',
    canonicalTarget: '/api/v1/me/sessions/revoke',
    requestFingerprint: hash(7),
    createdAt: NOW,
    expiresAt: ONE_HOUR,
  };
}

function idempotencyClaim(): IdempotencyClaim {
  return {
    ...idempotencyIdentity(),
    claimId: 'bbe7c4c5-b59e-4bd0-9f8d-c892577ba944',
  };
}

function idempotencyRecord(): IdempotencyRecord {
  return {
    ...idempotencyClaim(),
    state: 'completed',
    responseStatus: 204,
    responseBodyPresent: false,
    responseBody: null,
  };
}

function returningChain(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.set = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.returning = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function insertChain(rows: unknown[] = []) {
  const chain: Record<string, jest.Mock> = {};
  chain.values = jest.fn(() => chain);
  chain.onConflictDoUpdate = jest.fn(() => chain);
  chain.onConflictDoNothing = jest.fn(() => chain);
  chain.returning = jest.fn(() => Promise.resolve(rows));
  return chain;
}

/** Every string value reachable from a value tree (for inspecting drizzle exprs). */
function collectStrings(root: unknown): Set<string> {
  const out = new Set<string>();
  const seen = new WeakSet<object>();
  const iterableOf = (value: object): unknown[] => {
    if (value instanceof Map) return [...value.values()];
    if (value instanceof Set) return [...value];
    return Object.values(value as Record<string, unknown>);
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 30 || value == null) return;
    if (typeof value === 'string') { out.add(value); return; }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    for (const nested of iterableOf(value)) visit(nested, depth + 1);
  };
  visit(root, 0);
  return out;
}

function deletingChain(rows: unknown[] = []) {
  const chain: Record<string, jest.Mock> = {};
  chain.where = jest.fn(() => chain);
  chain.returning = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function selectingChain(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.innerJoin = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.for = jest.fn(() => chain);
  chain.orderBy = jest.fn(() => chain);
  chain.limit = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function selectingForUpdateChain(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.orderBy = jest.fn(() => chain);
  chain.limit = jest.fn(() => chain);
  chain.for = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function selectingOrderedChain(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.orderBy = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function selectingJoinedChain(rows: unknown[]) {
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.leftJoin = jest.fn(() => chain);
  chain.where = jest.fn(() => chain);
  chain.orderBy = jest.fn(() => chain);
  chain.limit = jest.fn(() => Promise.resolve(rows));
  return chain;
}

function factorRow(overrides: Partial<{
  userId: string;
  factorId: string;
  factorType: 'totp';
  secretCiphertext: Buffer | null;
  enrolledAt: Date;
  disabledAt: Date | null;
  lastUsedAt: Date | null;
}> = {}) {
  return {
    userId: USER_ID,
    factorId: 'cd8f6d0e-7294-42bc-9e01-094890a820a8',
    factorType: 'totp' as const,
    secretCiphertext: Buffer.from('encrypted-totp-seed'),
    enrolledAt: NOW,
    disabledAt: null,
    lastUsedAt: null,
    ...overrides,
  };
}

function roleRow(overrides: Partial<{
  id: string;
  userId: string;
  role: 'admin' | 'account_admin' | 'operator' | 'auditor' | 'security_admin';
  grantedAt: Date;
  grantedByUserId: string | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
}> = {}) {
  return {
    id: '117f4897-f16d-4402-b6bb-b95f18ea5e40',
    userId: USER_ID,
    role: 'account_admin' as const,
    grantedAt: NOW,
    grantedByUserId: null,
    revokedAt: null,
    revokedByUserId: null,
    ...overrides,
  };
}

function roleMutationRow(overrides: Partial<ReturnType<typeof roleRow>> = {}) {
  const row = roleRow(overrides);
  return {
    role: {
      id: row.id,
      userId: row.userId,
      role: row.role,
      grantedAt: row.grantedAt,
      grantedByUserId: row.grantedByUserId,
      revokedAt: row.revokedAt,
      revokedByUserId: row.revokedByUserId,
    },
  };
}

function principalProjectionRow(overrides: Partial<{
  user_id: string;
  primary_sub: string | null;
  username: string;
  display_name: string | null;
  email: string | null;
  email_verified: boolean | null;
  auth_methods: string[] | null;
  roles: string[] | null;
  disabled_at: Date | null;
  created_at: Date;
  last_login_at: number | null;
  admin_factor_enrolled: boolean;
  account_correlation_id: string;
  authz_version: number;
}> = {}) {
  return {
    user_id: USER_ID,
    primary_sub: PRIMARY_SUB,
    username: 'alice',
    display_name: 'Alice',
    email: ALICE_EMAIL,
    email_verified: true,
    auth_methods: ['github'],
    roles: ['account_admin'],
    disabled_at: null,
    created_at: NOW,
    last_login_at: FIVE_MINUTES.getTime(),
    admin_factor_enrolled: true,
    account_correlation_id: ACCOUNT_CORRELATION_ID,
    authz_version: 3,
    ...overrides,
  };
}

function allowlistRow(overrides: Partial<{
  id: string;
  kind: 'email' | 'github_username' | 'github_id';
  normalizedValue: string;
  displayValue: string;
  note: string | null;
  createdByUserId: string;
  createdAt: Date;
  revokedByUserId: string | null;
  revokedAt: Date | null;
  authorityOrder: number;
}> = {}) {
  return {
    id: ALLOWLIST_ID,
    kind: 'email' as const,
    normalizedValue: ALICE_EMAIL,
    displayValue: ALICE_DISPLAY_EMAIL,
    note: 'initial',
    createdByUserId: USER_ID,
    createdAt: FIVE_MINUTES,
    revokedByUserId: null,
    revokedAt: null,
    authorityOrder: 1,
    ...overrides,
  };
}

beforeEach(() => {
  withSystemContextMock.mockClear();
  transaction = { execute: jest.fn(() => Promise.resolve([])) };
});

describe('PostgresConsoleSessionStore', () => {
  it('uses one conditional update to attach elevation rather than a select/write race', async () => {
    const chain = returningChain([{ idHash: hash(1) }]);
    transaction.update = jest.fn(() => chain);
    transaction.select = jest.fn();
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    await expect(store.setElevation(hash(1), {
      capabilities: ['console:admin:audit'],
      expiresAt: THIRTY_MINUTES,
      acr: 'urn:dollhouse:acr:admin',
      amr: ['otp'],
      authTime: FIVE_MINUTES,
    }, FIVE_MINUTES)).resolves.toBe(true);

    expect(transaction.select).not.toHaveBeenCalled();
    expect(chain.set).toHaveBeenCalledWith(expect.objectContaining({
      grantedCapabilities: [SELF_CAPABILITY, 'console:admin:audit'],
      elevatedCapabilities: ['console:admin:audit'],
    }));
  });

  it('clears elevation with one active-session conditional update', async () => {
    const chain = returningChain([{ idHash: hash(1) }]);
    transaction.update = jest.fn(() => chain);
    transaction.select = jest.fn();
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    await expect(store.clearElevation(hash(1), FIVE_MINUTES)).resolves.toBe(true);

    expect(transaction.select).not.toHaveBeenCalled();
    expect(chain.set).toHaveBeenCalledWith({
      grantedCapabilities: [SELF_CAPABILITY],
      elevatedCapabilities: [],
      elevationExpiresAt: null,
      elevationAcr: null,
      elevationAmr: null,
      elevationAuthTime: null,
    });
  });

  it('returns false when clearing elevation updates no active elevated row', async () => {
    transaction.update = jest.fn(() => returningChain([]));
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    await expect(store.clearElevation(hash(1), FIVE_MINUTES)).resolves.toBe(false);
  });

  it('clears all active elevated sessions for a user through a system-context conditional update', async () => {
    const chain = returningChain([{ idHash: hash(1) }, { idHash: hash(2) }]);
    transaction.update = jest.fn(() => chain);
    transaction.select = jest.fn();
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    await expect(store.clearElevationsForUser(USER_ID, FIVE_MINUTES)).resolves.toBe(2);

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.select).not.toHaveBeenCalled();
    expect(transaction.update).toHaveBeenCalledTimes(1);
    expect(chain.set).toHaveBeenCalledWith({
      grantedCapabilities: [SELF_CAPABILITY],
      elevatedCapabilities: [],
      elevationExpiresAt: null,
      elevationAcr: null,
      elevationAmr: null,
      elevationAuthTime: null,
    });
    expect(chain.where).toHaveBeenCalledWith(expect.anything());
  });

  it('rejects unvalidated capabilities read from database state', async () => {
    transaction.select = jest.fn(() => selectingChain([sessionRow({
      grantedCapabilities: [SELF_CAPABILITY, 'console:admin:unknown'],
    })]));
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    await expect(store.findActiveByIdHash(hash(1), FOUR_MINUTES))
      .rejects.toThrow(ConsoleStoreValidationError);
  });

  it('clones validated database state before returning it to callers', async () => {
    const row = sessionRow();
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    const returned = await store.findActiveByIdHash(hash(1), FOUR_MINUTES);
    returned?.idHash.fill(0);
    returned?.csrfTokenHash.fill(0);
    returned?.createdAt.setTime(0);

    expect(row.idHash).toEqual(hash(1));
    expect(row.csrfTokenHash).toEqual(hash(2));
    expect(row.createdAt).toEqual(NOW);
  });

  it('lists active sessions for a user ordered by recent use', async () => {
    const row = sessionRow({
      grantedCapabilities: [SELF_CAPABILITY, 'console:admin:security'],
      elevatedCapabilities: ['console:admin:security'],
      elevationExpiresAt: THIRTY_MINUTES,
      elevationAcr: 'urn:dollhouse:acr:admin',
      elevationAmr: ['otp'],
      elevationAuthTime: FIVE_MINUTES,
    });
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);

    const sessions = await store.listActiveForUser(USER_ID, FOUR_MINUTES, 25);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.elevation?.expiresAt).toEqual(THIRTY_MINUTES);

    const chain = transaction.select.mock.results[0]?.value;
    expect(chain.orderBy).toHaveBeenCalled();
    expect(chain.limit).toHaveBeenCalledWith(25);
  });

  it('uses conditional touch results and counts bulk revocation and cleanup writes', async () => {
    const store = new PostgresConsoleSessionStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.touch(hash(1), {
      lastUsedAt: FOUR_MINUTES,
      idleExpiresAt: THIRTY_MINUTES,
    }, FOUR_MINUTES)).resolves.toBe(false);

    transaction.update = jest.fn(() => returningChain([{ idHash: hash(1) }, { idHash: hash(2) }]));
    await expect(store.revokeForUser(USER_ID, FIVE_MINUTES)).resolves.toBe(2);

    transaction.update = jest.fn(() => returningChain([{ idHash: hash(1) }]));
    await expect(store.revokeForUserSession(USER_ID, hash(1), FIVE_MINUTES)).resolves.toBe(true);

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.revokeForUserSession(USER_ID, hash(1), FIVE_MINUTES)).resolves.toBe(false);

    transaction.update = jest.fn(() => returningChain([{ idHash: hash(2) }]));
    await expect(store.revokeForUserExcept(USER_ID, hash(1), FIVE_MINUTES)).resolves.toBe(1);

    transaction.delete = jest.fn(() => returningChain([{ idHash: hash(1) }]));
    await expect(store.sweepExpired(ONE_HOUR)).resolves.toBe(1);
  });
});

describe('PostgresLoginTransactionStore', () => {
  it('persists the descriptor binding for configured-provider callbacks', async () => {
    const chain = insertChain();
    const descriptorLock = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => descriptorLock);
    transaction.insert = jest.fn(() => chain);
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);
    const bound: ConsoleLoginTransaction = {
      ...loginTransaction(),
      flowKind: 'integration_link',
      userId: USER_ID,
      consoleSessionIdHash: hash(5),
      integrationDescriptorId: DESCRIPTOR_ID,
      integrationDescriptorFingerprint: integrationDescriptorRoutingFingerprint(
        integrationDescriptorRow() as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
    };

    await expect(store.create(bound)).resolves.toBeUndefined();
    expect(chain.values).toHaveBeenCalledWith(expect.objectContaining({
      integrationDescriptorId: DESCRIPTOR_ID,
      integrationDescriptorFingerprint: bound.integrationDescriptorFingerprint,
    }));
    expect(descriptorLock.for).toHaveBeenCalledWith('key share');
    expect(descriptorLock.for.mock.invocationCallOrder[0])
      .toBeLessThan(transaction.execute.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY);
  });

  it('rejects a descriptor-bound flow when routing changes before the row lock is acquired', async () => {
    const chain = insertChain();
    const descriptorLock = selectingChain([
      integrationDescriptorRow({ apiHosts: [ROUTED_API_HOST] }),
    ]);
    transaction.select = jest.fn(() => descriptorLock);
    transaction.insert = jest.fn(() => chain);
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);

    await expect(store.create({
      ...loginTransaction(),
      flowKind: 'integration_link',
      userId: USER_ID,
      consoleSessionIdHash: hash(5),
      integrationDescriptorId: DESCRIPTOR_ID,
      integrationDescriptorFingerprint: integrationDescriptorRoutingFingerprint(
        integrationDescriptorRow() as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
    })).rejects.toThrow(IntegrationDescriptorChangedError);
    expect(chain.values).not.toHaveBeenCalled();
  });

  it('normalizes duplicate transaction inserts to a store conflict', async () => {
    const conflict = Object.assign(new Error('duplicate'), { code: '23505' });
    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => Promise.reject(conflict)),
    }));
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);

    await expect(store.create(loginTransaction())).rejects.toThrow(ConsoleStoreConflictError);
  });

  it('clones consumed encrypted transaction data returned from PostgreSQL', async () => {
    const row = { ...loginTransaction(), consumedAt: FOUR_MINUTES };
    const chain = returningChain([row]);
    transaction.update = jest.fn(() => chain);
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);

    const returned = await store.consume(hash(3), hash(4), FOUR_MINUTES);
    returned?.stateHash.fill(0);
    returned?.pkceVerifierEnc.fill(0);

    expect(row.stateHash).toEqual(hash(4));
    expect(row.pkceVerifierEnc).toEqual(Buffer.from('ciphertext'));
    expect(chain.set).toHaveBeenCalledWith({
      consumedAt: FOUR_MINUTES,
      expiresAt: new Date(FOUR_MINUTES.getTime() + CONSUMED_TRANSACTION_COMPLETION_LEASE_MS),
    });
  });

  it('marks a consumed callback complete without losing replay diagnostics', async () => {
    const chain = returningChain([{ idHash: hash(3) }]);
    transaction.update = jest.fn(() => chain);
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);

    await expect(store.completeConsumed(hash(3))).resolves.toBe(true);
    expect(chain.set).toHaveBeenCalledWith({
      expiresAt: expect.anything(),
    });
  });

  it('deletes consumed or expired transient transaction rows', async () => {
    const chain = returningChain([{ idHash: hash(3) }]);
    transaction.delete = jest.fn(() => chain);
    const store = new PostgresLoginTransactionStore({} as DatabaseInstance);

    await expect(store.sweepExpired(FIVE_MINUTES)).resolves.toBe(1);
    expect(chain.where).toHaveBeenCalledWith(lte(consoleLoginTransactions.expiresAt, FIVE_MINUTES));
  });
});

describe('PostgresUserIntegrationStore', () => {
  it.each(['', 'bad\nkey', 'k'.repeat(129)])(
    'rejects invalid credential key version %j before opening a transaction',
    async credentialKeyVersion => {
      const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

      await expect(store.connect({
        userId: USER_ID,
        provider: 'github',
        integrationDescriptorId: null,
        externalAccountLabel: 'alice',
        externalInstallationId: 'installation-123',
        authorizedPermissions: {
          repository_selection: 'selected',
          permissions: { contents: 'read' },
        },
        accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
        refreshTokenCiphertext: Buffer.from('encrypted-refresh-token'),
        credentialKeyVersion,
        connectedAt: NOW,
      })).rejects.toThrow(ConsoleStoreValidationError);
      expect(withSystemContextMock).not.toHaveBeenCalled();
    },
  );

  it('persists the descriptor binding with configured-provider credentials', async () => {
    const inserted = userIntegrationRow({
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    });
    const insert = insertChain([inserted]);
    transaction.select = jest.fn(() => selectingChain([]));
    transaction.insert = jest.fn(() => insert);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connect({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      externalAccountLabel: 'alice',
      externalInstallationId: null,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
      refreshTokenCiphertext: null,
      connectedAt: NOW,
    })).resolves.toMatchObject({ integrationDescriptorId: DESCRIPTOR_ID });
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      integrationDescriptorId: DESCRIPTOR_ID,
    }));
  });

  it('requires explicit cleanup before replacing an active PostgreSQL credential', async () => {
    const activeLock = selectingChain([userIntegrationRow()]);
    transaction.select = jest.fn(() => activeLock);
    transaction.insert = jest.fn();
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connect({
      userId: USER_ID,
      provider: 'github',
      integrationDescriptorId: null,
      externalAccountLabel: 'replacement',
      externalInstallationId: 'replacement-installation',
      authorizedPermissions: {
        repository_selection: 'selected',
        permissions: { contents: 'read' },
      },
      accessTokenCiphertext: Buffer.from('replacement-access'),
      refreshTokenCiphertext: Buffer.from('replacement-refresh'),
      connectedAt: FIVE_MINUTES,
    })).rejects.toThrow('existing integration credential must be cleaned up before reconnecting');
    expect(activeLock.for).toHaveBeenCalledWith('update');
    expect(transaction.insert).not.toHaveBeenCalled();
  });

  it.each(['connected', 'error'] as const)(
    'retires a credential-free PostgreSQL %s row before reconnecting',
    async status => {
      const activeLock = selectingChain([userIntegrationRow({
        provider: 'linear',
        authorizedPermissions: { scopes: [] },
        accessTokenCiphertext: null,
        refreshTokenCiphertext: null,
        status,
        errorReason: status === 'error' ? 'provider_unavailable' : null,
      })]);
      const retire = returningChain([]);
      const inserted = userIntegrationRow({
        id: '45e22a52-dc56-4cd0-9d13-b2802524fbd4',
        provider: 'linear',
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        accessTokenCiphertext: Buffer.from('replacement-access'),
        refreshTokenCiphertext: null,
        connectedAt: FIVE_MINUTES,
      });
      transaction.select = jest.fn(() => activeLock);
      transaction.update = jest.fn(() => retire);
      transaction.insert = jest.fn(() => insertChain([inserted]));
      const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

      await expect(store.connect({
        userId: USER_ID,
        provider: 'linear',
        integrationDescriptorId: null,
        externalAccountLabel: 'replacement',
        externalInstallationId: null,
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        accessTokenCiphertext: Buffer.from('replacement-access'),
        refreshTokenCiphertext: null,
        connectedAt: FIVE_MINUTES,
      })).resolves.toMatchObject({ id: inserted.id, status: 'connected' });
      expect(retire.set).toHaveBeenCalledWith({
        status: 'revoked',
        errorReason: null,
        revokedAt: FIVE_MINUTES,
      });
      expect(transaction.insert).toHaveBeenCalledTimes(1);
    },
  );

  it('parks a failed compensating revocation as durable cleanup work', async () => {
    const parked = userIntegrationRow({
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      status: 'cleanup_pending',
      errorReason: 'revocation_failed',
      cleanupDescriptorFingerprint: 'a'.repeat(64),
      cleanupNextAttemptAt: FIVE_MINUTES,
      revokedAt: FIVE_MINUTES,
    });
    const pendingLock = selectingChain([]);
    const descriptorLock = selectingChain([{ id: DESCRIPTOR_ID }]);
    const insert = insertChain([parked]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(pendingLock);
    transaction.insert = jest.fn(() => insert);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.parkCredentialCleanup({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      externalAccountLabel: ALICE_EMAIL,
      externalInstallationId: null,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-token'),
      credentialKeyVersion: 'integration-key-v1',
      descriptorFingerprint: 'a'.repeat(64),
      connectedAt: NOW,
      requestedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      status: 'cleanup_pending',
      accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-token'),
    });
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cleanup_pending',
      errorReason: 'revocation_failed',
      cleanupNextAttemptAt: FIVE_MINUTES,
      cleanupDescriptorFingerprint: 'a'.repeat(64),
      revokedAt: FIVE_MINUTES,
    }));
    expect(descriptorLock.for).toHaveBeenCalledWith('key share');
    expect(descriptorLock.for.mock.invocationCallOrder[0])
      .toBeLessThan(transaction.execute.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY);
  });

  it('parks cleanup without a dangling foreign key after concurrent descriptor deletion', async () => {
    const pendingLock = selectingChain([]);
    const descriptorLock = selectingChain([]);
    const parked = userIntegrationRow({
      provider: 'linear',
      integrationDescriptorId: null,
      cleanupDescriptorFingerprint: 'b'.repeat(64),
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      status: 'cleanup_pending',
      errorReason: 'revocation_failed',
      cleanupNextAttemptAt: FIVE_MINUTES,
      revokedAt: FIVE_MINUTES,
    });
    const insert = insertChain([parked]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(pendingLock);
    transaction.insert = jest.fn(() => insert);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.parkCredentialCleanup({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      descriptorFingerprint: 'b'.repeat(64),
      externalAccountLabel: ALICE_EMAIL,
      externalInstallationId: null,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
      refreshTokenCiphertext: null,
      connectedAt: NOW,
      requestedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      integrationDescriptorId: null,
      cleanupDescriptorFingerprint: 'b'.repeat(64),
      status: 'cleanup_pending',
    });
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      integrationDescriptorId: null,
      cleanupDescriptorFingerprint: 'b'.repeat(64),
    }));
  });

  it('atomically verifies a consumed descriptor callback before persisting credentials', async () => {
    const descriptorRow = integrationDescriptorRow();
    const descriptorLock = selectingChain([descriptorRow]);
    const callbackLock = selectingChain([{ idHash: hash(3), consumedAt: NOW }]);
    const activeLock = selectingChain([]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(callbackLock)
      .mockReturnValueOnce(activeLock);
    const completeCallback = returningChain([{ idHash: hash(3) }]);
    transaction.update = jest.fn(() => completeCallback);
    transaction.insert = jest.fn(() => insertChain([userIntegrationRow({
      provider: 'gmail',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    })]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connectDescriptorCallback({
      transactionIdHash: hash(3),
      descriptorId: DESCRIPTOR_ID,
      descriptorFingerprint: integrationDescriptorRoutingFingerprint(
        integrationDescriptorRow() as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
      connection: {
        userId: USER_ID,
        provider: 'gmail',
        integrationDescriptorId: DESCRIPTOR_ID,
        externalAccountLabel: 'alice@example.test',
        externalInstallationId: null,
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
        refreshTokenCiphertext: null,
        connectedAt: NOW,
      },
    })).resolves.toMatchObject({
      provider: 'gmail',
      integrationDescriptorId: DESCRIPTOR_ID,
    });
    expect(descriptorLock.for).toHaveBeenCalledWith('key share');
    expect(callbackLock.for).toHaveBeenCalledWith('update');
    expect(activeLock.for).toHaveBeenCalledWith('update');
    expect(completeCallback.set).toHaveBeenCalledWith({ expiresAt: NOW });
    expect(collectStrings(callbackLock.where.mock.calls[0]?.[0])).toContain(' > statement_timestamp()');
    expect(collectStrings(completeCallback.where.mock.calls[0]?.[0])).toContain(' > statement_timestamp()');
  });

  it('rolls back descriptor callback credentials if the completion lease expires before the final write', async () => {
    const descriptorRow = integrationDescriptorRow();
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([descriptorRow]))
      .mockReturnValueOnce(selectingChain([{ idHash: hash(3), consumedAt: NOW }]))
      .mockReturnValueOnce(selectingChain([]));
    transaction.update = jest.fn(() => returningChain([]));
    transaction.insert = jest.fn(() => insertChain([userIntegrationRow({
      provider: 'gmail',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    })]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connectDescriptorCallback({
      transactionIdHash: hash(3),
      descriptorId: DESCRIPTOR_ID,
      descriptorFingerprint: integrationDescriptorRoutingFingerprint(
        descriptorRow as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
      connection: {
        userId: USER_ID,
        provider: 'gmail',
        integrationDescriptorId: DESCRIPTOR_ID,
        externalAccountLabel: 'alice@example.test',
        externalInstallationId: null,
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
        refreshTokenCiphertext: null,
        connectedAt: NOW,
      },
    })).resolves.toBeNull();
  });

  it('rejects descriptor callback persistence after routing changes', async () => {
    const changedDescriptor = integrationDescriptorRow({ apiHosts: [ROUTED_API_HOST] });
    transaction.select = jest.fn(() => selectingChain([changedDescriptor]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connectDescriptorCallback({
      transactionIdHash: hash(3),
      descriptorId: DESCRIPTOR_ID,
      descriptorFingerprint: integrationDescriptorRoutingFingerprint(
        integrationDescriptorRow() as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
      connection: {
        userId: USER_ID,
        provider: 'gmail',
        integrationDescriptorId: DESCRIPTOR_ID,
        externalAccountLabel: 'alice@example.test',
        externalInstallationId: null,
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
        refreshTokenCiphertext: null,
        connectedAt: NOW,
      },
    })).resolves.toBeNull();
    expect(transaction.insert).toBeUndefined();
  });

  it('atomically verifies a static credential descriptor before persisting it', async () => {
    const descriptorRow = integrationDescriptorRow({
      authStrategy: 'static_api_key',
      oauth: null,
      staticApiKey: { injection: { location: 'header', name: 'Authorization', valuePrefix: 'Bearer ' } },
      clientSecretCiphertext: null,
      clientSecretRevision: null,
      credentialKeyVersion: null,
    });
    const descriptorLock = selectingChain([descriptorRow]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(selectingChain([]));
    transaction.insert = jest.fn(() => insertChain([userIntegrationRow({
      provider: 'gmail',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [] },
      refreshTokenCiphertext: null,
    })]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.connectDescriptorCredential({
      descriptorId: DESCRIPTOR_ID,
      descriptorFingerprint: integrationDescriptorRoutingFingerprint(
        descriptorRow as Parameters<typeof integrationDescriptorRoutingFingerprint>[0],
      ),
      connection: {
        userId: USER_ID,
        provider: 'gmail',
        integrationDescriptorId: DESCRIPTOR_ID,
        externalAccountLabel: 'static credential',
        externalInstallationId: null,
        authorizedPermissions: { scopes: [] },
        accessTokenCiphertext: Buffer.from('encrypted-api-key'),
        refreshTokenCiphertext: null,
        connectedAt: NOW,
      },
    })).resolves.toMatchObject({ integrationDescriptorId: DESCRIPTOR_ID });
    expect(descriptorLock.for).toHaveBeenCalledWith('key share');
  });

  it('retains the descriptor binding while refreshing configured-provider credentials', async () => {
    const current = userIntegrationRow({
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-token'),
    });
    transaction.execute = jest.fn(() => Promise.resolve([current]));
    const refreshed = userIntegrationRow({
      ...current,
      accessTokenCiphertext: Buffer.from('refreshed-access-token'),
    });
    transaction.update = jest.fn(() => returningChain([refreshed]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.refresh({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: DESCRIPTOR_ID,
      staleAccessTokenCiphertext: current.accessTokenCiphertext ?? Buffer.alloc(0),
      refreshedAt: NOW,
      refresh: record => {
        expect(record.integrationDescriptorId).toBe(DESCRIPTOR_ID);
        return Promise.resolve({
          kind: 'refreshed',
          accessTokenCiphertext: Buffer.from('refreshed-access-token'),
          refreshTokenCiphertext: record.refreshTokenCiphertext,
        });
      },
    })).resolves.toMatchObject({
      kind: 'refreshed',
      record: { integrationDescriptorId: DESCRIPTOR_ID },
    });
  });

  it('lists active user integrations and clones credential ciphertext', async () => {
    const row = userIntegrationRow();
    const chain = selectingOrderedChain([row]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    const rows = await store.listByUser(USER_ID, ['github']);
    rows[0]?.accessTokenCiphertext?.fill(0);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: row.id,
      userId: USER_ID,
      provider: 'github',
      externalAccountLabel: 'alice',
    });
    expect(row.accessTokenCiphertext).toEqual(Buffer.from(ENCRYPTED_ACCESS_TOKEN));
    expect(chain.limit).toBeUndefined();
  });

  it('returns more than 25 active provider integrations without truncation', async () => {
    const providers = Array.from(
      { length: 26 },
      (_, index) => `service-${String(index + 1).padStart(2, '0')}` as UserIntegrationRecord['provider'],
    );
    const rows = providers.map((provider, index) => userIntegrationRow({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      provider,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    }));
    const chain = selectingOrderedChain(rows);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.listByUser(USER_ID, providers)).resolves.toHaveLength(26);
    expect(chain.limit).toBeUndefined();
  });

  it('does not query when the current provider catalog is empty', async () => {
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.listByUser(USER_ID, [])).resolves.toEqual([]);
    expect(transaction.select).toBeUndefined();
  });

  it('finds one active provider integration for a user', async () => {
    const chain = selectingChain([userIntegrationRow()]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.findByProvider(USER_ID, 'github')).resolves.toMatchObject({
      provider: 'github',
      userId: USER_ID,
    });
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it('maps generic provider integrations with scopes-only permission details', async () => {
    const chain = selectingChain([userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    })]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.findByProvider(USER_ID, 'linear')).resolves.toMatchObject({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    });
  });

  it('uses scopes-only default permissions for generic provider error rows', async () => {
    transaction.update = jest.fn(() => returningChain([]));
    transaction.insert = jest.fn((table) => insertChain([{
      ...userIntegrationRow({
        provider: 'linear',
        authorizedPermissions: { scopes: [] },
        status: 'error',
        errorReason: 'provider_unavailable',
        accessTokenCiphertext: null,
        refreshTokenCiphertext: null,
        connectedAt: null,
      }),
      table,
    }]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.recordError({
      userId: USER_ID,
      provider: 'linear',
      expectedActiveRecordId: null,
      errorReason: 'provider_unavailable',
      occurredAt: NOW,
    })).resolves.toMatchObject({
      provider: 'linear',
      authorizedPermissions: { scopes: [] },
      status: 'error',
    });
  });

  it('preserves a concurrently active PostgreSQL integration when recording a first-link error', async () => {
    const active = userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
    });
    const insert = insertChain([]);
    const select = selectingChain([active]);
    transaction.insert = jest.fn(() => insert);
    transaction.select = jest.fn(() => select);
    transaction.update = jest.fn();
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.recordError({
      userId: USER_ID,
      provider: 'linear',
      expectedActiveRecordId: null,
      errorReason: 'token_exchange_failed',
      occurredAt: NOW,
    })).resolves.toMatchObject({
      id: active.id,
      status: 'connected',
      accessTokenCiphertext: active.accessTokenCiphertext,
    });
    expect(insert.onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(transaction.update).not.toHaveBeenCalled();
  });

  it('retains ciphertext while moving and claiming durable cleanup work', async () => {
    const leaseId = '00000000-0000-4000-8000-000000000301';
    const leaseExpiresAt = new Date(FIVE_MINUTES.getTime() + 60_000);
    const pendingRow = userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      status: 'cleanup_pending',
      errorReason: 'revocation_failed',
      cleanupAttemptCount: 0,
      cleanupNextAttemptAt: FIVE_MINUTES,
      revokedAt: FIVE_MINUTES,
    });
    const pending = returningChain([pendingRow]);
    const claimed = returningChain([{
      ...pendingRow,
      cleanupAttemptCount: 1,
      cleanupLeaseId: leaseId,
      cleanupLeaseExpiresAt: leaseExpiresAt,
    }]);
    transaction.update = jest.fn()
      .mockReturnValueOnce(pending)
      .mockReturnValueOnce(claimed);
    transaction.select = jest.fn(() => selectingChain([]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.beginCredentialCleanup({
      userId: USER_ID,
      provider: 'linear',
      expectedActiveRecordId: INTEGRATION_ID,
      revokedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      status: 'cleanup_pending',
      accessTokenCiphertext: Buffer.from(ENCRYPTED_ACCESS_TOKEN),
    });
    expect(pending.set).toHaveBeenCalledWith({
      status: 'cleanup_pending',
      errorReason: 'revocation_failed',
      cleanupAttemptCount: 0,
      cleanupNextAttemptAt: FIVE_MINUTES,
      cleanupLeaseId: null,
      cleanupLeaseExpiresAt: null,
      revokedAt: FIVE_MINUTES,
    });
    await expect(store.claimCredentialCleanup({
      userId: USER_ID,
      provider: 'linear',
      cleanupRecordId: INTEGRATION_ID,
      leaseId,
      attemptedAt: FIVE_MINUTES,
      leaseExpiresAt,
    })).resolves.toMatchObject({
      status: 'cleanup_pending',
      cleanupAttemptCount: 1,
      cleanupLeaseId: leaseId,
    });
    expect(claimed.set).toHaveBeenCalledWith(expect.objectContaining({
      cleanupLeaseId: leaseId,
      cleanupLeaseExpiresAt: leaseExpiresAt,
    }));
  });

  it('includes the legacy-marker branch in PostgreSQL abandonment', async () => {
    const abandonedMarker = userIntegrationRow({
      provider: 'linear',
      integrationDescriptorId: null,
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      status: 'cleanup_failed',
      errorReason: 'revocation_failed',
      revokedAt: FIVE_MINUTES,
    });
    const abandon = returningChain([abandonedMarker]);
    transaction.update = jest.fn(() => abandon);
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await store.abandonCredentialCleanupForUser({ userId: USER_ID });
    expect(abandon.set.mock.calls[0]?.[0]).not.toHaveProperty('errorReason');
    const predicateStrings = collectStrings(abandon.where.mock.calls[0]?.[0]);
    for (const expectedPredicatePart of [
      'cleanup_pending',
      'error',
      'revocation_failed',
    ]) {
      expect(predicateStrings).toContain(expectedPredicatePart);
    }
    expect([...predicateStrings].some(part => part.includes("<> 'github'"))).toBe(true);
  });

  it('locks an active integration before updating refreshed credentials', async () => {
    const updated = userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      accessTokenCiphertext: Buffer.from(FRESH_ACCESS_TOKEN),
      refreshTokenCiphertext: Buffer.from('fresh-refresh'),
      credentialKeyVersion: REFRESHED_KEY_VERSION,
      lastSyncAt: FIVE_MINUTES,
    });
    transaction.execute = jest.fn(() => Promise.resolve([userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE, 'write:issues'] },
      accessTokenCiphertext: Buffer.from('stale-access'),
      refreshTokenCiphertext: Buffer.from('stale-refresh'),
    })]));
    transaction.update = jest.fn(() => returningChain([updated]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.refresh({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: null,
      staleAccessTokenCiphertext: Buffer.from('stale-access'),
      refreshedAt: FIVE_MINUTES,
      refresh: () => Promise.resolve({
        kind: 'refreshed' as const,
        accessTokenCiphertext: Buffer.from(FRESH_ACCESS_TOKEN),
        refreshTokenCiphertext: Buffer.from('fresh-refresh'),
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        credentialKeyVersion: REFRESHED_KEY_VERSION,
      }),
    })).resolves.toMatchObject({
      kind: 'refreshed',
      record: {
        accessTokenCiphertext: Buffer.from(FRESH_ACCESS_TOKEN),
        authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
        credentialKeyVersion: REFRESHED_KEY_VERSION,
        lastSyncAt: FIVE_MINUTES,
      },
    });
    const lockSql = transaction.execute.mock.calls[0]?.[0] as { queryChunks?: readonly unknown[] };
    expect(JSON.stringify(lockSql.queryChunks)).toContain('FOR UPDATE');
    expect(sqlText(0)).toMatch(/LIMIT 1\s+FOR UPDATE/u);
    expect(transaction.update).toHaveBeenCalledTimes(1);
    const updateChain = transaction.update.mock.results[0]?.value as ReturnType<typeof returningChain>;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      lastSyncAt: FIVE_MINUTES,
    }));
  });

  it('reuses a row refreshed by an earlier locked caller', async () => {
    transaction.execute = jest.fn(() => Promise.resolve([userIntegrationRow({
      provider: 'linear',
      authorizedPermissions: { scopes: [READ_ISSUES_SCOPE] },
      accessTokenCiphertext: Buffer.from(FRESH_ACCESS_TOKEN),
      refreshTokenCiphertext: Buffer.from('fresh-refresh'),
    })]));
    const store = new PostgresUserIntegrationStore({} as DatabaseInstance);

    await expect(store.refresh({
      userId: USER_ID,
      provider: 'linear',
      integrationDescriptorId: null,
      staleAccessTokenCiphertext: Buffer.from('stale-access'),
      refreshedAt: FIVE_MINUTES,
      refresh: () => Promise.reject(new Error('refresh should not run')),
    })).resolves.toMatchObject({
      kind: 'reused',
      record: {
        accessTokenCiphertext: Buffer.from(FRESH_ACCESS_TOKEN),
      },
    });
    expect(transaction.update).toBeUndefined();
  });
});

describe('PostgresIntegrationDescriptorStore', () => {
  it('lists visible curated and BYO descriptors and clones encrypted secrets', async () => {
    const row = integrationDescriptorRow();
    const chain = selectingChain([row]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    const rows = await store.listVisible(USER_ID);
    rows[0]?.clientSecretCiphertext?.fill(0);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'gmail',
      ownership: 'byo',
      apiHosts: ['gmail.googleapis.com'],
    });
    expect(row.clientSecretCiphertext).toEqual(Buffer.from('encrypted-client-secret'));
  });

  it('keeps pre-client-ID OAuth descriptors readable as unconfigured metadata', async () => {
    const row = integrationDescriptorRow();
    const legacyOauth = { ...(row.oauth as Record<string, unknown>) };
    delete legacyOauth.clientId;
    transaction.select = jest.fn(() => selectingChain([{ ...row, oauth: legacyOauth }]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.listVisible(USER_ID)).resolves.toEqual([
      expect.objectContaining({
        provider: 'gmail',
        oauth: expect.objectContaining({ clientId: null }),
      }),
    ]);
  });

  it('prefers the curated descriptor when a user BYO descriptor is also visible', async () => {
    const chain = selectingChain([
      integrationDescriptorRow({
        id: '379b01dc-f92b-49f8-892d-77d37e525fb9',
        ownership: 'curated',
        ownerUserId: null,
        displayName: 'Curated Gmail',
      }),
      integrationDescriptorRow({ displayName: 'My Gmail' }),
    ]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.findVisibleByProvider(USER_ID, 'gmail')).resolves.toMatchObject({
      ownership: 'curated',
      ownerUserId: null,
      displayName: 'Curated Gmail',
    });
    expect(chain.orderBy).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it('atomically upserts BYO descriptors by owner/provider identity', async () => {
    const chain = insertChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => selectingChain([]));
    transaction.insert = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput())).resolves.toMatchObject({
      provider: 'gmail',
      ownerUserId: USER_ID,
    });
    expect(chain.onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
  });

  it('keeps descriptors with legacy private suffixes readable after host hardening', async () => {
    const row = integrationDescriptorRow({
      apiHosts: ['api.company.corp'],
      oauth: {
        ...integrationDescriptorRow().oauth as Record<string, unknown>,
        authorizationUrl: 'https://auth.company.corp/authorize',
        tokenUrl: 'https://auth.company.corp/token',
      },
    });
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.listVisible(USER_ID)).resolves.toEqual([
      expect.objectContaining({ id: DESCRIPTOR_ID, apiHosts: ['api.company.corp'] }),
    ]);
  });

  it('paginates visible descriptors and encodes the next (provider, id) cursor', async () => {
    const rows = [
      integrationDescriptorRow({ provider: 'svc-a', id: '00000000-0000-4000-8000-0000000000a1' }),
      integrationDescriptorRow({ provider: 'svc-b', id: '00000000-0000-4000-8000-0000000000a2' }),
      integrationDescriptorRow({ provider: 'svc-c', id: '00000000-0000-4000-8000-0000000000a3' }),
    ];
    const chain = selectingChain(rows);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    const page = await store.listVisiblePage(USER_ID, { limit: 2 });

    // limit+1 row probing: 3 rows back for limit 2 → one more page exists.
    expect(chain.limit).toHaveBeenCalledWith(3);
    expect(page.items.map(item => item.provider)).toEqual(['svc-a', 'svc-b']);
    expect(page.nextCursor).toBe('svc-b:00000000-0000-4000-8000-0000000000a2');
  });

  it('applies a keyset WHERE predicate carrying the decoded cursor', async () => {
    // Guards the keyset clause itself: without this, the gt/and/or predicate
    // could be deleted from the query and only the chain-mock happy path (which
    // ignores WHERE) would still pass — silently returning duplicate/missing
    // rows on page 2+. Assert the decoded cursor's provider AND id reach the
    // WHERE expression.
    const chain = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);
    const cursorId = '00000000-0000-4000-8000-0000000000a2';

    await store.listVisiblePage(USER_ID, { limit: 2, cursor: `svc-b:${cursorId}` });

    // Drizzle holds bound params inside the expression tree (not via
    // JSON.stringify); collect every string value reachable from the WHERE arg.
    const literals = collectStrings(chain.where.mock.calls[0]?.[0]);
    expect(literals).toContain('svc-b');
    expect(literals).toContain(cursorId);

    // And the no-cursor case's WHERE must NOT carry a cursor value (proves the
    // keyset branch is genuinely conditional, not always appended).
    const plainChain = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => plainChain);
    await store.listVisiblePage(USER_ID, { limit: 2 });
    expect(collectStrings(plainChain.where.mock.calls[0]?.[0])).not.toContain('svc-b');
  });

  it('rejects invalid pagination limits and cursors before querying', async () => {
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.listVisiblePage(USER_ID, { limit: 0 })).rejects.toThrow(ConsoleStoreValidationError);
    await expect(store.listVisiblePage(USER_ID, { limit: 101 })).rejects.toThrow(ConsoleStoreValidationError);
    await expect(store.listVisiblePage(USER_ID, { cursor: 'garbage' })).rejects.toThrow(ConsoleStoreValidationError);
    expect(transaction.select).toBeUndefined();
  });

  it('reselects and locks a concurrent descriptor winner before updating it', async () => {
    const initialRead = selectingChain([]);
    const concurrentWinner = selectingChain([integrationDescriptorRow()]);
    const insert = insertChain([]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(initialRead)
      .mockReturnValueOnce(concurrentWinner);
    transaction.insert = jest.fn(() => insert);
    transaction.update = jest.fn(() => returningChain([integrationDescriptorRow()]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput())).resolves.toMatchObject({
      provider: 'gmail',
      ownerUserId: USER_ID,
    });
    expect(insert.onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(2);
    expect(initialRead.for).toHaveBeenCalledWith('update');
    expect(concurrentWinner.for).toHaveBeenCalledWith('update');
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('atomically upserts curated descriptors by provider identity', async () => {
    const row = integrationDescriptorRow({ ownership: 'curated', ownerUserId: null });
    const chain = insertChain([row]);
    transaction.select = jest.fn(() => selectingChain([]));
    transaction.insert = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({
      ownership: 'curated',
      ownerUserId: null,
    }))).resolves.toMatchObject({ ownership: 'curated', ownerUserId: null });
    expect(chain.onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
  });

  it('invalidates callbacks and credential-free bindings before routing mutation', async () => {
    const descriptorLock = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(selectingChain([]));
    const retireBindings = returningChain([]);
    const updateDescriptor = returningChain([
      integrationDescriptorRow({ apiHosts: [ROUTED_API_HOST] }),
    ]);
    transaction.delete = jest.fn(() => deletingChain());
    transaction.update = jest.fn()
      .mockReturnValueOnce(retireBindings)
      .mockReturnValueOnce(updateDescriptor);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({ apiHosts: [ROUTED_API_HOST] })))
      .resolves.toMatchObject({ apiHosts: [ROUTED_API_HOST] });
    expect(descriptorLock.for).toHaveBeenCalledWith('update');
    expect(transaction.delete).toHaveBeenCalledTimes(1);
    expect(retireBindings.set).toHaveBeenCalledWith({
      status: 'revoked',
      errorReason: null,
      revokedAt: NOW,
    });
    expect(transaction.update).toHaveBeenCalledTimes(2);
  });

  it('blocks routing mutation instead of erasing revocable descriptor credentials', async () => {
    const descriptorLock = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(descriptorLock)
      .mockReturnValueOnce(selectingChain([{ id: 'credential-row' }]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({ apiHosts: [ROUTED_API_HOST] })))
      .rejects.toMatchObject({ code: 'integration_descriptor_credential_conflict' });
    expect(transaction.delete).toBeUndefined();
    expect(transaction.update).toBeUndefined();
  });

  it('permits display-only descriptor edits without consulting callback leases', async () => {
    const updated = integrationDescriptorRow({ displayName: 'Updated Gmail' });
    transaction.select = jest.fn(() => selectingChain([integrationDescriptorRow()]));
    transaction.update = jest.fn(() => returningChain([updated]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({ displayName: 'Updated Gmail' })))
      .resolves.toMatchObject({ displayName: 'Updated Gmail' });
    expect(transaction.select).toHaveBeenCalledTimes(1);
  });

  it('permits at-rest client-secret rewraps without invalidating descriptor bindings', async () => {
    const updated = integrationDescriptorRow({
      clientSecretCiphertext: Buffer.from('rewrapped-client-secret'),
      credentialKeyVersion: REFRESHED_KEY_VERSION,
    });
    transaction.select = jest.fn(() => selectingChain([integrationDescriptorRow()]));
    transaction.update = jest.fn(() => returningChain([updated]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({
      clientSecretCiphertext: Buffer.from('rewrapped-client-secret'),
      credentialKeyVersion: REFRESHED_KEY_VERSION,
    }))).resolves.toMatchObject({ credentialKeyVersion: REFRESHED_KEY_VERSION });
    expect(transaction.delete).toBeUndefined();
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('initializes only a proven-equal legacy secret revision without invalidating bindings', async () => {
    const legacy = integrationDescriptorRow({ clientSecretRevision: null });
    const initializedRevision = '00000000-0000-8000-8000-000000000202';
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([legacy]))
      .mockReturnValueOnce(selectingChain([]));
    transaction.update = jest.fn(() => returningChain([
      integrationDescriptorRow({ clientSecretRevision: initializedRevision }),
    ]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(
      integrationDescriptorInput({ clientSecretRevision: initializedRevision }),
      { initializeClientSecretRevision: true },
    )).resolves.toMatchObject({ clientSecretRevision: initializedRevision });
    expect(transaction.delete).toBeUndefined();
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('does not let revision initialization suppress another routing change', async () => {
    const legacy = integrationDescriptorRow({ clientSecretRevision: null });
    const initializedRevision = '00000000-0000-8000-8000-000000000202';
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([legacy]))
      .mockReturnValueOnce(selectingChain([]));
    transaction.delete = jest.fn(() => deletingChain());
    transaction.update = jest.fn()
      .mockReturnValueOnce(returningChain([]))
      .mockReturnValueOnce(returningChain([
        integrationDescriptorRow({
          apiHosts: ['rotated.example.com'],
          clientSecretRevision: initializedRevision,
        }),
      ]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(
      integrationDescriptorInput({
        apiHosts: ['rotated.example.com'],
        clientSecretRevision: initializedRevision,
      }),
      { initializeClientSecretRevision: true },
    )).resolves.toMatchObject({ clientSecretRevision: initializedRevision });
    expect(transaction.delete).toHaveBeenCalledTimes(1);
    expect(transaction.update).toHaveBeenCalledTimes(2);
  });

  it('rotates the logical client secret without retiring existing grants', async () => {
    const descriptorLock = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => descriptorLock);
    const updateDescriptor = returningChain([
      integrationDescriptorRow({ clientSecretRevision: '00000000-0000-4000-8000-000000000202' }),
    ]);
    transaction.delete = jest.fn(() => deletingChain());
    transaction.update = jest.fn(() => updateDescriptor);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({
      clientSecretRevision: '00000000-0000-4000-8000-000000000202',
    }))).resolves.toMatchObject({
      clientSecretRevision: '00000000-0000-4000-8000-000000000202',
    });
    expect(transaction.delete).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('updates promoted operations without retiring existing grants', async () => {
    const descriptorLock = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => descriptorLock);
    transaction.delete = jest.fn(() => deletingChain());
    transaction.update = jest.fn(() => returningChain([
      integrationDescriptorRow({
        operationPromotion: { operations: ['gmail.users.messages.send'] },
      }),
    ]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({
      operationPromotion: { operations: ['gmail.users.messages.send'] },
    }))).resolves.toMatchObject({
      operationPromotion: { operations: ['gmail.users.messages.send'] },
    });
    expect(transaction.delete).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('rejects descriptor inputs before writing', async () => {
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert(integrationDescriptorInput({
      apiHosts: ['127.0.0.1'],
    }))).rejects.toThrow(ConsoleStoreValidationError);
    expect(transaction.insert).toBeUndefined();
  });

  it('requires a client ID for new OAuth descriptor writes', async () => {
    const input = integrationDescriptorInput();
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.upsert({
      ...input,
      oauth: input.oauth ? { ...input.oauth, clientId: null } : null,
    })).rejects.toThrow('oauth.clientId is required');
    expect(transaction.insert).toBeUndefined();
  });

  it('finds descriptors by id only for the BYO owner', async () => {
    const chain = selectingChain([integrationDescriptorRow()]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.findById(DESCRIPTOR_ID, USER_ID)).resolves.toMatchObject({
      id: DESCRIPTOR_ID,
      ownership: 'byo',
      ownerUserId: USER_ID,
    });
    await expect(store.findById('not-a-uuid', USER_ID)).rejects.toThrow(ConsoleStoreValidationError);
    await expect(store.findById(DESCRIPTOR_ID, 'not-a-uuid')).rejects.toThrow(ConsoleStoreValidationError);
  });

  it('finds only deployment-owned curated descriptors by provider', async () => {
    const chain = selectingChain([integrationDescriptorRow({
      ownership: 'curated',
      ownerUserId: null,
    })]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.findCuratedByProvider('gmail')).resolves.toMatchObject({
      provider: 'gmail',
      ownership: 'curated',
      ownerUserId: null,
    });
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it('deletes descriptors owner-scoped and reports whether a row was removed', async () => {
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([{ id: DESCRIPTOR_ID }]))
      .mockReturnValueOnce(selectingChain([]));
    transaction.delete = jest.fn(() => deletingChain([{ id: DESCRIPTOR_ID }]));
    transaction.update = jest.fn(() => returningChain([]));
    const store = new PostgresIntegrationDescriptorStore({} as DatabaseInstance);

    await expect(store.delete(DESCRIPTOR_ID, USER_ID)).resolves.toBe(true);
    expect(transaction.delete).toHaveBeenCalledTimes(2);
    expect(transaction.update).toHaveBeenCalledTimes(1);

    transaction.select = jest.fn(() => selectingChain([]));
    transaction.delete = jest.fn(() => deletingChain([]));
    await expect(store.delete(DESCRIPTOR_ID, USER_ID)).resolves.toBe(false);
    await expect(store.delete('not-a-uuid', USER_ID)).rejects.toThrow(ConsoleStoreValidationError);
  });
});

describe('PostgresIntegrationOpenApiSpecStore', () => {
  it('finds specs by descriptor id and clones JSON content', async () => {
    const row = openApiSpecRow();
    const chain = selectingChain([row]);
    transaction.select = jest.fn(() => chain);
    const store = new PostgresIntegrationOpenApiSpecStore({} as DatabaseInstance);

    const found = await store.findByDescriptorId(DESCRIPTOR_ID);
    (found?.spec.paths as Record<string, unknown>).tampered = true;

    expect(found).toMatchObject({
      descriptorId: DESCRIPTOR_ID,
      specHash: SPEC_HASH,
    });
    expect(row.spec).toEqual({ openapi: '3.1.0', paths: {} });
  });

  it('atomically upserts OpenAPI specs by descriptor id', async () => {
    const chain = insertChain([openApiSpecRow()]);
    transaction.insert = jest.fn(() => chain);
    const store = new PostgresIntegrationOpenApiSpecStore({} as DatabaseInstance);

    await expect(store.upsert(openApiSpecInput())).resolves.toMatchObject({
      descriptorId: DESCRIPTOR_ID,
      specHash: SPEC_HASH,
    });
    expect(chain.onConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.anything(),
      set: expect.objectContaining({ specHash: SPEC_HASH, updatedAt: NOW }),
    }));
    expect(transaction.select).toBeUndefined();
  });

  it('rejects invalid specs before writing', async () => {
    const store = new PostgresIntegrationOpenApiSpecStore({} as DatabaseInstance);

    await expect(store.upsert(openApiSpecInput({
      spec: { openapi: '3.1.0' },
    }))).rejects.toThrow(ConsoleStoreValidationError);
    expect(transaction.insert).toBeUndefined();
  });

  it('deletes specs by descriptor id and reports whether one existed', async () => {
    transaction.delete = jest.fn(() => deletingChain([{ id: SPEC_ID }]));
    const store = new PostgresIntegrationOpenApiSpecStore({} as DatabaseInstance);

    await expect(store.deleteByDescriptorId(DESCRIPTOR_ID)).resolves.toBe(true);

    transaction.delete = jest.fn(() => deletingChain([]));
    await expect(store.deleteByDescriptorId(DESCRIPTOR_ID)).resolves.toBe(false);
    await expect(store.deleteByDescriptorId('not-a-uuid')).rejects.toThrow(ConsoleStoreValidationError);
  });
});

describe('PostgresPortfolioSyncJobStore', () => {
  it('creates and finds owner-scoped portfolio sync jobs', async () => {
    const row = portfolioSyncJobRow();
    transaction.insert = jest.fn(() => insertChain([row]));
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresPortfolioSyncJobStore({} as DatabaseInstance);

    await expect(store.create({
      userId: USER_ID,
      integrationId: row.integrationId,
      direction: 'pull',
      conflictPolicy: 'fail',
      createdAt: NOW,
    })).resolves.toMatchObject({
      id: row.id,
      userId: USER_ID,
      status: 'queued',
    });
    await expect(store.findById(USER_ID, row.id)).resolves.toMatchObject({
      id: row.id,
      userId: USER_ID,
    });
  });

  it('maps pending-job unique violations to an already-pending error', async () => {
    transaction.insert = jest.fn(() => {
      throw Object.assign(new Error('duplicate'), { code: '23505' });
    });
    const store = new PostgresPortfolioSyncJobStore({} as DatabaseInstance);

    await expect(store.create({
      userId: USER_ID,
      integrationId: INTEGRATION_ID,
      direction: 'pull',
      conflictPolicy: 'fail',
      createdAt: NOW,
    })).rejects.toThrow(PortfolioSyncAlreadyPendingError);
  });

  it('claims queued jobs with one atomic skip-locked update', async () => {
    const running = portfolioSyncJobRow({
      status: 'running',
      claimVersion: 1,
      claimedByWorkerId: 'worker-1',
      leaseUntil: FIVE_MINUTES,
      attemptCount: 1,
      startedAt: NOW,
    });
    transaction.execute = jest.fn(() => Promise.resolve([running]));
    const store = new PostgresPortfolioSyncJobStore({} as DatabaseInstance);

    await expect(store.claimNext({
      workerId: 'worker-1',
      leaseUntil: FIVE_MINUTES,
      now: NOW,
    })).resolves.toMatchObject({
      status: 'running',
      claimVersion: 1,
      claimedByWorkerId: 'worker-1',
    });
    expect(transaction.execute).toHaveBeenCalledWith(expect.objectContaining({
      queryChunks: expect.any(Array),
    }));
    expect(sqlText(0)).toMatch(/LIMIT 1\s+FOR UPDATE SKIP LOCKED/u);
  });

  it('returns null when atomic claim finds no eligible job', async () => {
    transaction.execute = jest.fn(() => Promise.resolve([]));
    const store = new PostgresPortfolioSyncJobStore({} as DatabaseInstance);

    await expect(store.claimNext({
      workerId: 'worker-1',
      leaseUntil: FIVE_MINUTES,
      now: NOW,
    })).resolves.toBeNull();
  });

  it('rejects stale completion and updates renew/fail rows through fenced predicates', async () => {
    const queued = portfolioSyncJobRow();
    const running = portfolioSyncJobRow({
      status: 'running',
      claimVersion: 1,
      claimedByWorkerId: 'worker-1',
      leaseUntil: FIVE_MINUTES,
      attemptCount: 1,
      startedAt: NOW,
    });
    const failed = portfolioSyncJobRow({
      ...running,
      status: 'failed',
      claimedByWorkerId: null,
      leaseUntil: null,
      resultSummary: { failed: 1 },
      operationalErrorCode: 'provider_unavailable',
      completedAt: FIVE_MINUTES,
    });
    transaction.update = jest.fn(() => returningChain([]));
    const store = new PostgresPortfolioSyncJobStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.complete({
      jobId: queued.id,
      claimVersion: 0,
      resultSummary: { imported: 1 },
      completedAt: FIVE_MINUTES,
    })).resolves.toBeNull();

    transaction.update = jest.fn(() => returningChain([running]));
    await expect(store.renewLease({
      jobId: queued.id,
      claimVersion: 1,
      workerId: 'worker-1',
      leaseUntil: THIRTY_MINUTES,
      now: NOW,
    })).resolves.toBe(true);

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.renewLease({
      jobId: queued.id,
      claimVersion: 1,
      workerId: 'worker-1',
      leaseUntil: THIRTY_MINUTES,
      now: FIVE_MINUTES,
    })).resolves.toBe(false);

    transaction.update = jest.fn(() => returningChain([failed]));
    await expect(store.fail({
      jobId: queued.id,
      claimVersion: 1,
      operationalErrorCode: 'provider_unavailable',
      resultSummary: { failed: 1 },
      completedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      status: 'failed',
      operationalErrorCode: 'provider_unavailable',
    });
  });
});

describe('PostgresIdempotencyStore', () => {
  it('returns ownership of a newly inserted pending claim', async () => {
    const deleting = { where: jest.fn(() => Promise.resolve([])) };
    const pendingInsert = {
      onConflictDoNothing: jest.fn(() => ({
        returning: jest.fn(() => Promise.resolve([{}])),
      })),
    };
    const inserting = { values: jest.fn(() => pendingInsert) };
    transaction.delete = jest.fn(() => deleting);
    transaction.insert = jest.fn(() => inserting);
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);

    const result = await store.claim(idempotencyIdentity());

    expect(result).toMatchObject({
      kind: 'claimed',
      claim: idempotencyIdentity(),
    });
    expect(result.kind === 'claimed' && result.claim.claimId)
      .toMatch(/^[0-9a-f-]{36}$/);
    expect(inserting.values).toHaveBeenCalledWith(expect.objectContaining({
      state: 'pending',
      responseStatus: null,
      responseBodyPresent: null,
      responseBody: null,
    }));
  });

  it('reports a typed conflict if the winning record is no longer visible after insert conflict', async () => {
    const deleting = { where: jest.fn(() => Promise.resolve([])) };
    const inserting = {
      values: jest.fn(() => ({
        onConflictDoNothing: jest.fn(() => ({
          returning: jest.fn(() => Promise.resolve([])),
        })),
      })),
    };
    transaction.delete = jest.fn(() => deleting);
    transaction.insert = jest.fn(() => inserting);
    transaction.select = jest.fn(() => selectingChain([]));
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);

    await expect(store.claim(idempotencyIdentity())).rejects.toThrow(ConsoleStoreConflictError);
  });

  it('clones retained response state returned from PostgreSQL', async () => {
    const row = {
      ...idempotencyRecord(),
      responseStatus: 200,
      responseBodyPresent: true,
      responseBody: { ok: true },
    };
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);

    const returned = await store.find(hash(1), row.idempotencyKey, FOUR_MINUTES);
    returned?.requestFingerprint.fill(0);
    (returned?.responseBody as { ok: boolean }).ok = false;

    expect(row.requestFingerprint).toEqual(hash(7));
    expect(row.responseBody).toEqual({ ok: true });
  });

  it('rejects corrupt completed rows and counts deleted expired responses', async () => {
    transaction.select = jest.fn(() => selectingChain([{
      ...idempotencyRecord(),
      httpMethod: 'GET',
    }]));
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);
    await expect(store.find(hash(1), idempotencyRecord().idempotencyKey, FOUR_MINUTES))
      .rejects.toThrow(ConsoleStoreValidationError);

    transaction.delete = jest.fn(() => returningChain([{ idempotencyKey: idempotencyRecord().idempotencyKey }]));
    await expect(store.sweepExpired(ONE_HOUR)).resolves.toBe(1);
  });

  it('completes only the active pending claim token', async () => {
    const completed = idempotencyRecord();
    transaction.update = jest.fn(() => returningChain([completed]));
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);

    await expect(store.complete(idempotencyClaim(), {
      responseStatus: 204,
      responseBodyPresent: false,
      responseBody: null,
    })).resolves.toMatchObject({ state: 'completed', responseStatus: 204 });
  });

  it('rejects corrupt pending rows read during an insert conflict', async () => {
    transaction.delete = jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) }));
    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => ({
        onConflictDoNothing: jest.fn(() => ({
          returning: jest.fn(() => Promise.resolve([])),
        })),
      })),
    }));
    transaction.select = jest.fn(() => selectingChain([{
      ...idempotencyClaim(),
      state: 'pending',
      httpMethod: 'GET',
      responseStatus: null,
      responseBodyPresent: null,
      responseBody: null,
    }]));
    const store = new PostgresIdempotencyStore({} as DatabaseInstance);

    await expect(store.claim(idempotencyIdentity())).rejects.toThrow(ConsoleStoreValidationError);
  });
});

describe('PostgresConsoleFactorStore', () => {
  it('normalizes duplicate active TOTP inserts to a store conflict', async () => {
    const conflict = Object.assign(new Error('duplicate'), { code: '23505' });
    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => Promise.reject(conflict)),
    }));
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    await expect(store.createTotpFactor(factorRow(), [hash(11)])).rejects.toThrow(ConsoleStoreConflictError);
  });

  it('returns status-only active factor projection', async () => {
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([{
        factorId: '22222222-2222-4222-8222-222222222222',
        factorType: 'totp',
        enrolledAt: NOW,
        disabledAt: null,
        lastUsedAt: FIVE_MINUTES,
      }]))
      .mockReturnValueOnce(selectingChain([{ count: 2 }]));
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    await expect(store.getTotpStatus(USER_ID)).resolves.toEqual({
      enrolled: true,
      factorType: 'totp',
      enrolledAt: NOW,
      disabledAt: null,
      lastUsedAt: FIVE_MINUTES,
      backupCodesRemaining: 2,
    });
  });

  it('falls back to latest disabled factor metadata when no active factor exists', async () => {
    const activeChain = selectingChain([]);
    const disabledChain = selectingChain([{
      factorType: 'totp',
      enrolledAt: NOW,
      disabledAt: FIVE_MINUTES,
      lastUsedAt: FOUR_MINUTES,
    }]);
    transaction.select = jest.fn()
      .mockReturnValueOnce(activeChain)
      .mockReturnValueOnce(disabledChain);
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    await expect(store.getTotpStatus(USER_ID)).resolves.toEqual({
      enrolled: false,
      factorType: 'totp',
      enrolledAt: NOW,
      disabledAt: FIVE_MINUTES,
      lastUsedAt: FOUR_MINUTES,
      backupCodesRemaining: 0,
    });
    expect(disabledChain.orderBy).toHaveBeenCalledWith(desc(accountFactors.disabledAt));
  });

  it('returns empty status when no active or disabled factor exists', async () => {
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([]))
      .mockReturnValueOnce(selectingChain([]));
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    await expect(store.getTotpStatus(USER_ID)).resolves.toEqual({
      enrolled: false,
      factorType: null,
      enrolledAt: null,
      disabledAt: null,
      lastUsedAt: null,
      backupCodesRemaining: 0,
    });
  });

  it('clones AS-only active factor material from PostgreSQL', async () => {
    const row = factorRow();
    transaction.select = jest.fn(() => selectingChain([row]));
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    const returned = await store.getActiveTotpFactorForAs(USER_ID);
    returned?.secretCiphertext.fill(0);

    expect(row.secretCiphertext).toEqual(Buffer.from('encrypted-totp-seed'));
  });

  it('rejects corrupt factor rows with an explicit null-ciphertext error', async () => {
    transaction.select = jest.fn(() => selectingChain([factorRow({ secretCiphertext: null })]));
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);

    await expect(store.getActiveTotpFactorForAs(USER_ID))
      .rejects.toThrow('unexpected NULL ciphertext for active TOTP factor row');
  });

  it('conditionally updates factor use and rejects non-matching use attempts', async () => {
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([{ factorId: factorRow().factorId }]));
    await expect(store.markTotpUsed(USER_ID, factorRow().factorId, FIVE_MINUTES)).resolves.toBe(true);

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.markTotpUsed(USER_ID, '7acb0d42-8772-4326-a08f-f816b59fc176', FIVE_MINUTES)).resolves.toBe(false);
    await expect(store.markTotpUsed(USER_ID, factorRow().factorId, BEFORE_NOW)).resolves.toBe(false);
  });

  it('consumes a matching active backup code once', async () => {
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);
    const chain = returningChain([{ codeId: '7acb0d42-8772-4326-a08f-f816b59fc176' }]);
    transaction.update = jest.fn(() => chain);

    await expect(store.consumeBackupCode(USER_ID, factorRow().factorId, hash(11), FIVE_MINUTES)).resolves.toBe(true);
    expect(chain.set).toHaveBeenCalledWith({ usedAt: FIVE_MINUTES });
    const { sql, params } = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as SQL);
    expect(sql).toContain('"account_factor_backup_codes"."used_at" is null');
    expect(sql).toContain('"account_factors"."enrolled_at" <= ');
    expect(params.filter(param => param === FIVE_MINUTES.toISOString())).toHaveLength(2);
    expect(params.some(param => param instanceof Date)).toBe(false);

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.consumeBackupCode(USER_ID, factorRow().factorId, hash(11), FIVE_MINUTES)).resolves.toBe(false);
  });

  it('does not consume backup codes for inactive, foreign, or not-yet-created factors', async () => {
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([]));

    await expect(store.consumeBackupCode(USER_ID, factorRow().factorId, hash(11), FIVE_MINUTES)).resolves.toBe(false);
    await expect(store.consumeBackupCode(USER_ID, factorRow().factorId, hash(11), BEFORE_NOW)).resolves.toBe(false);
  });

  it('disables with a matching backup code in one transactional store operation', async () => {
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);
    transaction.update = jest.fn()
      .mockReturnValueOnce(returningChain([{ codeId: '7acb0d42-8772-4326-a08f-f816b59fc176' }]))
      .mockReturnValueOnce(returningChain([{ factorId: factorRow().factorId }]));

    await expect(store.disableActiveTotpWithBackupCode(USER_ID, factorRow().factorId, hash(11), FIVE_MINUTES))
      .resolves.toBe(true);
    expect(transaction.update).toHaveBeenCalledTimes(2);
  });

  it('conditionally disables active TOTP and permits re-enrollment after disable', async () => {
    const store = new PostgresConsoleFactorStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([{ factorId: factorRow().factorId }]));
    await expect(store.disableActiveTotp(USER_ID, FIVE_MINUTES)).resolves.toBe(true);

    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => Promise.resolve()),
    }));
    await expect(store.createTotpFactor(factorRow({
      factorId: '7acb0d42-8772-4326-a08f-f816b59fc176',
      enrolledAt: FIVE_MINUTES,
    }), [hash(11), hash(12)])).resolves.toBeUndefined();

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.disableActiveTotp(USER_ID, FIVE_MINUTES)).resolves.toBe(false);
    await expect(store.disableActiveTotp(USER_ID, BEFORE_NOW)).resolves.toBe(false);
  });
});

describe('PostgresConsoleIdentityResolver', () => {
  it('returns the canonical security state with roles from user_admin_roles', async () => {
    // The resolver does two selects: the principal (sub→user), then the active
    // roles from user_admin_roles (the authoritative per-user role store).
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([{
        sub: PRIMARY_SUB,
        userId: USER_ID,
        disabledAt: null,
        authzVersion: 4,
      }]))
      .mockReturnValueOnce(selectingOrderedChain([{ role: 'admin' }]));
    const resolver = new PostgresConsoleIdentityResolver({} as DatabaseInstance);

    await expect(resolver.resolveEnabledPrincipal(PRIMARY_SUB)).resolves.toEqual({
      sub: PRIMARY_SUB,
      userId: USER_ID,
      disabledAt: null,
      authzVersion: 4,
      roles: ['admin'],
    });
  });
});

describe('PostgresConsoleAccountAdminStore', () => {
  it('encodes the principal directory cursor as an ISO timestamp', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.execute = jest.fn().mockResolvedValue([]);

    await store.listPrincipals({ after: { createdAt: FIVE_MINUTES, userId: USER_ID } });

    const { sql, params } = new PgDialect().sqlToQuery(transaction.execute.mock.calls[0][0] as SQL);
    expect(sql).toMatch(/\(u\.created_at, u\.id\) > \(\$\d+::timestamptz, \$\d+::uuid\)/);
    expect(params).toEqual(expect.arrayContaining([FIVE_MINUTES.toISOString(), USER_ID]));
    expect(params.some(param => param instanceof Date)).toBe(false);
  });

  it('encodes the unlinked identity cursor as an ISO timestamp', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    const chain = selectingChain([]);
    transaction.select = jest.fn(() => chain);

    await store.listUnlinkedIdentities({ after: { createdAt: FIVE_MINUTES, sub: PRIMARY_SUB } });

    const { sql, params } = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as SQL);
    expect(sql).toContain('> ($1::timestamptz, $2)');
    expect(params).toEqual([FIVE_MINUTES.toISOString(), PRIMARY_SUB]);
    expect(params.some(param => param instanceof Date)).toBe(false);
  });

  it('writes role grants through the role table and bumps principal authz version', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.insert = jest.fn(() => insertChain([roleRow()]));
    transaction.update = jest.fn(() => returningChain([]));

    await expect(store.grantRole({
      userId: USER_ID,
      role: 'account_admin',
      grantedByUserId: SECOND_USER_ID,
      grantedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({ userId: USER_ID, role: 'account_admin' });

    expect(transaction.insert).toHaveBeenCalledTimes(1);
    expect(transaction.update).toHaveBeenCalledTimes(1);
  });

  it('translates duplicate role grants to a store conflict', async () => {
    const unique = Object.assign(new Error('duplicate'), { code: '23505' });
    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => ({
        returning: jest.fn(() => Promise.reject(unique)),
      })),
    }));
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);

    await expect(store.grantRole({
      userId: USER_ID,
      role: 'account_admin',
      grantedByUserId: SECOND_USER_ID,
      grantedAt: FIVE_MINUTES,
    })).rejects.toThrow(ConsoleStoreConflictError);
  });

  it('revokes account-admin roles through an atomic orphan-checked statement', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([roleMutationRow({ revokedAt: FIVE_MINUTES, revokedByUserId: SECOND_USER_ID })]);
    transaction.update = jest.fn();

    await expect(store.revokeRole({
      userId: USER_ID,
      role: 'account_admin',
      revokedByUserId: SECOND_USER_ID,
      revokedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({ revokedAt: FIVE_MINUTES });

    expect(transaction.execute).toHaveBeenCalledTimes(1);
    expect(transaction.update).not.toHaveBeenCalled();
  });

  it('revokes non-account-admin roles and bumps authz version in one system transaction', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.update = jest.fn()
      .mockReturnValueOnce(returningChain([roleRow({
        role: 'operator',
        revokedAt: FIVE_MINUTES,
        revokedByUserId: SECOND_USER_ID,
      })]))
      .mockReturnValueOnce(returningChain([]));

    await expect(store.revokeRole({
      userId: USER_ID,
      role: 'operator',
      revokedByUserId: SECOND_USER_ID,
      revokedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({ revokedAt: FIVE_MINUTES });
    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.update).toHaveBeenCalledTimes(2);
  });

  it('returns null for no-op role and principal state changes', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.revokeRole({
      userId: USER_ID,
      role: 'operator',
      revokedByUserId: SECOND_USER_ID,
      revokedAt: FIVE_MINUTES,
    })).resolves.toBeNull();

    transaction.execute = jest.fn(() => Promise.resolve([]));
    await expect(store.disablePrincipal({ userId: USER_ID, disabledAt: FIVE_MINUTES })).resolves.toBeNull();
    await expect(store.enablePrincipal({ userId: USER_ID, enabledAt: THIRTY_MINUTES })).resolves.toBeNull();
  });

  it('counts enabled account administrators', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.execute = jest.fn(() => Promise.resolve([{ count: '2' }]));
    await expect(store.countEnabledAccountsAdmins()).resolves.toBe(2);
  });

  it('bumps authz_version when disabling and enabling principals', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.execute = jest.fn(() => Promise.resolve([{ userId: USER_ID, authzVersion: '2', disabledAt: FIVE_MINUTES }]));

    await expect(store.disablePrincipal({ userId: USER_ID, disabledAt: FIVE_MINUTES }))
      .resolves.toEqual({ userId: USER_ID, authzVersion: 2, disabledAt: FIVE_MINUTES, changedAt: FIVE_MINUTES });

    transaction.update = jest.fn(() => returningChain([{ userId: USER_ID, authzVersion: 3, disabledAt: null }]));
    await expect(store.enablePrincipal({ userId: USER_ID, enabledAt: THIRTY_MINUTES }))
      .resolves.toEqual({ userId: USER_ID, authzVersion: 3, disabledAt: null, changedAt: THIRTY_MINUTES });
  });

  it('projects account directory rows without private content', async () => {
    const row = principalProjectionRow();
    transaction.execute = jest.fn(() => Promise.resolve([row]));
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);

    await expect(store.listPrincipals({ sub: PRIMARY_SUB, limit: 20 })).resolves.toEqual({
      items: [{
        userId: USER_ID,
        primarySub: PRIMARY_SUB,
        username: 'alice',
        displayName: 'Alice',
        email: ALICE_EMAIL,
        emailVerified: true,
        authMethods: ['github'],
        roles: ['account_admin'],
        disabledAt: null,
        createdAt: NOW,
        lastLoginAt: FIVE_MINUTES,
        adminFactorEnrolled: true,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
        authzVersion: 3,
      }],
      nextCursor: null,
    });

    transaction.execute = jest.fn(() => Promise.resolve([principalProjectionRow({ roles: ['unknown'] })]));
    await expect(store.findPrincipal(USER_ID)).rejects.toThrow('unknown administrative role');

    transaction.execute = jest.fn(() => Promise.resolve([row]));
    await expect(store.findPrincipalByAccountCorrelationId(ACCOUNT_CORRELATION_ID))
      .resolves.toMatchObject({ userId: USER_ID, accountCorrelationId: ACCOUNT_CORRELATION_ID });
  });

  it('updates principal display name before re-projecting account metadata', async () => {
    const store = new PostgresConsoleAccountAdminStore({} as DatabaseInstance);
    transaction.update = jest.fn(() => returningChain([{ id: USER_ID }]));
    transaction.execute = jest.fn(() => Promise.resolve([principalProjectionRow({ display_name: 'Alice Console' })]));

    await expect(store.updatePrincipalProfile({
      userId: USER_ID,
      displayName: 'Alice Console',
      updatedAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      userId: USER_ID,
      displayName: 'Alice Console',
    });
    expect(transaction.update).toHaveBeenCalledTimes(1);
    expect(transaction.execute).toHaveBeenCalledTimes(1);

    transaction.update = jest.fn(() => returningChain([]));
    await expect(store.updatePrincipalProfile({
      userId: USER_ID,
      displayName: null,
      updatedAt: FIVE_MINUTES,
    })).resolves.toBeNull();
  });
});

describe('PostgresConsoleSecurityInvalidationStore', () => {
  it('appends invalidation events and lists them by durable sequence', async () => {
    const row = {
      sequenceId: 7,
      eventId: 'e6174fd8-f6ef-4286-8bd2-3f3eb30194c1',
      kind: 'principal_disabled' as const,
      urgency: 'acknowledged' as const,
      userId: USER_ID,
      consoleSessionIdHash: null,
      authzVersion: 2,
      reason: 'admin_disabled',
      payload: { revokedSessions: 1 },
      createdAt: FIVE_MINUTES,
      createdByUserId: SECOND_USER_ID,
    };
    const store = new PostgresConsoleSecurityInvalidationStore({} as DatabaseInstance);
    transaction.insert = jest.fn(() => insertChain([row]));

    await expect(store.appendEvent({
      kind: 'principal_disabled',
      urgency: 'acknowledged',
      userId: USER_ID,
      authzVersion: 2,
      reason: 'admin_disabled',
      payload: { revokedSessions: 1 },
      createdAt: FIVE_MINUTES,
      createdByUserId: SECOND_USER_ID,
    })).resolves.toMatchObject({ sequenceId: 7, eventId: row.eventId });

    transaction.select = jest.fn(() => selectingChain([row]));
    await expect(store.listEventsAfter(6, 10)).resolves.toHaveLength(1);
  });

  it('records monotonic cursors, live leases, and acknowledgements with upserts', async () => {
    const store = new PostgresConsoleSecurityInvalidationStore({} as DatabaseInstance);
    const cursorChain = insertChain();
    const leaseChain = insertChain();
    const ackChain = insertChain([{ commandId: RUNTIME_COMMAND_ID }]);
    transaction.insert = jest.fn()
      .mockReturnValueOnce(cursorChain)
      .mockReturnValueOnce(leaseChain)
      .mockReturnValueOnce(ackChain);

    await expect(store.recordReplicaCursor('replica-a', 7, FIVE_MINUTES)).resolves.toBeUndefined();
    await expect(store.acquireReplicaLease({
      replicaId: 'replica-a',
      renewedAt: FIVE_MINUTES,
      leaseUntil: THIRTY_MINUTES,
    })).resolves.toBeUndefined();
    await expect(store.acknowledgeEvent(
      'e6174fd8-f6ef-4286-8bd2-3f3eb30194c1',
      'replica-a',
      THIRTY_MINUTES,
    )).resolves.toBeUndefined();

    expect(transaction.insert).toHaveBeenCalledTimes(3);
    expect(cursorChain.onConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
      set: expect.objectContaining({ lastSequenceId: expect.anything() }),
    }));
    expect(ackChain.onConflictDoNothing).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.any(Array),
    }));
    expect(ackChain.onConflictDoUpdate).not.toHaveBeenCalled();
  });

  it('reads cursors, live replicas, and acknowledgement IDs', async () => {
    const store = new PostgresConsoleSecurityInvalidationStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([]))
      .mockReturnValueOnce(selectingChain([{ lastSequenceId: 12 }]))
      .mockReturnValueOnce(selectingOrderedChain([{ replicaId: 'replica-a' }, { replicaId: 'replica-b' }]))
      .mockReturnValueOnce(selectingOrderedChain([{ replicaId: 'replica-b' }]));

    await expect(store.getReplicaCursor('replica-a')).resolves.toBe(0);
    await expect(store.getReplicaCursor('replica-a')).resolves.toBe(12);
    await expect(store.listLiveReplicaIds(FIVE_MINUTES)).resolves.toEqual(['replica-a', 'replica-b']);
    await expect(store.listAcknowledgedReplicaIds('e6174fd8-f6ef-4286-8bd2-3f3eb30194c1'))
      .resolves.toEqual(['replica-b']);
  });
});

describe('PostgresRuntimeSessionControlStore', () => {
  const presenceRow = {
    sessionId: RUNTIME_SESSION_ID,
    userId: USER_ID,
    accountCorrelationId: ACCOUNT_CORRELATION_ID,
    replicaId: 'replica-a',
    transport: 'streamable-http' as const,
    clientName: 'Dollhouse CLI',
    clientVersion: '1.0.0',
    startedAt: NOW,
    lastActiveAt: FIVE_MINUTES,
    requestCount: 3,
    errorCount: 1,
    leaseUntil: THIRTY_MINUTES,
    status: 'active' as const,
    closedAt: null,
  };
  const commandRow = {
    commandId: RUNTIME_COMMAND_ID,
    kind: 'terminate_session',
    sessionId: RUNTIME_SESSION_ID,
    targetReplicaId: 'replica-a',
    reason: 'admin_terminated' as const,
    requestedAt: NOW,
    requestedByKind: 'admin' as const,
    requestedByUserId: SECOND_USER_ID,
    invalidationEventId: null,
  };
  const ackRow = {
    commandId: RUNTIME_COMMAND_ID,
    replicaId: 'replica-a',
    acknowledgedAt: FIVE_MINUTES,
    result: 'terminated' as const,
    errorCode: null,
  };

  it('upserts runtime presence and maps heartbeat/closing updates', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    const registerChain = insertChain([presenceRow]);
    const heartbeatChain = returningChain([presenceRow]);
    const closingChain = returningChain([{ ...presenceRow, status: 'closing', closedAt: THIRTY_MINUTES }]);
    transaction.insert = jest.fn(() => registerChain);
    transaction.update = jest.fn()
      .mockReturnValueOnce(heartbeatChain)
      .mockReturnValueOnce(closingChain);

    await expect(store.registerPresence({
      sessionId: RUNTIME_SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      replicaId: 'replica-a',
      transport: 'streamable-http',
      clientInfo: { name: 'Dollhouse CLI', version: '1.0.0' },
      startedAt: NOW,
      lastActiveAt: NOW,
      leaseUntil: FIVE_MINUTES,
    })).resolves.toMatchObject({
      sessionId: RUNTIME_SESSION_ID,
      clientInfo: { name: 'Dollhouse CLI', version: '1.0.0' },
    });
    await expect(store.heartbeatPresence({
      sessionId: RUNTIME_SESSION_ID,
      replicaId: 'replica-a',
      lastActiveAt: FIVE_MINUTES,
      requestCount: 3,
      errorCount: 1,
      leaseUntil: THIRTY_MINUTES,
    })).resolves.toMatchObject({ kind: 'updated', presence: { requestCount: 3, errorCount: 1 } });
    await expect(store.markPresenceClosing(RUNTIME_SESSION_ID, THIRTY_MINUTES))
      .resolves.toMatchObject({ status: 'closing', closedAt: THIRTY_MINUTES });

    expect(registerChain.onConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
      set: expect.objectContaining({ sessionId: RUNTIME_SESSION_ID }),
    }));
    expect(transaction.update).toHaveBeenCalledTimes(2);
  });

  it('reads runtime presence for self/admin/operator projections', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([presenceRow]))
      .mockReturnValueOnce(selectingChain([presenceRow]))
      .mockReturnValueOnce(selectingChain([presenceRow]));

    await expect(store.findPresence(RUNTIME_SESSION_ID, NOW)).resolves.toMatchObject({ sessionId: RUNTIME_SESSION_ID });
    await expect(store.listPresenceByUser(USER_ID, { now: NOW })).resolves.toHaveLength(1);
    expect((await store.listOperationalPresence({ now: NOW })).items).toHaveLength(1);
  });

  it('counts active runtime presence for a user via uncapped aggregate query', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    const countChain: Record<string, jest.Mock> = {};
    countChain.from = jest.fn(() => countChain);
    countChain.where = jest.fn(() => Promise.resolve([{ count: 2000 }]));
    countChain.limit = jest.fn(() => {
      throw new Error('countActivePresenceByUser must not apply a row limit');
    });
    transaction.select = jest.fn().mockReturnValueOnce(countChain);

    await expect(store.countActivePresenceByUser(USER_ID, NOW)).resolves.toBe(2000);
    expect(countChain.where).toHaveBeenCalledTimes(1);
    expect(countChain.limit).not.toHaveBeenCalled();
    const whereSql = new PgDialect().sqlToQuery(countChain.where.mock.calls[0][0] as SQL).sql;
    expect(whereSql).toContain('"closed_at" is null');
    expect(whereSql).toContain('"status" =');
  });

  it('reads recorded presence without hiding closed or expired ownership evidence', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([{
        ...presenceRow,
        status: 'closing',
        closedAt: THIRTY_MINUTES,
        leaseUntil: BEFORE_NOW,
      }]))
      .mockReturnValueOnce(selectingChain([]));

    await expect(store.findRecordedPresence(RUNTIME_SESSION_ID)).resolves.toMatchObject({
      sessionId: RUNTIME_SESSION_ID,
      status: 'closing',
      leaseUntil: BEFORE_NOW,
    });
    await expect(store.findRecordedPresence('mcp-session-missing')).resolves.toBeNull();
  });

  it('sweeps stale runtime presence rows', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    transaction.select = jest.fn(() => selectingChain([]));
    transaction.delete = jest.fn(() => returningChain([{ sessionId: RUNTIME_SESSION_ID }]));

    await expect(store.sweepStalePresence(ONE_HOUR)).resolves.toBe(1);

    expect(transaction.delete).toHaveBeenCalledTimes(1);
  });

  it('creates runtime termination commands and idempotent acknowledgements', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    const commandChain = insertChain([commandRow]);
    const ackChain = insertChain([{ commandId: RUNTIME_COMMAND_ID }]);
    transaction.insert = jest.fn()
      .mockReturnValueOnce(commandChain)
      .mockReturnValueOnce(ackChain);

    await expect(store.createTerminationCommand({
      commandId: RUNTIME_COMMAND_ID,
      sessionId: RUNTIME_SESSION_ID,
      targetReplicaId: 'replica-a',
      reason: 'admin_terminated',
      requestedAt: NOW,
      requestedBy: { kind: 'admin', userId: SECOND_USER_ID },
    })).resolves.toMatchObject({
      commandId: RUNTIME_COMMAND_ID,
      requestedBy: { kind: 'admin', userId: SECOND_USER_ID },
    });
    await expect(store.acknowledgeCommand({
      commandId: RUNTIME_COMMAND_ID,
      replicaId: 'replica-a',
      acknowledgedAt: FIVE_MINUTES,
      result: 'terminated',
    })).resolves.toBe(true);

    expect(commandChain.returning).toHaveBeenCalled();
    expect(ackChain.onConflictDoNothing).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.anything(),
    }));
  });

  it('reads pending commands and acknowledgements', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingJoinedChain([{ command: commandRow }]))
      .mockReturnValueOnce(selectingChain([ackRow]));

    await expect(store.listPendingCommandsForReplica('replica-a')).resolves.toEqual([
      expect.objectContaining({ commandId: RUNTIME_COMMAND_ID }),
    ]);
    await expect(store.getCommandAck(RUNTIME_COMMAND_ID)).resolves.toEqual({
      commandId: RUNTIME_COMMAND_ID,
      replicaId: 'replica-a',
      acknowledgedAt: FIVE_MINUTES,
      result: 'terminated',
      errorCode: null,
    });
  });

  it('maps lost heartbeat ownership reasons for missing, replica-mismatched, and closing sessions', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    transaction.update = jest.fn()
      .mockReturnValueOnce(returningChain([]))
      .mockReturnValueOnce(returningChain([]))
      .mockReturnValueOnce(returningChain([]));
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([]))
      .mockReturnValueOnce(selectingChain([{ replicaId: 'replica-b', status: 'active' }]))
      .mockReturnValueOnce(selectingChain([{ replicaId: 'replica-a', status: 'closing' }]));

    const heartbeat = {
      sessionId: RUNTIME_SESSION_ID,
      replicaId: 'replica-a',
      lastActiveAt: FIVE_MINUTES,
      requestCount: 3,
      errorCount: 1,
      leaseUntil: THIRTY_MINUTES,
    };
    await expect(store.heartbeatPresence(heartbeat)).resolves.toEqual({ kind: 'lost', reason: 'missing' });
    await expect(store.heartbeatPresence(heartbeat)).resolves.toEqual({ kind: 'lost', reason: 'replica_mismatch' });
    await expect(store.heartbeatPresence(heartbeat)).resolves.toEqual({ kind: 'lost', reason: 'closing' });
  });

  it('passes the registration tx into admission.admit after locking the billing principal', async () => {
    const store = new PostgresRuntimeSessionControlStore({} as DatabaseInstance);
    const events: string[] = [];

    const parentLockChain: Record<string, jest.Mock> = {};
    parentLockChain.from = jest.fn(() => parentLockChain);
    parentLockChain.where = jest.fn(() => parentLockChain);
    parentLockChain.for = jest.fn(() => {
      events.push('lock:parent');
      return Promise.resolve([{ id: USER_ID }]);
    });

    const countChain: Record<string, jest.Mock> = {};
    countChain.from = jest.fn(() => countChain);
    countChain.where = jest.fn(() => {
      events.push('count');
      return Promise.resolve([{ count: 1 }]);
    });

    const existingChain: Record<string, jest.Mock> = {};
    existingChain.from = jest.fn(() => existingChain);
    existingChain.where = jest.fn(() => existingChain);
    existingChain.limit = jest.fn(() => {
      events.push('existing');
      return Promise.resolve([]);
    });

    transaction.select = jest.fn()
      .mockReturnValueOnce(parentLockChain)
      .mockReturnValueOnce(countChain)
      .mockReturnValueOnce(existingChain);
    transaction.execute = jest.fn(() => {
      events.push('lock:advisory');
      return Promise.resolve([]);
    });
    const registerChain = insertChain([presenceRow]);
    transaction.insert = jest.fn(() => registerChain);

    const refusal = new Error('quota denied');
    const admit = jest.fn((context: { activeSessions: number; sessionAlreadyActive: boolean; tx?: unknown }) => {
      events.push('admit');
      expect(context).toEqual({
        activeSessions: 1,
        sessionAlreadyActive: false,
        tx: transaction,
      });
      return Promise.reject(refusal);
    });

    await expect(store.registerPresence({
      sessionId: RUNTIME_SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      replicaId: 'replica-a',
      transport: 'streamable-http',
      startedAt: NOW,
      lastActiveAt: NOW,
      leaseUntil: FIVE_MINUTES,
    }, { now: NOW, admit })).rejects.toBe(refusal);

    expect(events).toEqual(['lock:parent', 'lock:advisory', 'count', 'existing', 'admit']);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(transaction.insert).not.toHaveBeenCalled();
  });
});

describe('PostgresAdminAuditWriter', () => {
  it('serializes audit appends through the admin chain head', async () => {
    const event = adminAuditEvent();
    const key = Buffer.alloc(32, 9);
    const returnedChainHmac = Buffer.alloc(32, 5);
    const writer = new PostgresAdminAuditWriter({} as DatabaseInstance, {
      resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key }),
    });
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ last_sequence_id: null, last_chain_hmac: null }])
      .mockResolvedValueOnce([{ sequence_id: '1', chain_hmac: returnedChainHmac }])
      .mockResolvedValueOnce([]);

    await expect(writer.write(event)).resolves.toBeUndefined();

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.execute).toHaveBeenCalledTimes(4);
    expect(sqlText(0)).toContain('INSERT INTO admin_audit_chain_heads');
    expect(sqlText(1)).toContain('FOR UPDATE');
    expect(sqlText(2)).toContain('INSERT INTO admin_audit_events');
    expect(sqlText(3)).toContain('UPDATE admin_audit_chain_heads');

    const insertChunks = sqlChunks(2);
    expect(insertChunks).toContain(AUDIT_KEY_ID);
    expect(insertChunks).toContain(null);
    expect(insertChunks).toContainEqual(expectedAuditHmac(event, key, null));
    expect(sqlChunks(3)).toContain(returnedChainHmac);
  });

  it('chains subsequent audit events to the previous HMAC value', async () => {
    const event = adminAuditEvent();
    const previous = Buffer.alloc(32, 4);
    const key = Buffer.alloc(32, 9);
    const returnedChainHmac = Buffer.alloc(32, 6);
    const writer = new PostgresAdminAuditWriter({} as DatabaseInstance, {
      resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key }),
    });
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ last_sequence_id: '7', last_chain_hmac: previous }])
      .mockResolvedValueOnce([{ sequence_id: '8', chain_hmac: returnedChainHmac }])
      .mockResolvedValueOnce([]);

    await expect(writer.write(event)).resolves.toBeUndefined();

    expect(transaction.execute).toHaveBeenCalledTimes(4);
    expect(sqlChunks(2)).toContainEqual(previous);
    expect(sqlChunks(2)).toContainEqual(expectedAuditHmac(event, key, previous));
    expect(sqlChunks(3)).toContainEqual(returnedChainHmac);
  });

  it('rejects missing audit chain rows and missing inserted audit rows', async () => {
    const writer = new PostgresAdminAuditWriter({} as DatabaseInstance, {
      resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
    });
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await expect(writer.write(adminAuditEvent())).rejects.toThrow('admin audit chain head is unavailable');

    transaction.execute = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ last_sequence_id: null, last_chain_hmac: null }])
      .mockResolvedValueOnce([]);

    await expect(writer.write(adminAuditEvent())).rejects.toThrow('admin audit append did not return a row');
  });

  it('rejects oversized redacted audit payloads before writing', async () => {
    const writer = new PostgresAdminAuditWriter({} as DatabaseInstance, {
      resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
    });
    transaction.execute = jest.fn();

    await expect(writer.write(adminAuditEvent({
      argsRedacted: { value: 'x'.repeat(4096) },
    }))).rejects.toThrow('argsRedacted');

    expect(transaction.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['actorConsoleSessionHash', { actorConsoleSessionHash: Buffer.alloc(31, 8) }, 'actor session hash'],
    ['actorSub', { actorSub: ' ' }, 'actorSub'],
    ['actorCapabilityRole', { actorCapabilityRole: ' ' as unknown as ConsoleAdminActorRole }, 'actorCapabilityRole'],
    ['endpoint', { endpoint: ' ' }, 'endpoint'],
    ['operation', { operation: ' ' }, 'operation'],
    ['correlationId', { correlationId: ' ' }, 'correlationId'],
  ])('validates audit event field %s', async (_field, overrides, message) => {
    const writer = new PostgresAdminAuditWriter({} as DatabaseInstance, {
      resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
    });
    transaction.execute = jest.fn();

    await expect(writer.write(adminAuditEvent(overrides))).rejects.toThrow(message);
    expect(transaction.execute).not.toHaveBeenCalled();
  });
});

describe('PostgresConsoleAccountAllowlistStore', () => {
  useAllowlistDenyKey();

  it('blocks sign-in authority cutover while legacy identities need review', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([{ entryId: ALLOWLIST_ID }])
      .mockResolvedValueOnce([]);

    await expect(store.assertIdentityMigrationReviewed()).rejects.toThrow(
      'legacy account allowlist identities require operator review',
    );
    await expect(store.assertIdentityMigrationReviewed()).resolves.toBeUndefined();
    expect(transaction.execute).toHaveBeenCalledTimes(2);
  });

  it('uses active-entry filters and maps allowlist rows without exposing revoked history', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.select = jest.fn(() => selectingOrderedChain([allowlistRow()]));

    await expect(store.listActive()).resolves.toEqual([{
      id: ALLOWLIST_ID,
      kind: 'email',
      normalizedValue: ALICE_EMAIL,
      displayValue: ALICE_DISPLAY_EMAIL,
      note: 'initial',
      createdByUserId: USER_ID,
      createdAt: FIVE_MINUTES,
      revokedByUserId: null,
      revokedAt: null,
    }]);
    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
  });

  it('finds a single active allowlist row by id', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.select = jest.fn(() => selectingChain([allowlistRow()]));

    await expect(store.findActive(ALLOWLIST_ID)).resolves.toMatchObject({
      id: ALLOWLIST_ID,
      normalizedValue: ALICE_EMAIL,
    });
    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.select).toHaveBeenCalledTimes(1);
  });

  it('checks account allowlist sign-in authority through active rows only', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingChain([{ id: ALLOWLIST_ID }]))
      .mockReturnValueOnce(selectingChain([{ authorityOrder: 1 }]))
      .mockReturnValueOnce(selectingChain([]));

    await expect(store.hasActiveEntries()).resolves.toBe(true);
    await expect(store.matchesIdentity({ email: 'Alice@Example.Test' })).resolves.toBe(true);
    await expect(store.matchesIdentity({ githubId: '123' })).resolves.toBe(false);
    expect(transaction.select).toHaveBeenCalledTimes(3);
  });

  it('locks the authoritative allowlist match through account provisioning', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    const bootstrapSelect = selectingForUpdateChain([]);
    const allowlistSelect = selectingForUpdateChain([{ authorityOrder: 1 }]);
    const tombstoneSelect = selectingForUpdateChain([]);
    const accountInsert = insertChain([{ sub: 'github_42' }]);
    transaction.execute = jest.fn(async () => [{ allowed: true }]);
    const auditInsert = insertChain();
    transaction.select = jest.fn()
      .mockReturnValueOnce(bootstrapSelect)
      .mockReturnValueOnce(allowlistSelect)
      .mockReturnValueOnce(selectingChain([denyKeyRow()]))
      .mockReturnValueOnce(tombstoneSelect);
    transaction.insert = jest.fn()
      .mockReturnValueOnce(accountInsert)
      .mockReturnValueOnce(auditInsert);

    await expect(store.provisionAccountIfAllowed({
      identity: {
        sub: 'github_42',
        method: 'github',
        email: ALICE_EMAIL,
        githubId: '42',
      },
      account: {
        sub: 'github_42',
        provider: 'github',
        externalSub: '42',
        email: ALICE_EMAIL,
        emailVerified: true,
        createdAt: NOW.getTime(),
        updatedAt: NOW.getTime(),
      },
      required: true,
      successAuditEvent: {
        type: 'auth.social.identity_changed',
        sub: 'github_42',
        provider: 'github',
        externalSub: '42',
        details: { previousEmail: 'old@example.test', newEmail: ALICE_EMAIL },
        timestamp: NOW.getTime(),
      },
    })).resolves.toEqual({ allowed: true });

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    // Principal/email/GitHub locks, the issuance gate, and the policy read.
    expect(transaction.execute).toHaveBeenCalledTimes(5);
    expect(bootstrapSelect.for).toHaveBeenCalledWith('update');
    expect(allowlistSelect.for).toHaveBeenCalledWith('update');
    expect(tombstoneSelect.for).toHaveBeenCalledWith('update');
    expect(accountInsert.onConflictDoUpdate).toHaveBeenCalledTimes(1);
    expect(transaction.insert).toHaveBeenCalledTimes(2);
    expect(auditInsert.values).toHaveBeenCalledTimes(1);
    expect(accountInsert.values.mock.invocationCallOrder[0]).toBeLessThan(auditInsert.values.mock.invocationCallOrder[0]);
    expect(auditInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      type: 'auth.social.identity_changed',
      sub: 'github_42',
    }));
  });

  it('does not let empty-list fallback re-provision a revoked identity', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingForUpdateChain([]))
      .mockReturnValueOnce(selectingForUpdateChain([]))
      .mockReturnValueOnce(selectingChain([denyKeyRow()]))
      .mockReturnValueOnce(selectingForUpdateChain([{ authorityOrder: 2 }]));
    const inserts: ReturnType<typeof insertChain>[] = [];
    transaction.insert = jest.fn(() => {
      const chain = insertChain();
      inserts.push(chain);
      return chain;
    });
    transaction.transaction = jest.fn((callback: (tx: typeof transaction) => Promise<unknown>) =>
      callback(transaction));

    await expect(store.provisionAccountIfAllowed({
      identity: {
        sub: 'github_42',
        method: 'github',
        email: ALICE_EMAIL,
        githubId: '42',
      },
      account: {
        sub: 'github_42',
        provider: 'github',
        externalSub: '42',
        email: ALICE_EMAIL,
        emailVerified: true,
        createdAt: NOW.getTime(),
        updatedAt: NOW.getTime(),
      },
      required: false,
    })).resolves.toEqual({
      allowed: false,
      reason: 'This identity is not on the sign-in allowlist.',
    });

    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.onConflictDoUpdate).not.toHaveBeenCalled();
  });

  it('lets a newer stable-identity tombstone override an older active alias', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    transaction.select = jest.fn()
      .mockReturnValueOnce(selectingForUpdateChain([]))
      .mockReturnValueOnce(selectingForUpdateChain([{ authorityOrder: 4 }]))
      .mockReturnValueOnce(selectingChain([denyKeyRow()]))
      .mockReturnValueOnce(selectingForUpdateChain([{ authorityOrder: 5 }]));
    const denialAudit = insertChain();
    transaction.insert = jest.fn(() => denialAudit);
    transaction.transaction = jest.fn((callback: (tx: typeof transaction) => Promise<unknown>) =>
      callback(transaction));

    await expect(store.provisionAccountIfAllowed({
      identity: {
        sub: 'github_42',
        method: 'github',
        email: ALICE_EMAIL,
        githubUsername: 'new-alias',
        githubId: '42',
      },
      account: {
        sub: 'github_42',
        provider: 'github',
        externalSub: '42',
        email: ALICE_EMAIL,
        emailVerified: true,
        createdAt: NOW.getTime(),
        updatedAt: NOW.getTime(),
      },
      required: false,
    })).resolves.toEqual({
      allowed: false,
      reason: 'This identity is not on the sign-in allowlist.',
    });
    expect(denialAudit.onConflictDoUpdate).not.toHaveBeenCalled();
  });

  it('normalizes inserted allowlist values and maps duplicate active entries to conflicts', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    const unique = Object.assign(new Error('duplicate'), { code: '23505' });
    const insert = insertChain([allowlistRow()]);
    transaction.insert = jest.fn(() => insert);

    await expect(store.add({
      kind: 'email',
      value: ` ${ALICE_DISPLAY_EMAIL} `,
      note: 'initial',
      createdByUserId: USER_ID,
      createdAt: FIVE_MINUTES,
    })).resolves.toMatchObject({
      normalizedValue: ALICE_EMAIL,
      displayValue: ALICE_DISPLAY_EMAIL,
    });
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      normalizedValue: ALICE_EMAIL,
      displayValue: ALICE_DISPLAY_EMAIL,
    }));
    expect(transaction.execute).toHaveBeenCalledTimes(1);

    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => ({
        returning: jest.fn(() => Promise.reject(unique)),
      })),
    }));
    await expect(store.add({
      kind: 'email',
      value: ALICE_EMAIL,
      createdByUserId: USER_ID,
      createdAt: FIVE_MINUTES,
    })).rejects.toThrow(ConsoleStoreConflictError);
  });

  it('updates and removes only active allowlist rows', async () => {
    const store = new PostgresConsoleAccountAllowlistStore({} as DatabaseInstance);
    const update = returningChain([allowlistRow({ note: null })]);
    transaction.update = jest.fn(() => update);

    await expect(store.update({
      id: ALLOWLIST_ID,
      note: null,
    })).resolves.toMatchObject({ note: null });
    expect(update.set).toHaveBeenCalledWith({ note: null });

    transaction.select = jest.fn(() => selectingChain([allowlistRow({ note: 'initial' })]));
    transaction.update = jest.fn();
    await expect(store.update({ id: ALLOWLIST_ID })).resolves.toMatchObject({ note: 'initial' });
    expect(transaction.update).not.toHaveBeenCalled();

    const remove = returningChain([allowlistRow({
      revokedByUserId: SECOND_USER_ID,
      revokedAt: THIRTY_MINUTES,
    })]);
    transaction.select = jest.fn(() => selectingChain([allowlistRow()]));
    transaction.update = jest.fn(() => remove);
    await expect(store.remove({
      id: ALLOWLIST_ID,
      revokedByUserId: SECOND_USER_ID,
      revokedAt: THIRTY_MINUTES,
    })).resolves.toMatchObject({
      revokedByUserId: SECOND_USER_ID,
      revokedAt: THIRTY_MINUTES,
    });
    expect(remove.set).toHaveBeenCalledWith(expect.objectContaining({
      revokedByUserId: SECOND_USER_ID,
      revokedAt: THIRTY_MINUTES,
      authorityOrder: expect.anything(),
    }));
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });
});

describe('PostgresAccountAdminMutationTransactionRunner', () => {
  it('composes account mutation, invalidation append, and audit append in one system transaction', async () => {
    const auditEvent = adminAuditEvent();
    const key = Buffer.alloc(32, 9);
    const returnedChainHmac = Buffer.alloc(32, 5);
    const invalidationRow = {
      sequenceId: 7,
      eventId: 'e6174fd8-f6ef-4286-8bd2-3f3eb30194c1',
      kind: 'principal_disabled' as const,
      urgency: 'acknowledged' as const,
      userId: USER_ID,
      consoleSessionIdHash: null,
      authzVersion: 2,
      reason: 'admin_disabled',
      payload: { revokedSessions: 1 },
      createdAt: FIVE_MINUTES,
      createdByUserId: SECOND_USER_ID,
    };
    const runner = new PostgresAccountAdminMutationTransactionRunner({
      db: {} as DatabaseInstance,
      hmacKeyResolver: {
        resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key }),
      },
    });
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([{ userId: USER_ID, authzVersion: '2', disabledAt: FIVE_MINUTES }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ last_sequence_id: null, last_chain_hmac: null }])
      .mockResolvedValueOnce([{ sequence_id: '1', chain_hmac: returnedChainHmac }])
      .mockResolvedValueOnce([]);
    transaction.insert = jest.fn(() => insertChain([invalidationRow]));

    const result = await runner.run(async tx => {
      const stateChange = await tx.disablePrincipal({ userId: USER_ID, disabledAt: FIVE_MINUTES });
      const invalidation = await tx.appendSecurityInvalidationEvent({
        kind: 'principal_disabled',
        urgency: 'acknowledged',
        userId: USER_ID,
        authzVersion: stateChange?.authzVersion ?? null,
        reason: 'admin_disabled',
        payload: { revokedSessions: 1 },
        createdAt: FIVE_MINUTES,
        createdByUserId: SECOND_USER_ID,
      });
      await tx.writeAdminAuditEvent(auditEvent);
      return { stateChange, invalidation };
    });

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(result.stateChange).toEqual({
      userId: USER_ID,
      authzVersion: 2,
      disabledAt: FIVE_MINUTES,
      changedAt: FIVE_MINUTES,
    });
    expect(result.invalidation).toMatchObject({ sequenceId: 7, eventId: invalidationRow.eventId });
    expect(transaction.execute).toHaveBeenCalledTimes(5);
    expect(transaction.insert).toHaveBeenCalledTimes(1);
    expect(sqlText(0)).toContain('UPDATE users');
    expect(sqlText(1)).toContain('INSERT INTO admin_audit_chain_heads');
    expect(sqlText(3)).toContain('INSERT INTO admin_audit_events');
  });

  it('propagates audit append failures so the transaction can roll back the mutation', async () => {
    const runner = new PostgresAccountAdminMutationTransactionRunner({
      db: {} as DatabaseInstance,
      hmacKeyResolver: {
        resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
      },
    });
    transaction.execute = jest.fn()
      .mockResolvedValueOnce([{ userId: USER_ID, authzVersion: '2', disabledAt: FIVE_MINUTES }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await expect(runner.run(async tx => {
      await tx.disablePrincipal({ userId: USER_ID, disabledAt: FIVE_MINUTES });
      await tx.writeAdminAuditEvent(adminAuditEvent());
    })).rejects.toThrow('admin audit chain head is unavailable');

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.execute).toHaveBeenCalledTimes(3);
    expect(sqlText(0)).toContain('UPDATE users');
    expect(sqlText(1)).toContain('INSERT INTO admin_audit_chain_heads');
    expect(sqlText(2)).toContain('FOR UPDATE');
  });

  it('propagates operation callback failures through the transaction boundary', async () => {
    const runner = new PostgresAccountAdminMutationTransactionRunner({
      db: {} as DatabaseInstance,
      hmacKeyResolver: {
        resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
      },
    });

    await expect(runner.run(async () => {
      await Promise.resolve();
      throw new Error('abort');
    })).rejects.toThrow('abort');

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
  });

  it('maps duplicate role grants to a typed conflict through the transaction runner path', async () => {
    const unique = Object.assign(new Error('duplicate'), { code: '23505' });
    const runner = new PostgresAccountAdminMutationTransactionRunner({
      db: {} as DatabaseInstance,
      hmacKeyResolver: {
        resolve: () => Promise.resolve({ keyId: AUDIT_KEY_ID, key: Buffer.alloc(32, 9) }),
      },
    });
    transaction.insert = jest.fn(() => ({
      values: jest.fn(() => ({
        returning: jest.fn(() => Promise.reject(unique)),
      })),
    }));

    await expect(runner.run(tx => tx.grantRole({
      userId: USER_ID,
      role: 'account_admin',
      grantedByUserId: SECOND_USER_ID,
      grantedAt: FIVE_MINUTES,
    }))).rejects.toThrow(ConsoleStoreConflictError);

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
  });
});

function adminAuditEvent(overrides: Partial<ConsoleAdminAuditEvent> = {}): ConsoleAdminAuditEvent {
  return {
    occurredAt: FIVE_MINUTES,
    actorUserId: USER_ID,
    actorSub: PRIMARY_SUB,
    actorRole: null,
    actorCapabilityRole: 'account_admin',
    actorConsoleSessionHash: hash(8),
    capability: 'console:admin:accounts',
    elevationAcr: 'urn:dollhouse:acr:admin-stepup',
    elevationAmr: ['otp'],
    elevationAuthTime: BEFORE_NOW,
    correlationId: '497ed92c-22a8-4a6f-87e3-5b458bfe9d38',
    endpoint: 'POST /api/v1/admin/accounts/users/{user_id}/disable',
    operation: 'accounts.user.disable',
    resourceKind: 'user',
    resourceId: USER_ID,
    targetUserId: USER_ID,
    argsRedacted: { reason: 'bounded' },
    result: 'approved',
    errorCode: null,
    resultDetailRedacted: { authzVersion: 2 },
    clientIp: '192.0.2.10',
    userAgent: 'console-test',
    ...overrides,
  };
}

function sqlChunks(callIndex: number): readonly unknown[] {
  const statement = transaction.execute.mock.calls[callIndex]?.[0] as { queryChunks?: readonly unknown[] } | undefined;
  return statement?.queryChunks ?? [];
}

function sqlText(callIndex: number): string {
  return sqlChunks(callIndex)
    .map(chunk => typeof chunk === 'object' && chunk !== null && 'value' in chunk
      ? String((chunk as { value: readonly string[] }).value.join(''))
      : '')
    .join('');
}

function expectedAuditHmac(event: ConsoleAdminAuditEvent, key: Buffer, chainPrev: Buffer | null): Buffer {
  const canonical = JSON.stringify({
    occurredAt: event.occurredAt.toISOString(),
    actorUserId: event.actorUserId,
    actorSub: event.actorSub,
    actorRole: event.actorRole,
    actorCapabilityRole: event.actorCapabilityRole,
    actorConsoleSessionHash: event.actorConsoleSessionHash.toString('hex'),
    capability: event.capability,
    elevationAcr: event.elevationAcr,
    elevationAmr: [...event.elevationAmr],
    elevationAuthTime: event.elevationAuthTime ? event.elevationAuthTime.toISOString() : null,
    endpoint: event.endpoint,
    operation: event.operation,
    resourceKind: event.resourceKind,
    resourceId: event.resourceId,
    targetUserId: event.targetUserId,
    argsRedacted: event.argsRedacted,
    result: event.result,
    errorCode: event.errorCode,
    resultDetailRedacted: event.resultDetailRedacted,
    correlationId: event.correlationId,
    clientIp: event.clientIp,
    userAgent: event.userAgent,
    chainPrev: chainPrev ? chainPrev.toString('hex') : null,
  });
  return createHmac('sha256', key).update(canonical).digest();
}
