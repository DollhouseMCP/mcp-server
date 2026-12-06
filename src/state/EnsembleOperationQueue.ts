import {logger} from '../utils/logger.js';

/** Session-owned FIFO locks. Edges describe nested outer -> inner acquisitions. */
export class EnsembleOperationQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly children = new Map<string, Map<string, number>>();

  async run<T>(reference: string, parent: string | undefined, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (parent) {
      if (this.reaches(reference, parent)) {
        logger.warn('Ensemble operation cycle', {parent, reference});
        throw new Error('Ensemble operation cycle detected');
      }
      const edges = this.children.get(parent) ?? new Map<string, number>();
      edges.set(reference, (edges.get(reference) ?? 0) + 1);
      this.children.set(parent, edges);
    }
    const previous = this.tails.get(reference) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(reference, current);
    try {
      await this.waitForTurn(previous, signal);
      return await work();
    } finally {
      // An aborted waiter must not let its successors overtake the current holder.
      void previous.then(() => {
        release();
        if (this.tails.get(reference) === current) this.tails.delete(reference);
      });
      if (parent) {
        const edges = this.children.get(parent)!;
        const remaining = edges.get(reference)! - 1;
        if (remaining) edges.set(reference, remaining);
        else edges.delete(reference);
        if (!edges.size) this.children.delete(parent);
      }
    }
  }

  private async waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return previous;
    const cancelled = () => new Error('Ensemble operation cancelled');
    if (signal.aborted) throw cancelled();
    let abort!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener('abort', abort, {once: true});
    });
    try {
      await Promise.race([previous, cancellation]);
      if (signal.aborted) throw cancelled();
    } finally { signal.removeEventListener('abort', abort); }
  }

  private reaches(start: string, target: string, visited = new Set<string>()): boolean {
    if (start === target) return true;
    if (visited.has(start)) return false;
    visited.add(start);
    for (const next of this.children.get(start)?.keys() ?? []) {
      if (this.reaches(next, target, visited)) return true;
    }
    return false;
  }
}
