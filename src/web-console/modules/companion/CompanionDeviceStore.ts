import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DevicePublicKey } from './authChallengeCrypto.js';
import { pushEncryptionKey, type PushEncryptionKey } from './PushEncryption.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withUserContext } from '../../../database/rls.js';
import { companionPushDevices as devices } from '../../../database/schema/companion.js';
import { databaseSecrets, requireEnvelope } from '../../../security/keys/databaseSecrets.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';

type Registration = {
  apns_token: string;
  apns_environment: typeof devices.$inferInsert.apnsEnvironment;
  bundle_id: string;
  device_label?: string;
  app_version?: string;
  device_signing_key_id?: string;
  device_signing_public_key?: DevicePublicKey;
  push_encryption_key?: PushEncryptionKey;
};

const metadata = {
  device_id: devices.id, bundle_id: devices.bundleId, apns_environment: devices.apnsEnvironment,
  device_label: devices.deviceLabel, registered_at: devices.createdAt,
};

function identity(userId: string, bundle: string, environment: string, hash: string) {
  const kid = createHash('sha256').update(JSON.stringify([userId, bundle, environment, hash])).digest('hex');
  return { table: 'companion_push_devices', kind: 'apns', kid } as const;
}

function audit(details: string, metadata?: Record<string, string>): void {
  SecurityMonitor.logSecurityEvent({
    type: 'OPERATION_COMPLETED', severity: 'LOW', source: 'CompanionDeviceStore', details, metadata,
  });
}

export class CompanionDeviceStore {
  constructor(private readonly db: DatabaseInstance, private readonly envelope = () => requireEnvelope(databaseSecrets())) {}

  async register(userId: string, input: Registration) {
    const { bundle_id: bundleId, apns_environment: apnsEnvironment } = input;
    const token = input.apns_token.toLowerCase();
    const deviceTokenHash = createHash('sha256').update(token).digest('hex');
    const deviceToken = this.envelope().seal(identity(userId, bundleId, apnsEnvironment, deviceTokenHash), Buffer.from(token));
    const fields = {
      deviceToken, apnsEnvironment, deviceLabel: input.device_label ?? null, appVersion: input.app_version ?? null,
    };
    const { row, keyEvent, pushEvent } = await withUserContext(this.db, userId, async tx => {
      // The upsert locks this device through the key comparison and update.
      const [{ previousId, previousKey, previousPush, ...row }] = await tx.insert(devices)
        .values({ userId, bundleId, deviceTokenHash, ...fields })
        .onConflictDoUpdate({
          target: [devices.userId, devices.bundleId, devices.deviceTokenHash],
          set: { ...fields, lastSeenAt: sql`now()`, revokedAt: null },
        }).returning({ ...metadata, previousId: devices.deviceSigningKeyId,
          previousKey: devices.deviceSigningPublicKey, previousPush: devices.pushEncryptionKey });
      const { device_signing_key_id: keyId, device_signing_public_key: key, push_encryption_key: push } = input;
      const changes: Partial<typeof devices.$inferInsert> = {};
      let keyEvent, pushEvent;
      if (keyId && key && (previousId !== keyId || !isDeepStrictEqual(previousKey, key))) {
        changes.deviceSigningKeyId = keyId;
        changes.deviceSigningPublicKey = key;
        keyEvent = previousId ? 'Companion signing key rotated' : 'Companion signing key enrolled';
      }
      if (push && !isDeepStrictEqual(previousPush, push)) {
        changes.pushEncryptionKey = push;
        pushEvent = previousPush ? 'Companion push key rotated' : 'Companion push key enrolled';
      }
      if (keyEvent || pushEvent) {
        await tx.update(devices).set(changes).where(and(eq(devices.userId, userId), eq(devices.id, row.device_id)));
      }
      return { row, keyEvent, pushEvent };
    });
    audit('Companion device registered');
    if (keyEvent) audit(keyEvent, { user_id: userId, device_id: row.device_id });
    if (pushEvent) audit(pushEvent, { user_id: userId, device_id: row.device_id });
    return row;
  }

  async list(userId: string) {
    const rows = await withUserContext(this.db, userId, tx => tx.select({
      ...metadata, app_version: devices.appVersion, last_seen_at: devices.lastSeenAt,
      key: devices.pushEncryptionKey,
    }).from(devices).where(and(eq(devices.userId, userId), isNull(devices.revokedAt))));
    return rows.map(({ key, ...row }) => {
      const parsed = pushEncryptionKey.safeParse(key);
      return { ...row, ...(parsed.success ? { push_encryption_key: parsed.data } : {}) };
    });
  }

  async revoke(userId: string, deviceId: string, registration?: string): Promise<boolean> {
    // A fresh seal on every upsert prevents a late APNs response revoking a new registration.
    const rows = await withUserContext(this.db, userId, tx => tx.update(devices)
      .set({ revokedAt: sql`now()`, deviceSigningKeyId: null, deviceSigningPublicKey: null, pushEncryptionKey: null }).where(and(
        eq(devices.userId, userId), eq(devices.id, deviceId), isNull(devices.revokedAt),
        registration === undefined ? undefined : eq(devices.deviceToken, registration),
      )).returning({ id: devices.id }));
    if (rows.length) audit('Companion device revoked', { user_id: userId, device_id: deviceId });
    return rows.length > 0;
  }

  async hasSigningKey(userId: string): Promise<boolean> {
    const rows = await withUserContext(this.db, userId, tx => tx.select({ id: devices.id }).from(devices)
      .where(and(eq(devices.userId, userId), isNull(devices.revokedAt), isNotNull(devices.deviceSigningKeyId)))
      .limit(1));
    return rows.length > 0;
  }

  async deliveryTargets(userId: string, environment: Registration['apns_environment'], signingOnly = false, deviceIds?: string[]) {
    const rows = await withUserContext(this.db, userId, tx => tx.select({
      id: devices.id, bundleId: devices.bundleId, sealed: devices.deviceToken, hash: devices.deviceTokenHash,
      key: devices.pushEncryptionKey,
    }).from(devices).where(and(eq(devices.userId, userId), isNull(devices.revokedAt),
      deviceIds && inArray(devices.id, deviceIds),
      signingOnly ? isNotNull(devices.deviceSigningKeyId) : undefined, eq(devices.apnsEnvironment, environment))));
    const envelope = this.envelope();
    return rows.map(({ id, bundleId, sealed, hash, key }) => ({
      id, bundleId, pushKey: pushEncryptionKey.safeParse(key).data,
      token: envelope.open(identity(userId, bundleId, environment, hash), sealed).toString('utf8'),
      revoke: () => this.revoke(userId, id, sealed),
    }));
  }
}
