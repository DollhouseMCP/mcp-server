import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import type { HookCredential } from './HookTypes.js';

/** Durable atomic sliding windows; installation traffic never spends another tenant's budget. */
export class HookRateLimiter {
  private readonly pending = new Map<string, { tail: Promise<void>; count: number }>();
  constructor(private readonly store: Pick<IRateLimitStore, 'update'>, private readonly now: () => number = Date.now) {}
  async consume(c: HookCredential): Promise<boolean> {
    let queue = this.pending.get(c.userId);
    if (!queue) {
      if (this.pending.size >= 4096) return false;
      queue = { tail: Promise.resolve(), count: 0 }; this.pending.set(c.userId, queue);
    }
    if (queue.count >= 128) return false;
    queue.count++;
    const previous = queue.tail;
    let release!: () => void;
    queue.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await this.consumeWindows(c); }
    finally { release(); queue.count--; if (queue.count === 0) this.pending.delete(c.userId); }
  }
  private async consumeWindows(c: HookCredential): Promise<boolean> {
    const at = this.now();
    const budgets = [
      { key: c.userId + ':' + c.installationId, scope: 'hook:installation:burst', window: 5000, limit: 60 },
      { key: c.userId + ':' + c.installationId, scope: 'hook:installation:sustained', window: 60000, limit: 300 },
      { key: c.userId, scope: 'hook:user:burst', window: 5000, limit: 120 },
      { key: c.userId, scope: 'hook:user:sustained', window: 60000, limit: 1200 },
    ];
    const results = await Promise.all(budgets.map(b => this.store.update<number[], boolean>(b.scope, b.key, previous => {
      const current = (previous ?? []).filter(t => Number.isFinite(t) && t > at - b.window);
      if (current.length >= b.limit) return { state: current, result: false };
      return { state: [...current, at], result: true };
    }, { expiresAt: at + b.window * 2 })));
    return results.every(r => r.result === true);
  }
}
