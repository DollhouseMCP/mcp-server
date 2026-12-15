import type { IRateLimitStore } from '../auth/embedded-as/storage/IRateLimitStore.js';
import type { RedemptionLimiter } from './PostgresBilling.js';

/** CAS-backed shared limiter, including failed code guesses; no plaintext codes in keys. */
export class PromoRateLimiter implements RedemptionLimiter {
  constructor(private readonly store: IRateLimitStore, private readonly clock = Date.now) {}
  async consume(key: string): Promise<boolean> {
    const now = this.clock();
    const result = await this.store.update<number[], boolean>('billing:promo', key, previous => {
      const recent = (previous ?? []).filter(time => time > now - 60_000);
      const allowed = recent.length < 5;
      return { state: allowed ? [...recent, now] : recent, result: allowed };
    }, { expiresAt: now + 60_000 });
    return result.result === true;
  }
}
