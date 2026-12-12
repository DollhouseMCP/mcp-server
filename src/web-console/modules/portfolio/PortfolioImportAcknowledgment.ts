import { createHash } from 'node:crypto';
import type { IConsoleOpaqueValueService } from '../../security/ConsoleOpaqueValues.js';

export const IMPORT_POLICY_VERSION = 'hosted-import/2';
const TTL_MS = 10 * 60 * 1000;

export interface ImportAcknowledgment {
  readonly action?: 'trust' | 'quarantine';
  readonly workspace: string;
  readonly userId: string;
  readonly itemDigest: string;
  readonly ruleIds: readonly string[];
}

export function importItemDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function signedValue(binding: ImportAcknowledgment, expires: number, policy = IMPORT_POLICY_VERSION): string {
  const rules = [...new Set(binding.ruleIds)].sort((a, b) => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
  return JSON.stringify([policy, binding.action ?? 'quarantine', binding.workspace, binding.userId,
    binding.itemDigest, rules, expires]);
}

export class PortfolioImportAcknowledgments {
  constructor(private readonly signer: IConsoleOpaqueValueService, private readonly policy = IMPORT_POLICY_VERSION) {}

  issue(binding: ImportAcknowledgment, now: Date): string {
    const expires = now.getTime() + TTL_MS;
    const signature = this.signer.hashOpaqueValue(signedValue(binding, expires, this.policy)).toString('base64url');
    return `${expires}.${signature}`;
  }

  verify(token: string | undefined, binding: ImportAcknowledgment, now: Date): boolean {
    const match = token && /^(\d{1,16})\.([\w-]{43})$/u.exec(token);
    if (!match) return false;
    const expires = Number(match[1]);
    const current = now.getTime();
    const signature = Buffer.from(match[2], 'base64url');
    return expires > current && expires <= current + TTL_MS && signature.toString('base64url') === match[2] &&
      this.signer.matchesHash(signedValue(binding, expires, this.policy), signature);
  }
}
