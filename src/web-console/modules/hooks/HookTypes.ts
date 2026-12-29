import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { SUPPORTED_PLATFORMS } from '../../../handlers/mcp-aql/evaluatePermission.js';
import type { HookApprovalGrant, HookPolicyCheck } from './HookApprovalGrant.js';
import type { ModelIntegrity } from '../../../utils/modelIntegrity.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';

export type HookBindingMode = 'pinned' | 'host-strictest-union' | 'strict-single';
export interface HookBaselineElement { type: 'personas' | 'skills' | 'agents' | 'memories' | 'ensembles'; name: string }
export interface HookCredential {
  id: string; userId: string; installationId: string; hostPlatform: string;
  tokenHash: string; scope: 'permission:evaluate'; authzVersion: number; version: number;
  pinnedSessionId: string | null; bindingMode: HookBindingMode;
  zeroSessionPolicy: 'unavailable' | 'baseline'; baselineElements: HookBaselineElement[];
  createdAt: Date; expiresAt: Date; revokedAt: Date | null; lastUsedAt: Date | null;
}
export type PublicHookCredential = Omit<HookCredential, 'tokenHash' | 'authzVersion'>;
export interface HookDecisionAudit {
  model_integrity?: ModelIntegrity;
  id: string; userId: string; credentialId: string; installationId: string;
  toolName: string; inputHash: string; decision: 'allow' | 'deny' | 'ask' | 'outage';
  reasonCode: 'policy' | 'session_unavailable' | 'approval_required' | 'rate_limited' | 'evaluation_unavailable';
  sessionIds: string[]; createdAt: Date;
}
export interface HookStore {
  issue(userId: string, input: HookCredentialInput): Promise<{ credential: PublicHookCredential; token: string }>;
  verify(authorization: unknown): Promise<HookCredential | null>;
  list(userId: string): Promise<PublicHookCredential[]>;
  update(userId: string, id: string, input: HookCredentialInput, rotate: boolean): Promise<{ credential: PublicHookCredential; token?: string } | null>;
  revoke(userId: string, id: string): Promise<boolean>;
  purgeInactive(userId: string, id: string): Promise<'deleted' | 'active' | 'not_found'>;
  clearInactive(userId: string): Promise<number>;
  revokeAllForUser?(userId: string, revokedAt?: Date): Promise<number>;
  audit(input: HookDecisionAudit): Promise<void>;
  decisions(userId: string): Promise<HookDecisionAudit[]>;
  claimApprovals(credential: HookCredential, grants: HookApprovalGrant[], policy: HookPolicyCheck, audit?: HookDecisionAudit): Promise<boolean>;
}
export interface HookCredentialPolicyInput { pinnedSessionId: string | null; bindingMode: HookBindingMode;
  zeroSessionPolicy: 'unavailable' | 'baseline'; baselineElements: HookBaselineElement[];
  expiresInDays: number;
}
export interface HookCredentialInput extends HookCredentialPolicyInput {
  hostPlatform: string;
}
export function parseHookCredentialInput(raw: unknown): HookCredentialInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid hook configuration');
  const v = raw as Record<string, unknown>;
  if (typeof v.hostPlatform !== 'string' || !SUPPORTED_PLATFORMS.includes(v.hostPlatform)) throw new Error('Unknown hook platform');
  return { hostPlatform: v.hostPlatform, ...parseHookCredentialPolicy(v) };
}
export function parseHookCredentialPolicy(v: Record<string, unknown>): HookCredentialPolicyInput {
  const pin = v.pinnedSessionId ?? null;
  if (pin !== null && (typeof pin !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/u.test(pin))) throw new Error('Invalid session pin');
  const mode = pin ? 'pinned' : v.bindingMode ?? 'host-strictest-union';
  if (mode !== 'pinned' && mode !== 'host-strictest-union' && mode !== 'strict-single' || mode === 'pinned' && !pin) throw new Error('Invalid binding mode');
  const zero = v.zeroSessionPolicy ?? 'unavailable';
  if (zero !== 'unavailable' && zero !== 'baseline') throw new Error('Invalid zero-session policy');
  const baselineElements = parseBaseline(v.baselineElements ?? []);
  if (zero === 'baseline' && !baselineElements.length) throw new Error('An explicit nonempty baseline is required');
  const days = v.expiresInDays ?? 30;
  if (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1 || days > 90) throw new Error('Expiry must be 1 to 90 days');
  return { pinnedSessionId: pin as string | null, bindingMode: mode,
    zeroSessionPolicy: zero, baselineElements, expiresInDays: days };
}
function parseBaseline(baseline: unknown): HookBaselineElement[] {
  if (!Array.isArray(baseline) || baseline.length > 64) throw new Error('Invalid baseline');
  return baseline.map((e: unknown): HookBaselineElement => {
    if (!e || typeof e !== 'object' || !('type' in e) || !('name' in e) ||
        !['personas', 'skills', 'agents', 'memories', 'ensembles'].includes(String(e.type)) ||
        typeof e.name !== 'string' || !e.name.trim() || e.name.length > 200 || /\p{Cc}/u.test(e.name)) throw new Error('Invalid baseline element');
    return { type: e.type as HookBaselineElement['type'], name: e.name.normalize('NFC') };
  });
}
export function newHookToken(id: string): string { assertUuid(id, 'credentialId'); return 'dhk_' + id + '.' + randomBytes(32).toString('base64url'); }
export function hookTokenHash(token: string): string { return createHash('sha256').update(token).digest('hex'); }
export function hookTokenId(authorization: unknown): { id: string; hash: string } | null {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer (dhk_([a-f0-9-]{36})\.[a-z0-9_-]{43})$/iu.exec(authorization);
  if (match?.[0] !== authorization) return null;
  try { assertUuid(match[2], 'credentialId'); } catch { return null; }
  return { id: match[2], hash: hookTokenHash(match[1]) };
}
export function publicHookCredential(c: HookCredential): PublicHookCredential {
  const { tokenHash: _hash, authzVersion: _authz, ...publicFields } = c;
  return publicFields;
}
export function createHookCredential(userId: string, input: HookCredentialInput, authzVersion: number, now = new Date()) {
  assertUuid(userId, 'userId'); const id = randomUUID(), token = newHookToken(id);
  const { expiresInDays, ...binding } = input;
  const credential: HookCredential = { id, userId, installationId: randomUUID(), ...binding,
    tokenHash: hookTokenHash(token), scope: 'permission:evaluate', authzVersion, version: 1,
    createdAt: now, expiresAt: new Date(now.getTime() + expiresInDays * 86400000), revokedAt: null, lastUsedAt: null };
  return { credential, token };
}
