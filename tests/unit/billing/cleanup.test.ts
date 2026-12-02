import { describe, expect, it, jest } from '@jest/globals';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import { BillingCleanup } from '../../../src/billing/BillingCleanup.js';
import { PromoRateLimiter } from '../../../src/billing/PromoRateLimiter.js';
import type { IRateLimitStore } from '../../../src/auth/embedded-as/storage/IRateLimitStore.js';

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
