import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DevicePublicKey } from './authChallengeCrypto.js';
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
    const { row, keyEvent } = await withUserContext(this.db, userId, async tx => {
      // The upsert locks this device through the key comparison and update.
      const [{ previousId, previousKey, ...row }] = await tx.insert(devices)
        .values({ userId, bundleId, deviceTokenHash, ...fields })
        .onConflictDoUpdate({
          target: [devices.userId, devices.bundleId, devices.deviceTokenHash],
          set: { ...fields, lastSeenAt: sql`now()`, revokedAt: null },
        }).returning({ ...metadata, previousId: devices.deviceSigningKeyId, previousKey: devices.deviceSigningPublicKey });
      const { device_signing_key_id: keyId, device_signing_public_key: key } = input;
      if (!keyId || !key || (previousId === keyId && isDeepStrictEqual(previousKey, key))) return { row };
      await tx.update(devices).set({ deviceSigningKeyId: keyId, deviceSigningPublicKey: key })
        .where(and(eq(devices.userId, userId), eq(devices.id, row.device_id)));
      return { row, keyEvent: previousId ? 'Companion signing key rotated' : 'Companion signing key enrolled' };
    });
    audit('Companion device registered');
    if (keyEvent) audit(keyEvent, { user_id: userId, device_id: row.device_id });
    return row;
  }

  list(userId: string) {
    return withUserContext(this.db, userId, tx => tx.select({
      ...metadata, app_version: devices.appVersion, last_seen_at: devices.lastSeenAt,
    }).from(devices).where(and(eq(devices.userId, userId), isNull(devices.revokedAt))));
  }

  async revoke(userId: string, deviceId: string, registration?: string): Promise<boolean> {
    // A fresh seal on every upsert prevents a late APNs response revoking a new registration.
    const rows = await withUserContext(this.db, userId, tx => tx.update(devices)
      .set({ revokedAt: sql`now()`, deviceSigningKeyId: null, deviceSigningPublicKey: null }).where(and(
        eq(devices.userId, userId), eq(devices.id, deviceId), isNull(devices.revokedAt),
        registration === undefined ? undefined : eq(devices.deviceToken, registration),
      )).returning({ id: devices.id }));
    if (rows.length) audit('Companion device revoked');
    return rows.length > 0;
  }

  async deliveryTargets(userId: string, environment: Registration['apns_environment'], signingOnly = false) {
    const rows = await withUserContext(this.db, userId, tx => tx.select({
      id: devices.id, bundleId: devices.bundleId, sealed: devices.deviceToken, hash: devices.deviceTokenHash,
    }).from(devices).where(and(eq(devices.userId, userId), isNull(devices.revokedAt),
      signingOnly ? isNotNull(devices.deviceSigningKeyId) : undefined, eq(devices.apnsEnvironment, environment))));
    const envelope = this.envelope();
    return rows.map(({ id, bundleId, sealed, hash }) => ({
      bundleId,
      token: envelope.open(identity(userId, bundleId, environment, hash), sealed).toString('utf8'),
      revoke: () => this.revoke(userId, id, sealed),
    }));
  }
}
