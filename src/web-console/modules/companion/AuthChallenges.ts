import { randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../../../config/env.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { isUniqueViolation } from '../../stores/ConsoleStoreValidation.js';
import { reserveRequest, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import type { ApnsPushDispatcher } from './ApnsPushDispatcher.js';
import type { Challenge, ChallengeStore, MobileTransaction, Resolution } from './CompanionAuthChallengeStore.js';
import { matchesNumber, numberMatch, pollDigest, verifyDecision } from './authChallengeCrypto.js';

export interface Decision {
  action: 'approve' | 'deny';
  device_id: string;
  key_id: string;
  confirmation_method: 'biometric' | 'passcode';
  signature: string;
  number_choice?: string;
  report_unrecognized?: boolean;
  idempotencyKey: string;
}

type Result = { status: number; body: Record<string, unknown>; changed?: boolean };
function failure(status: number, code: string): Result {
  return { status, body: { code } };
}

function visible(row: Challenge | undefined, userId: string, origin: string): row is Challenge {
  return row?.origin === origin && (row.userId === userId || (row.kind === 'qr_login' && row.userId === null));
}

// Both QR and push persist only a country code, never a supplied address.
export function coarseLocation(country: string): string {
  if (!/^[A-Za-z]{2}$/u.test(country)) return 'Unknown';
  const code = country.toUpperCase();
  return code === 'XX' ? 'Unknown' : code;
}

function expired(row: Challenge): boolean {
  return row.status === 'expired' || row.expiresAt.getTime() <= Date.now();
}

function receipt(input: Decision): Resolution {
  return {
    status: input.action === 'approve' ? 'approved' : 'denied',
    approvedByDeviceId: input.device_id, approvedByKeyId: input.key_id,
    confirmationMethod: input.confirmation_method, reportUnrecognized: input.report_unrecognized ?? false,
    idempotencyKey: input.idempotencyKey,
  };
}

function mobileStatus(row: Challenge) {
  if (row.status === 'pending' && expired(row)) return 'expired';
  return row.status === 'consumed' ? 'approved' : row.status;
}

function isReplay(row: Challenge, fields: Resolution): boolean {
  return mobileStatus(row) === fields.status && row.idempotencyKey === fields.idempotencyKey
    && row.approvedByDeviceId === fields.approvedByDeviceId && row.approvedByKeyId === fields.approvedByKeyId
    && row.confirmationMethod === fields.confirmationMethod && row.reportUnrecognized === fields.reportUnrecognized;
}

async function validateProof(tx: MobileTransaction, row: Challenge, input: Decision): Promise<Result | undefined> {
  const needsNumber = row.kind === 'push_mfa' && input.action === 'approve';
  if (!needsNumber && input.number_choice !== undefined) return failure(400, 'invalid_request');
  const key = await tx.signingKey(input.device_id, input.key_id);
  if (!key) return failure(403, 'device_not_enrolled');
  if (!verifyDecision(key, row, input)) return failure(403, 'invalid_signature');
  if (needsNumber && !matchesNumber(row.expectedNumber, input.number_choice)) {
    // A failed approval must neither replay as a successful denial nor roll back
    // on a conflicting idempotency key from another challenge.
    if (row.status === 'pending' && !await tx.resolve({ ...receipt(input), status: 'denied', idempotencyKey: null })) {
      return failure(410, 'challenge_expired');
    }
    return failure(400, 'invalid_number_choice');
  }
  return undefined;
}

async function decideLocked(tx: MobileTransaction, userId: string, origin: string, input: Decision): Promise<Result> {
  const row = tx.challenge;
  if (!visible(row, userId, origin)) return failure(404, 'challenge_not_found');
  const fields = receipt(input);
  const changed = row.status === 'pending';
  if (!changed && row.status !== 'expired' && !isReplay(row, fields)) return failure(409, 'already_resolved');
  if (expired(row)) return failure(410, 'challenge_expired');
  const error = await validateProof(tx, row, input);
  if (error) return error;
  if (changed && !await tx.resolve(fields)) return failure(410, 'challenge_expired');
  return { status: 200, body: { challenge_id: row.challengeId, status: fields.status }, changed };
}

function audit(userId: string, id: string, details: string, reported = false) {
  SecurityMonitor.logSecurityEvent({
    type: 'OPERATION_COMPLETED', severity: reported ? 'HIGH' : 'LOW', source: 'CompanionAuthChallenges',
    details, metadata: { user_id: userId, challenge_id: id, report_unrecognized: reported },
  });
}

export class AuthChallenges {
  readonly origin: string;

  constructor(private readonly store: ChallengeStore, baseUrl: string,
    private readonly windows: CompanionAuthOptions['windows'], private readonly push: Pick<ApnsPushDispatcher, 'dispatch'>) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Companion requires an HTTPS origin');
    this.origin = url.origin;
  }

  private create(kind: Challenge['kind'], requesterSummary: string, approximateLocation: string): Challenge {
    const createdAt = new Date();
    return {
      challengeId: randomBytes(24).toString('base64url'), kind, status: 'pending', userId: null,
      origin: this.origin, requesterSummary, approximateLocation: coarseLocation(approximateLocation), createdAt,
      expiresAt: new Date(createdAt.getTime() + 90_000), resolvedAt: null,
      approvedByDeviceId: null, approvedByKeyId: null, confirmationMethod: null, reportUnrecognized: false,
      pollTokenHash: null, expectedNumber: null, numberChoices: null, idempotencyKey: null,
    };
  }

  async createQr(summary: string, location = 'Unknown') {
    const token = randomBytes(32).toString('base64url');
    const row = this.create('qr_login', summary, location);
    await this.store.insert({ ...row, pollTokenHash: pollDigest(token).toString('hex') });
    return { challenge_id: row.challengeId, qr_url: this.origin + '/qr-login?challenge=' + row.challengeId + '&v=1',
      poll_token: token, expires_at: row.expiresAt.toISOString() };
  }

  /** Only the initiating MFA transaction receives the number for display. */
  async createPushMfaChallenge(userId: string, summary: string, location = 'Unknown') {
    if (!await reserveRequest(this.windows, userId, 'companion:push-mfa', 3, env.DOLLHOUSE_COMPANION_PUSH_MFA_PER_HOUR)) {
      return null;
    }
    const row = { ...this.create('push_mfa', summary, location), userId, ...numberMatch() };
    await this.store.insert(row);
    audit(userId, row.challengeId, 'Push MFA requested');
    const delivered = await this.push.dispatch(userId, {
      title: 'Dollhouse', body: 'Sign-in verification requested',
      category: 'AUTH_MFA_CHALLENGE', interruptionLevel: 'time-sensitive',
      expiration: Math.floor(row.expiresAt.getTime() / 1000),
      userInfo: { challenge_id: row.challengeId, url: 'com.dollhouse.companion:/auth-challenge/' + row.challengeId },
    });
    if (!delivered) return null;
    return { challenge_id: row.challengeId, expected_number: row.expectedNumber, expires_at: row.expiresAt.toISOString() };
  }

  /** The login transaction supplies its own stored challenge ID and verified principal. */
  async consumePushMfaChallenge(userId: string, id: string): Promise<boolean> {
    const consumed = await this.store.consumePush(userId, id, this.origin);
    if (consumed) audit(userId, id, 'Push MFA consumed');
    return consumed;
  }

  async inspect(userId: string, id: string): Promise<Result> {
    const row = await this.store.inspect(userId, id);
    if (!visible(row, userId, this.origin)) return failure(404, 'challenge_not_found');
    return { status: 200, body: {
      challenge_id: id, kind: row.kind, origin: row.origin,
      status: mobileStatus(row),
      requester_summary: row.requesterSummary, approximate_location: coarseLocation(row.approximateLocation),
      created_at: row.createdAt.toISOString(), expires_at: row.expiresAt.toISOString(),
      ...(row.kind === 'push_mfa' ? { number_choices: row.numberChoices } : {}),
    } };
  }

  async decide(userId: string, id: string, input: Decision): Promise<Result> {
    try {
      const result = await this.store.decide(userId, id, tx => decideLocked(tx, userId, this.origin, input));
      const code = result.body.code;
      if (code === 'invalid_signature' || code === 'invalid_number_choice' || code === 'device_not_enrolled') {
        SecurityMonitor.logSecurityEvent({
          type: 'VERIFICATION_FAILED', severity: 'MEDIUM', source: 'CompanionAuthChallenges',
          details: 'Companion challenge verification failed', metadata: { user_id: userId, challenge_id: id, code },
        });
      }
      if (result.changed) audit(userId, id, 'Companion challenge ' + result.body.status, input.report_unrecognized);
      return result;
    } catch (error) {
      if (isUniqueViolation(error)) return failure(409, 'already_resolved');
      throw error;
    }
  }

  async poll(id: string, token: string): Promise<Result> {
    const row = await this.store.findQr(id);
    if (row?.origin !== this.origin || !row.pollTokenHash
      || !timingSafeEqual(pollDigest(token), Buffer.from(row.pollTokenHash, 'hex'))) {
      return failure(403, 'invalid_poll_token');
    }
    if (row.status === 'consumed') return failure(409, 'already_resolved');
    const body = { challenge_id: id, expires_at: row.expiresAt.toISOString() };
    if (expired(row)) return { status: 200, body: { ...body, status: 'expired' } };
    if (row.status !== 'approved') return { status: 200, body: { ...body, status: row.status } };
    const userId = await this.store.consumeQr(id, row.pollTokenHash);
    if (!userId) return failure(409, 'already_resolved');
    audit(userId, id, 'QR login consumed');
    return { status: 200, body: { ...body, status: 'consumed', user_id: userId } };
  }
}
