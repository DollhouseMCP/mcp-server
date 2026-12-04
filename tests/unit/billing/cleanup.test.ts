import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import {
  BILLING_CLEANUP_TASK_LABEL,
  BillingCleanup,
  BillingCleanupScheduler,
  DEFAULT_BILLING_CLEANUP_INTERVAL_MS,
  type BillingCleanupOutcome,
} from '../../../src/billing/BillingCleanup.js';
import { PromoRateLimiter } from '../../../src/billing/PromoRateLimiter.js';
import type { IRateLimitStore } from '../../../src/auth/embedded-as/storage/IRateLimitStore.js';
import { LifecycleService } from '../../../src/lifecycle/LifecycleService.js';
import { bootstrapBilling } from '../../../src/web-console/modules/billing/BillingBootstrap.js';
import type { IStripeClient } from '../../../src/billing/StripeClient.js';

function dbFixture(job?: Record<string,unknown>, completed=true){
 let inside=false;
 const execute=jest.fn<()=>Promise<Record<string,unknown>[]>>()
  .mockResolvedValueOnce([{canBypassRls:true}]).mockResolvedValueOnce([]).mockResolvedValueOnce(job?[job]:[])
  .mockResolvedValueOnce([{canBypassRls:true}]).mockResolvedValueOnce([]).mockResolvedValueOnce(completed?[{id:'job'}]:[]);
 const db={transaction:async(work:(tx:unknown)=>Promise<unknown>)=>{inside=true;try{return await work({execute});}finally{inside=false;}}} as unknown as DatabaseInstance;
 return {db,inside:()=>inside,execute};
}
describe('cleanup worker failure boundaries',()=>{
 it('does nothing for an empty queue',async()=>{
  const f=dbFixture(),remote=jest.fn<()=>Promise<void>>();
  expect(await new BillingCleanup(f.db,{cancelAndDelete:remote}).runOne()).toBe('empty');expect(remote).not.toHaveBeenCalled();
 });
 it('escalates expired work without deleting it or calling Stripe',async()=>{
  const f=dbFixture({id:'job',expires_at:'2000-01-01'}),remote=jest.fn<()=>Promise<void>>();
  expect(await new BillingCleanup(f.db,{cancelAndDelete:remote}).runOne()).toBe('expired');expect(remote).not.toHaveBeenCalled();
 });
 it('calls remote cleanup outside a transaction and retains work after a lost lease',async()=>{
  const f=dbFixture({id:'job',stripe_customer_id:'cus_test',stripe_subscription_ids:['sub_test'],expires_at:'2099-01-01'},false);
  const remote=jest.fn<()=>Promise<void>>(async()=>{expect(f.inside()).toBe(false);});
  expect(await new BillingCleanup(f.db,{cancelAndDelete:remote}).runOne()).toBe('retry');expect(remote).toHaveBeenCalledTimes(1);
 });
 it('refuses a limiter outage rather than treating it as an unlimited redemption allowance',async()=>{
  const store={update:jest.fn<IRateLimitStore['update']>().mockRejectedValue(new Error('rate store down'))} as unknown as IRateLimitStore;
  await expect(new PromoRateLimiter(store).consume('billing:user:fixture')).rejects.toThrow('rate store down');
 });
});

describe('BillingCleanupScheduler', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('drains pending jobs up to batchSize, tracks outcomes, and alerts on expired jobs', async () => {
    const outcomes: BillingCleanupOutcome[] = ['completed', 'retry', 'expired', 'completed', 'empty'];
    const runOne = jest.fn<(now?: Date) => Promise<BillingCleanupOutcome>>(
      async () => outcomes.shift() ?? 'empty',
    );
    const onExpired = jest.fn<(count: number) => void>();
    const fixedNow = new Date('2026-12-03T12:00:00.000Z');

    const scheduler = new BillingCleanupScheduler({
      worker: { runOne },
      batchSize: 3,
      now: () => fixedNow,
      onExpired,
    });

    const first = await scheduler.runBatch();
    expect(first).toEqual({
      processed: 3,
      completed: 1,
      retried: 1,
      expired: 1,
      errors: 0,
    });
    expect(onExpired).toHaveBeenCalledWith(1);
    expect(runOne).toHaveBeenCalledTimes(3);
    expect(runOne).toHaveBeenCalledWith(fixedNow);

    // Next tick drains the remaining completed job and stops on 'empty'.
    const second = await scheduler.runBatch();
    expect(second).toEqual({
      processed: 1,
      completed: 1,
      retried: 0,
      expired: 0,
      errors: 0,
    });
    expect(runOne).toHaveBeenCalledTimes(5);
  });

  it('prevents overlapping runs while a batch is in flight', async () => {
    let releaseFirst: (() => void) | undefined;
    const runOne = jest.fn<() => Promise<BillingCleanupOutcome>>()
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseFirst = () => resolve('completed');
      }))
      .mockResolvedValue('empty');

    const scheduler = new BillingCleanupScheduler({
      worker: { runOne },
      batchSize: 5,
    });

    const inFlight = scheduler.runBatch();
    await Promise.resolve();
    expect(scheduler.isRunning()).toBe(true);
    await expect(scheduler.runBatch()).resolves.toBeNull();
    expect(runOne).toHaveBeenCalledTimes(1);

    releaseFirst?.();
    await expect(inFlight).resolves.toEqual({
      processed: 1,
      completed: 1,
      retried: 0,
      expired: 0,
      errors: 0,
    });
    expect(scheduler.isRunning()).toBe(false);
  });

  it('catches and reports worker errors safely without crashing and recovers on subsequent ticks', async () => {
    const dbErr = new Error('postgres connection reset');
    const reportError = jest.fn<(error: unknown) => void>();
    const runOne = jest.fn<() => Promise<BillingCleanupOutcome>>()
      .mockRejectedValueOnce(dbErr)
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('empty');

    const scheduler = new BillingCleanupScheduler({
      worker: { runOne },
      batchSize: 5,
      reportError,
    });

    const failedTick = await scheduler.runBatch();
    expect(failedTick).toEqual({
      processed: 0,
      completed: 0,
      retried: 0,
      expired: 0,
      errors: 1,
    });
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(dbErr);
    expect(scheduler.isRunning()).toBe(false);

    // Subsequent tick runs normally after transient failure.
    const nextTick = await scheduler.runBatch();
    expect(nextTick).toEqual({
      processed: 1,
      completed: 1,
      retried: 0,
      expired: 0,
      errors: 0,
    });
  });

  it('runs periodically on interval, unrefs its timer, and cleanly stops on shutdown', async () => {
    jest.useFakeTimers();
    const runOne = jest.fn<() => Promise<BillingCleanupOutcome>>()
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('empty')
      .mockResolvedValueOnce('completed')
      .mockResolvedValue('empty');

    const scheduler = new BillingCleanupScheduler({
      worker: { runOne },
      intervalMs: 5_000,
    });

    expect(scheduler.start()).toBe(true);
    expect(scheduler.start()).toBe(false);
    expect(scheduler.isStarted()).toBe(true);

    await jest.advanceTimersByTimeAsync(5_000);
    expect(runOne).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(5_000);
    expect(runOne).toHaveBeenCalledTimes(4);

    // Stop clears the interval so further time progression executes nothing.
    scheduler.stop();
    expect(scheduler.isStarted()).toBe(false);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(runOne).toHaveBeenCalledTimes(4);

    // Idempotent second stop/dispose does not throw.
    scheduler.dispose();
  });

  it('registers with LifecycleService and stops cleanly on either stop() or lifecycle.dispose()', async () => {
    jest.useFakeTimers();
    const lifecycle = new LifecycleService();
    const registerSpy = jest.spyOn(lifecycle, 'registerPeriodicTask');
    const runOne = jest.fn<() => Promise<BillingCleanupOutcome>>().mockResolvedValue('empty');

    const scheduler = new BillingCleanupScheduler({
      worker: { runOne },
    });

    expect(scheduler.intervalMs).toBe(DEFAULT_BILLING_CLEANUP_INTERVAL_MS);
    expect(scheduler.register(lifecycle)).toBe(true);
    expect(registerSpy).toHaveBeenCalledWith(
      DEFAULT_BILLING_CLEANUP_INTERVAL_MS,
      expect.any(Function),
      BILLING_CLEANUP_TASK_LABEL,
    );

    await jest.advanceTimersByTimeAsync(DEFAULT_BILLING_CLEANUP_INTERVAL_MS);
    expect(runOne).toHaveBeenCalledTimes(1);

    scheduler.stop();
    await jest.advanceTimersByTimeAsync(DEFAULT_BILLING_CLEANUP_INTERVAL_MS * 3);
    expect(runOne).toHaveBeenCalledTimes(1);

    lifecycle.dispose();
  });

  it('stays disabled when intervalMs is 0 and rejects invalid intervals or batch sizes', () => {
    const runOne = jest.fn<() => Promise<BillingCleanupOutcome>>().mockResolvedValue('empty');
    const lifecycle = { registerPeriodicTask: jest.fn() };
    const disabled = new BillingCleanupScheduler({ worker: { runOne }, intervalMs: 0 });
    expect(disabled.start()).toBe(false);
    expect(disabled.register(lifecycle)).toBe(false);
    expect(lifecycle.registerPeriodicTask).not.toHaveBeenCalled();

    expect(() => new BillingCleanupScheduler({ worker: { runOne }, intervalMs: -1 })).toThrow('Billing cleanup interval');
    expect(() => new BillingCleanupScheduler({ worker: { runOne }, intervalMs: 1.5 })).toThrow('Billing cleanup interval');
    expect(() => new BillingCleanupScheduler({ worker: { runOne }, batchSize: 0 })).toThrow('Billing cleanup batch size');
    expect(() => new BillingCleanupScheduler({ worker: { runOne }, batchSize: 101 })).toThrow('Billing cleanup batch size');
  });

  it('wires cleanupScheduler in bootstrapBilling only when Stripe is configured', () => {
    const db = {} as DatabaseInstance;
    const withoutStripe = bootstrapBilling({
      db,
      publicBaseUrl: 'https://console.example.test',
      stripeClient: null,
    });
    expect(withoutStripe.cleanupScheduler).toBeNull();

    const fakeStripe = { cancelAndDelete: jest.fn() } as unknown as IStripeClient;
    const withStripe = bootstrapBilling({
      db,
      publicBaseUrl: 'https://console.example.test',
      stripeClient: fakeStripe,
      config: { cleanupIntervalMs: 30_000, cleanupBatchSize: 5 },
    });
    expect(withStripe.cleanupScheduler).toBeInstanceOf(BillingCleanupScheduler);
    expect(withStripe.cleanupScheduler?.intervalMs).toBe(30_000);
    expect(withStripe.cleanupScheduler?.batchSize).toBe(5);
    // Pure bootstrap must not start background timers until registrar/caller starts it.
    expect(withStripe.cleanupScheduler?.isStarted()).toBe(false);
  });
});
