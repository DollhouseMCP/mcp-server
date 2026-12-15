import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { hookDeviceAuthorizations as devices } from '../../../database/schema/hookDeviceAuthorizations.js';
import type { ISecretEncryptionService } from '../../security/SecretEncryption.js';
import {
  HOOK_DEVICE_INTERVAL, HOOK_DEVICE_TTL, newHookUserCode,
  type HookDeviceDecision, type HookDeviceInstallation, type HookDevicePollResult, type HookDeviceStore,
} from './HookDeviceProtocol.js';
import type { HookCredentialPolicyInput } from './HookTypes.js';
import type { PostgresHookStore } from './PostgresHookStore.js';

const active = sql`${devices.expiresAt} > clock_timestamp()`;
const clock = sql<Date>`clock_timestamp()`;
type Device = typeof devices.$inferSelect;
type Tx = Parameters<Parameters<DatabaseInstance['transaction']>[0]>[0];

export class PostgresHookDeviceStore implements HookDeviceStore {
  constructor(private readonly db: DatabaseInstance, private readonly credentials: PostgresHookStore,
    private readonly encryption: ISecretEncryptionService, private readonly endpoint: string) {}

  async start(deviceHash: string, request: Pick<Device, 'platforms' | 'deviceLabel' | 'highRiskOnly'>) {
    return withSystemContext(this.db, async tx => {
      // Bound each sweep and skip rows that another replica is actively claiming.
      await tx.execute(sql`DELETE FROM ${devices} WHERE device_hash IN (
        SELECT device_hash FROM ${devices} WHERE expires_at <= ${clock}
        ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
      )`);
      for (let i = 0; i < 5; i++) {
        const userCode = newHookUserCode();
        const [created] = await tx.insert(devices).values({ ...request, deviceHash, userCode,
          expiresAt: sql`${clock} + ${HOOK_DEVICE_TTL} * interval '1 second'` })
          .onConflictDoNothing({ target: devices.userCode }).returning({ userCode: devices.userCode });
        if (created) return created.userCode;
      }
      throw new Error('Hook setup code allocation failed');
    });
  }

  async preview(userCode: string, userId: string) {
    const [preview] = await withSystemContext(this.db, tx => tx.select({
      userCode: devices.userCode, platforms: devices.platforms, deviceLabel: devices.deviceLabel,
      highRiskOnly: devices.highRiskOnly, status: devices.status, expiresAt: devices.expiresAt,
    }).from(devices).where(and(eq(devices.userCode, userCode), active,
      or(isNull(devices.userId), eq(devices.userId, userId)))));
    return preview ?? null;
  }

  async decide(userCode: string, userId: string, input: HookCredentialPolicyInput | null): Promise<HookDeviceDecision | null> {
    try {
      const decision = await withSystemContext<HookDeviceDecision | null>(this.db, async tx => {
        const [device] = await tx.select().from(devices)
          .where(and(eq(devices.userCode, userCode), eq(devices.status, 'pending'), active)).for('update');
        if (!device) return null;
        if (input) return this.approve(tx, device, userId, input);
        const closed = await this.finish(tx, device.deviceHash, { status: 'denied', userId });
        return closed ? { status: 'denied' } : null;
      });
      if (decision) {
        SecurityMonitor.logSecurityEvent({
          type: 'OPERATION_COMPLETED', severity: 'LOW', source: 'PostgresHookDeviceStore',
          details: 'Hook device authorization ' + decision.status,
          additionalData: { userId, installationIds: decision.status === 'approved'
            ? decision.installations.map(install => install.installationId) : [] },
        });
      }
      return decision;
    } catch (error) {
      if (error instanceof DeviceExpired) return null;
      throw error;
    }
  }

  private async approve(tx: Tx, device: Device, userId: string, input: HookCredentialPolicyInput): Promise<HookDeviceDecision> {
    const issued = await this.credentials.issueInTransaction(tx, userId, device.platforms.map(hostPlatform => ({ ...input, hostPlatform })));
    const installations: HookDeviceInstallation[] = issued.map(({ credential, token }, index) => ({
      platform: device.platforms[index], endpoint: this.endpoint, token, installationId: credential.installationId,
      expiresAt: credential.expiresAt.toISOString(), highRiskOnly: device.highRiskOnly,
    }));
    const payload = Buffer.from(JSON.stringify(installations));
    try {
      const sealedHandoff = this.encryption.encrypt(payload, encryptionContext(device.deviceHash, userId)).toString('base64url');
      const closed = await this.finish(tx, device.deviceHash, { status: 'approved', userId, sealedHandoff });
      if (!closed) throw new DeviceExpired();
      return { status: 'approved', platforms: device.platforms, installations: issued.map(entry => entry.credential) };
    } finally {
      payload.fill(0);
    }
  }

  private async finish(tx: Tx, deviceHash: string, values: Pick<Device, 'status' | 'userId'> & { sealedHandoff?: string }) {
    const [updated] = await tx.update(devices).set(values)
      .where(and(eq(devices.deviceHash, deviceHash), eq(devices.status, 'pending'), active))
      .returning({ status: devices.status });
    return updated;
  }

  async poll(deviceHash: string): Promise<HookDevicePollResult> {
    return withSystemContext(this.db, async tx => {
      const key = and(eq(devices.deviceHash, deviceHash), active);
      const [device] = await tx.select({ status: devices.status }).from(devices).where(key).for('update');
      if (!device) return { status: 'expired' };
      if (device.status === 'pending') return this.pollPending(tx, deviceHash);
      // Deletion is the single-consume transition. The response is sent only
      // after commit, so another poll can never return the same handoff.
      const [claimed] = await tx.delete(devices).where(key).returning();
      if (!claimed) return { status: 'expired' };
      if (claimed.status === 'denied') return { status: 'denied' };
      return { status: 'approved', installations: this.unseal(claimed) };
    });
  }

  private async pollPending(tx: Tx, deviceHash: string): Promise<HookDevicePollResult> {
    const [updated] = await tx.update(devices)
      .set({ nextPollAt: sql`${clock} + ${HOOK_DEVICE_INTERVAL} * interval '1 second'` })
      .where(and(eq(devices.deviceHash, deviceHash), active, or(isNull(devices.nextPollAt), lte(devices.nextPollAt, clock))))
      .returning({ status: devices.status });
    return { status: updated ? 'pending' : 'slow_down' };
  }

  private unseal(device: Device): HookDeviceInstallation[] {
    if (device.userId === null || device.sealedHandoff === null) throw new Error('Hook handoff unavailable');
    const payload = this.encryption.decrypt(Buffer.from(device.sealedHandoff, 'base64url'),
      encryptionContext(device.deviceHash, device.userId));
    try { return JSON.parse(payload.toString('utf8')) as HookDeviceInstallation[]; }
    finally { payload.fill(0); }
  }
}

class DeviceExpired extends Error {}

function encryptionContext(deviceHash: string, userId: string) {
  return { secretClass: 'hook-device-handoff', ownerId: userId + ':' + deviceHash };
}
