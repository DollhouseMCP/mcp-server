export interface KeyedLockLease {
  readonly contended: boolean;
  readonly ready: Promise<void>;
  readonly release: () => void;
}

export class AsyncKeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Synchronously claim a tail slot for `key`. Callers must await `ready`
   * before entering their critical section and call `release()` on every path,
   * including failures before the critical section starts.
   */
  acquire(key: string): KeyedLockLease {
    const previous = this.tails.get(key);
    let resolveCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    const tail = previous ? previous.then(() => current) : current;
    this.tails.set(key, tail);

    let predecessorDone = previous === undefined;
    if (previous) {
      void previous.then(() => {
        predecessorDone = true;
      });
    }

    const cleanup = (): void => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    };

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      resolveCurrent();
      if (predecessorDone) {
        cleanup();
      } else {
        void tail.then(cleanup);
      }
    };

    return {
      contended: previous !== undefined,
      ready: previous ?? Promise.resolve(),
      release,
    };
  }

  async runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const lease = this.acquire(key);
    await lease.ready;
    try {
      return await operation();
    } finally {
      lease.release();
    }
  }

  get size(): number {
    return this.tails.size;
  }

  keys(): IterableIterator<string> {
    return this.tails.keys();
  }

  /**
   * Drop all tracked tails. Only call when no operation holds or waits on a lock:
   * clearing during active work lets a new caller on the same key run concurrently
   * with existing holders, and pre-clear leases still wake pre-clear waiters on
   * release while their map cleanup becomes a no-op (never deleting post-clear entries).
   */
  clear(): void {
    this.tails.clear();
  }
}
