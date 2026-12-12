import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { HIGH_RISK_HOOK_PLATFORMS, normalizeHookPlatform, type HookPlatform } from '../../../utils/hookPlatforms.js';
import type { HookCredentialPolicyInput, PublicHookCredential } from './HookTypes.js';

export const HOOK_DEVICE_TTL = 600;
export const HOOK_DEVICE_INTERVAL = 3;
const USER_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const USER_CODE_PATTERN = /^[23456789A-HJ-NP-Za-hj-np-z]{4}-?[23456789A-HJ-NP-Za-hj-np-z]{4}$/u;

interface HookDeviceOptions {
  platforms: HookPlatform[];
  deviceLabel: string | null;
  highRiskOnly: boolean;
}
export interface HookDevicePreview extends HookDeviceOptions {
  userCode: string;
  expiresAt: Date;
  status: 'pending' | 'approved' | 'denied';
}
export interface HookDeviceInstallation {
  platform: HookPlatform;
  installationId: string;
  endpoint: string;
  token: string;
  expiresAt: string;
  highRiskOnly: boolean;
}
export type HookDevicePollResult =
  | { status: 'pending' | 'denied' | 'expired' | 'slow_down' }
  | { status: 'approved'; installations: HookDeviceInstallation[] };
export type HookDeviceDecision =
  | { status: 'denied' }
  | { status: 'approved'; platforms: HookPlatform[]; installations: PublicHookCredential[] };

export interface HookDeviceStore {
  start(deviceHash: string, request: HookDeviceOptions): Promise<string>;
  preview(userCode: string, userId: string): Promise<HookDevicePreview | null>;
  decide(userCode: string, userId: string, input: HookCredentialPolicyInput | null): Promise<HookDeviceDecision | null>;
  poll(deviceHash: string): Promise<HookDevicePollResult>;
}

export function hookDeviceBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  throw new Error('An object is required');
}

export function parseHookDeviceOptions(body: unknown): HookDeviceOptions {
  const { platforms, deviceLabel, highRiskOnly = false } = hookDeviceBody(body);
  if (!Array.isArray(platforms) || platforms.length < 1 || platforms.length > 32 || typeof highRiskOnly !== 'boolean') {
    throw new Error('Choose one or more supported hook platforms');
  }
  const unique = new Set<HookPlatform>();
  for (const value of platforms) {
    const platform = normalizeHookPlatform(value);
    if (!platform) throw new Error('Unknown hook platform');
    if (highRiskOnly && !HIGH_RISK_HOOK_PLATFORMS.has(platform)) {
      throw new Error('High-risk-only setup is supported by Claude Code and VS Code');
    }
    unique.add(platform);
  }
  return { platforms: [...unique], deviceLabel: parseDeviceLabel(deviceLabel), highRiskOnly };
}

function parseDeviceLabel(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 120 || !value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error('Invalid device label');
  }
  return value.trim();
}

export function normalizeHookUserCode(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const code = value.trim();
  if (!USER_CODE_PATTERN.test(code)) return null;
  const compact = code.replace('-', '').toUpperCase();
  return compact.slice(0, 4) + '-' + compact.slice(4);
}

export function newHookUserCode(): string {
  const code = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join('');
  return code.slice(0, 4) + '-' + code.slice(4);
}

export function newHookDeviceCode(): string {
  return randomBytes(32).toString('base64url');
}

export function hashHookDeviceCode(value: unknown): string | null {
  // The last character of a canonical 32-byte base64url value has only 4 significant bits.
  if (typeof value !== 'string' || value.length !== 43 || !/^[a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(value)) return null;
  return createHash('sha256').update(value).digest('hex');
}

const budgets = { start: 20, poll: 180, console: 30 } as const;
const WINDOW = 60_000;

export function takeHookDeviceQuota(store: Pick<IRateLimitStore, 'update'>, operation: keyof typeof budgets, key: string) {
  const at = Date.now();
  return store.update<number[], boolean>('hook:device:' + operation, key, previous => {
    const current = (previous ?? []).filter(t => t > at - WINDOW);
    return current.length >= budgets[operation]
      ? { state: current, result: false }
      : { state: [...current, at], result: true };
  }, { expiresAt: at + WINDOW * 2 });
}
