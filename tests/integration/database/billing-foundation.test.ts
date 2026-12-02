import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { withSystemContext } from '../../../src/database/admin.js';
import { withUserContext } from '../../../src/database/rls.js';
import { getErrorCode } from '../../../src/database/db-utils.js';
import { users, userAdminRoles } from '../../../src/database/schema/index.js';
import * as b from '../../../src/database/schema/billing.js';
import { PostgresBilling, PromoService, generatePromoCode } from '../../../src/billing/PostgresBilling.js';
import { type PlanCatalog } from '../../../src/billing/model.js';
import { EntitlementReader } from '../../../src/billing/EntitlementReader.js';
import { UsageLedger } from '../../../src/billing/UsageLedger.js';
import { syncSubscription, type VerifiedSubscriptionSnapshot } from '../../../src/billing/SubscriptionSync.js';
import { AdminComps } from '../../../src/billing/AdminComps.js';
import { BillingCleanup } from '../../../src/billing/BillingCleanup.js';
import { applyBillingEvent } from '../../../src/billing/WebhookLedger.js';
import { purgeBillingUserDataWithTx } from '../../../src/billing/purge.js';
import { deleteConsolePrincipalWithTx } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { closeTestDb, getTestAdminDb, getTestDb, isDatabaseAvailable } from './test-db-helpers.js';

const limits=(n:number)=>({maxElements:n,maxStorageBytes:n*1000,maxSessions:n,retentionDays:n,supervisionCreditsMonthly:n});
const catalog:PlanCatalog={currency:'usd',tiers:{free:{...limits(1),supervisionCreditsMonthly:0},pro:limits(10),team:limits(20),business:limits(30),enterprise:limits(40)}};
const now=new Date();
const later=new Date(now.getTime()+86_400_000*10);
const prior=new Date(now.getTime()-86_400_000);
let available=false;
const ownedUsers:string[]=[];const ownedOrgs:string[]=[];const ownedPromos:string[]=[];const ownedCustomers:string[]=[];const ownedEvents:string[]=[];
const admin=()=>getTestAdminDb();
const service=()=>new PostgresBilling(admin(),catalog);
async function user():Promise<string>{const id=randomUUID();await admin().insert(users).values({id,username:`billing-test-${id}`});ownedUsers.push(id);return id;}
async function customer(userId:string){const stripeCustomerId=`cus_${randomUUID().replaceAll('-','')}`;ownedCustomers.push(stripeCustomerId);const [row]=await admin().insert(b.billingCustomers).values({userId,stripeCustomerId}).returning();return row;}
async function promo(overrides:Partial<typeof b.promoCodes.$inferInsert>={}){const code=generatePromoCode();const [row]=await admin().insert(b.promoCodes).values({codeHash:code.codeHash,codePrefix:code.codePrefix,tier:'pro',modules:['gateway'],durationDays:30,...overrides}).returning();ownedPromos.push(row.id);return {row,code};}
async function sqlCode(work:Promise<unknown>,code:string){try{await work;throw new Error('Expected PostgreSQL refusal');}catch(error){expect(getErrorCode(error)).toBe(code);}}
async function subscription(userId:string,modules:('dollhouse'|'gateway'|'adapters')[]=['dollhouse','gateway']){
 const c=await customer(userId);
 const input:VerifiedSubscriptionSnapshot={subscription:{stripeSubscriptionId:`sub_${randomUUID()}`,tier:'pro',billingInterval:'month',status:'active',seatQuantity:1,currency:'usd',currentPeriodStart:prior,currentPeriodEnd:later},
 items:modules.map(module=>({module,stripeItemId:'si_bundle',stripePriceId:'price_bundle'})),fetchedAt:now};
 await syncSubscription(admin(),{userId},input);return {c,input};
}

beforeAll(async()=>{available=await isDatabaseAvailable();if(!available&&process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE==='1')throw new Error('Billing PostgreSQL proof required');});
afterAll(async()=>{
 if(!available)return;
 await admin().delete(userAdminRoles).where(inArray(userAdminRoles.userId,ownedUsers));
 await ownedUsers.reduce<Promise<void>>(async(prev,id)=>{await prev;await withSystemContext(admin(),async tx=>{await purgeBillingUserDataWithTx(tx,id);await tx.delete(users).where(eq(users.id,id));});},Promise.resolve());
 await ownedOrgs.reduce<Promise<void>>(async(prev,id)=>{await prev;await admin().delete(b.organizations).where(eq(b.organizations.id,id));},Promise.resolve());
 await ownedPromos.reduce<Promise<void>>(async(prev,id)=>{await prev;await admin().delete(b.promoCodes).where(eq(b.promoCodes.id,id));},Promise.resolve());
 await ownedCustomers.reduce<Promise<void>>(async(prev,id)=>{await prev;await admin().delete(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId,id));},Promise.resolve());
 await ownedEvents.reduce<Promise<void>>(async(prev,id)=>{await prev;await admin().delete(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId,id));},Promise.resolve());
 await closeTestDb();
});

describe('billing migrations and real tenant role',()=>{
 it('has forced RLS on every new table, no tenant mutation policies, and restricted definer RPCs',async()=>{
  if(!available)return;
  const names=['organizations','billing_customers','subscriptions','subscription_items','entitlements','module_entitlements','admin_comps','promo_codes','promo_redemptions','billing_webhook_events','supervision_usage_events','supervision_usage_periods','billing_cleanup_jobs'];
  const tables=await admin().execute(sql`SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY(ARRAY[${sql.join(names.map(n=>sql`${n}`),sql`, `)}]::text[])`);
  expect(tables).toHaveLength(names.length);expect(tables.every(t=>t.relrowsecurity&&t.relforcerowsecurity)).toBe(true);
  const policies=await admin().execute(sql`SELECT tablename,cmd FROM pg_policies WHERE schemaname='public' AND tablename=ANY(ARRAY[${sql.join(names.map(n=>sql`${n}`),sql`, `)}]::text[])`);
  expect(policies).toHaveLength(5);expect(policies.every(p=>p.cmd==='SELECT')).toBe(true);
  const roles=await getTestDb().execute(sql`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`);
  expect(roles[0]).toMatchObject({rolsuper:false,rolbypassrls:false});
  const privileges=await admin().execute(sql`SELECT has_function_privilege('dollhouse_app','public.billing_redeem_promo(text,uuid,uuid,boolean)','EXECUTE') AS promo,has_function_privilege('dollhouse_app','public.billing_spend_credits(uuid,uuid,text,timestamptz,timestamptz,integer,text,integer)','EXECUTE') AS spend`);
  expect(privileges[0]).toMatchObject({promo:false,spend:false});
 });
 it('allows own-row SELECT only; deny-all tables hide all rows and every tenant write fails',async()=>{
  if(!available)return;
  const a=await user(),other=await user();await subscription(a);await subscription(other);
  await service().reconcile({userId:a});await service().reconcile({userId:other});
  const {code}=await promo();const promos=new PromoService(admin(),{consume:async()=>true});await promos.redeem({userId:a},code.code);
  await admin().insert(b.supervisionUsagePeriods).values([{userId:a,periodStart:prior,periodEnd:later},{userId:other,periodStart:prior,periodEnd:later}]);
  const readOnly=[b.subscriptions,b.entitlements,b.moduleEntitlements,b.promoRedemptions,b.supervisionUsagePeriods];
  for(const table of readOnly){
   const rows=await withUserContext(getTestDb(),a,tx=>tx.select().from(table));
   expect(rows.length).toBeGreaterThan(0);
   if(table===b.moduleEntitlements)expect(rows).toHaveLength(3);else expect(rows).toHaveLength(1);
   // DELETE/UPDATE see no writable rows, rather than allowing tenant mutation.
   const removed=await withUserContext(getTestDb(),a,tx=>tx.delete(table).returning());expect(removed).toHaveLength(0);
  }
  for(const table of [b.organizations,b.billingCustomers,b.promoCodes,b.adminComps,b.billingWebhookEvents,b.supervisionUsageEvents,b.billingCleanupJobs,b.subscriptionItems]){
   expect(await withUserContext(getTestDb(),a,tx=>tx.select().from(table))).toHaveLength(0);
   expect(await withUserContext(getTestDb(),a,tx=>tx.delete(table).returning())).toHaveLength(0);
  }
  await sqlCode(withUserContext(getTestDb(),a,tx=>tx.insert(b.billingCustomers).values({userId:a,stripeCustomerId:'cus_forbidden'})),'42501');
  await sqlCode(withUserContext(getTestDb(),a,tx=>tx.insert(b.organizations).values({})),'42501');
  await sqlCode(withUserContext(getTestDb(),a,tx=>tx.execute(sql`SELECT public.billing_redeem_promo(${code.codeHash},${a}::uuid,NULL,false)`)),'42501');
  await sqlCode(withUserContext(getTestDb(),a,tx=>tx.execute(sql`SELECT public.billing_spend_credits(${a}::uuid,NULL,'forbidden',NOW(),NOW()+INTERVAL '1 month',1,'llm',1)`)),'42501');
 });
 it('supports an org FK from day one while denying all org tenant access',async()=>{
  if(!available)return;const [org]=await admin().insert(b.organizations).values({}).returning();ownedOrgs.push(org.id);
  const code=await promo();await new PromoService(admin(),{consume:async()=>true}).redeem({orgId:org.id},code.code.code);
  expect((await service().reconcile({orgId:org.id})).effectiveTier).toBe('pro');
  await sqlCode(new PromoService(admin(),{consume:async()=>true}).redeem({orgId:org.id},code.code.code),'PB002');
  const stripeCustomerId=`cus_${randomUUID()}`;ownedCustomers.push(stripeCustomerId);
  await admin().insert(b.billingCustomers).values({orgId:org.id,stripeCustomerId});
  await sqlCode(admin().insert(b.billingCustomers).values({orgId:org.id,stripeCustomerId:`cus_${randomUUID()}`}),'23505');
  const u=await user();expect(await withUserContext(getTestDb(),u,tx=>tx.select().from(b.entitlements))).toHaveLength(0);
  await sqlCode(admin().insert(b.billingCustomers).values({orgId:randomUUID(),stripeCustomerId:'cus_missing_org'}),'23503');
 });
});

describe('atomic promo redemption',()=>{
 it('serializes a final-slot race, keeps the counter exact, and rejects duplicate principals',async()=>{
  if(!available)return;
  const ids=await Promise.all([user(),user(),user(),user()]);const {row,code}=await promo({maxRedemptions:1});
  const ps=new PromoService(admin(),{consume:async()=>true});
  const results=await Promise.allSettled(ids.map(userId=>ps.redeem({userId},code.code)));
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  for(const r of results)if(r.status==='rejected')expect(getErrorCode(r.reason)).toBe('PB005');
  const [saved]=await admin().select().from(b.promoCodes).where(eq(b.promoCodes.id,row.id));expect(saved.redemptionsCount).toBe(1);
  const winning=ids[results.findIndex(r=>r.status==='fulfilled')];await sqlCode(ps.redeem({userId:winning},code.code),'PB002');
 });
 it.each([
  [{active:false},'PB003'],[{expiresAt:prior},'PB004'],[{requiresCard:true},'PB006'],
 ] as const)('refuses an ineligible promo %j',async(overrides,code)=>{
  if(!available)return;const u=await user();const p=await promo(overrides);await sqlCode(new PromoService(admin(),{consume:async()=>true}).redeem({userId:u},p.code.code),code);
  expect((await admin().select().from(b.promoRedemptions).where(eq(b.promoRedemptions.userId,u)))).toHaveLength(0);
 });
 it('treats an unknown card-verification result as unverified',async()=>{
  if(!available)return;const u=await user(),p=await promo({requiresCard:true});
  await sqlCode(admin().execute(sql`SELECT public.billing_redeem_promo(${p.code.codeHash},${u}::uuid,NULL,NULL)`),'PB006');
  expect(await new PromoService(admin(),{consume:async()=>true}).redeem({userId:u},p.code.code,true)).toMatch(/^[a-f0-9-]{36}$/);
 });
 it('snapshots the grant so editing a code cannot silently rewrite existing grants',async()=>{
  if(!available)return;const u=await user();const p=await promo({durationDays:2});
  await new PromoService(admin(),{consume:async()=>true}).redeem({userId:u},p.code.code);
  await admin().update(b.promoCodes).set({tier:'enterprise',modules:['adapters'],active:false}).where(eq(b.promoCodes.id,p.row.id));
  const snapshot=await service().reconcile({userId:u});expect(snapshot.effectiveTier).toBe('pro');expect(snapshot.modules[1].sourceType).toBe('promo');
 });
});

describe('usage cap and append-only ledger',()=>{
 async function spend(userId:string,k:string,n=1,cap=3){return admin().execute(sql`SELECT public.billing_spend_credits(${userId}::uuid,NULL,${k},${prior.toISOString()}::timestamptz,${later.toISOString()}::timestamptz,${n},'supervision',${cap}) AS used`);}
 it('enforces a cap under concurrency and deduplicates exact retries without changing entitlement versions',async()=>{
  if(!available)return;const u=await user();const original=await service().reconcile({userId:u});
  const attempts=await Promise.allSettled(Array.from({length:8},()=>spend(u,randomUUID())));
  expect(attempts.filter(r=>r.status==='fulfilled')).toHaveLength(3);
  for(const r of attempts)if(r.status==='rejected')expect(getErrorCode(r.reason)).toBe('PB008');
  const events=await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId,u));expect(events).toHaveLength(3);
  const replays=await Promise.all(Array.from({length:5},()=>spend(u,events[0].idempotencyKey)));
  expect(replays.every(r=>r[0].used===3)).toBe(true);
  expect((await service().version({userId:u}))?.version).toBe(original.authzVersion);
  await sqlCode(spend(u,events[0].idempotencyKey,2),'PB009');
  const other=await user();await sqlCode(spend(other,events[0].idempotencyKey),'PB009');
  await sqlCode(admin().update(b.supervisionUsageEvents).set({creditsDelta:5}).where(eq(b.supervisionUsageEvents.id,events[0].id)),'PB011');
  await sqlCode(admin().delete(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.id,events[0].id)),'PB011');
 });
 it('rejects expired non-Gateway grants before using their higher credit allowance',async()=>{
  if(!available)return;const u=await user();
  const p=await promo({durationDays:null});await new PromoService(admin(),{consume:async()=>true}).redeem({userId:u},p.code.code);
  const expiry=new Date(now.getTime()+60_000);
  await admin().insert(b.adminComps).values({userId:u,tier:'enterprise',modules:['adapters'],grantedBy:u,reason:'expiry regression',expiresAt:expiry});
  expect((await service().reconcile({userId:u},now)).supervisionCreditsMonthly).toBe(40);
  const ledger=new UsageLedger(admin(),catalog,1);
  expect((await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:1,kind:'llm'},now)).status).toBe('spent');
  await expect(ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:20,kind:'llm'},expiry)).rejects.toThrow('Billing unavailable');
  expect((await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId,u)))).toHaveLength(1);
 });
 it('resets monthly credits within annual subscriptions without sharing an annual cap',async()=>{
  if(!available)return;const u=await user();const {input}=await subscription(u);
  const first=new Date('2030-01-31T12:00:00Z'),second=new Date('2030-02-28T12:00:00Z'),end=new Date('2031-01-31T12:00:00Z');
  await syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,billingInterval:'year',currentPeriodStart:first,currentPeriodEnd:end},fetchedAt:new Date(now.getTime()+1)});
  await service().reconcile({userId:u},first);const ledger=new UsageLedger(admin(),catalog,1);
  expect(await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:10,kind:'llm'},first)).toEqual({status:'spent',creditsUsed:10});
  expect(await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:1,kind:'llm'},first)).toEqual({status:'human_confirmation_required'});
  expect(await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:10,kind:'llm'},second)).toEqual({status:'spent',creditsUsed:10});
  const buckets=await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId,u));expect(buckets).toHaveLength(2);
 });
 it('refuses null caps and rolls the bucket back if an event fails validation',async()=>{
  if(!available)return;const u=await user();
  await sqlCode(admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'llm',NULL)`),'PB007');
  await sqlCode(admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'',10)`),'23514');
  expect(await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId,u))).toHaveLength(0);
 });
 it('deduplicates simultaneous first attempts atomically, including org periods',async()=>{
  if(!available)return;const u=await user(),key=randomUUID();await Promise.all(Array.from({length:6},()=>spend(u,key,2,10)));
  expect(await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId,u))).toHaveLength(1);
  const [org]=await admin().insert(b.organizations).values({}).returning();ownedOrgs.push(org.id);
  const k=randomUUID();await admin().execute(sql`SELECT public.billing_spend_credits(NULL,${org.id}::uuid,${k},${prior.toISOString()}::timestamptz,${later.toISOString()}::timestamptz,2,'llm',2)`);
  const periods=await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.orgId,org.id));expect(periods[0].creditsUsed).toBe(2);
 });
 it('uses configured cents, current Stripe periods and explicit fallback instead of a silent security downgrade',async()=>{
  if(!available)return;const u=await user();const {c}=await subscription(u);await admin().update(b.billingCustomers).set({overLimitPolicy:'metered_cap',monthlySpendCapCents:6}).where(eq(b.billingCustomers.id,c.id));
  await service().reconcile({userId:u});const ledger=new UsageLedger(admin(),catalog,2);
  expect(await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:13,kind:'llm'})).toEqual({status:'spent',creditsUsed:13});
  expect(await ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:1,kind:'llm'})).toEqual({status:'human_confirmation_required'});
  const [period]=await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId,u));expect(period.periodStart).toEqual(prior);
  await admin().update(b.billingCustomers).set({monthlySpendCapCents:0}).where(eq(b.billingCustomers.id,c.id));
  await expect(ledger.spend({userId:u},{idempotencyKey:randomUUID(),credits:1,kind:'llm'})).rejects.toThrow('Billing unavailable');
 });
});

describe('idempotent reconciliation, invalidation and source sync',()=>{
 it('is stable for Free and active subscription, invalidates immediately on change and restores after reconciliation',async()=>{
  if(!available)return;const u=await user();const s=service();const free=await s.reconcile({userId:u});expect((await s.reconcile({userId:u})).authzVersion).toBe(free.authzVersion);
  const {input}=await subscription(u);expect((await s.version({userId:u}))?.dirty).toBe(true);
  const reader=new EntitlementReader(s);expect((await reader.read({userId:u})).status).toBe('unavailable');
  const active=await s.reconcile({userId:u});expect(active.effectiveTier).toBe('pro');expect((await reader.read({userId:u})).paidModules).toContain('gateway');
  expect((await s.reconcile({userId:u})).authzVersion).toBe(active.authzVersion);
  expect(await syncSubscription(admin(),{userId:u},{...input,fetchedAt:new Date(now.getTime()+1)})).toBe('unchanged');
  expect((await s.version({userId:u}))?.version).toBe(active.authzVersion);
  expect(await syncSubscription(admin(),{userId:u},{...input,fetchedAt:prior})).toBe('stale');
  await expect(syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,tier:'enterprise'},fetchedAt:new Date(now.getTime()+1)})).rejects.toThrow('Conflicting snapshot');
  const laterSync=new Date(now.getTime()+1000);
  await syncSubscription(admin(),{userId:u},{...input,items:input.items.filter(i=>i.module!=='gateway'),fetchedAt:laterSync});
  expect((await reader.read({userId:u})).status).toBe('unavailable');
  const grace=await s.reconcile({userId:u},laterSync);expect(grace.modules[1].status).toBe('grace');expect(grace.modules[0].status).toBe('active');
  expect((await s.reconcile({userId:u},new Date(laterSync.getTime()+86_400_000))).modules[1].graceUntil).toEqual(grace.modules[1].graceUntil);
  expect((await s.reconcile({userId:u},new Date(laterSync.getTime()+31*86_400_000))).modules[1].status).toBe('expired');
  const [identity]=await admin().select({authzVersion:users.authzVersion}).from(users).where(eq(users.id,u));expect(identity.authzVersion).toBe(1);
 });
 it('clears missing period data and compares projections independently of caller key order',async()=>{
  if(!available)return;const u=await user();const {input}=await subscription(u);const s=service();await s.reconcile({userId:u});
  const reordered={...input,subscription:Object.fromEntries(Object.entries(input.subscription).reverse()) as typeof input.subscription,fetchedAt:new Date(now.getTime()+1)};
  expect(await syncSubscription(admin(),{userId:u},reordered)).toBe('unchanged');
  await syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,currentPeriodStart:undefined,currentPeriodEnd:undefined},fetchedAt:new Date(now.getTime()+2)});
  expect((await s.reconcile({userId:u})).effectiveTier).toBe('free');
 });
 it.each(['incomplete','past_due','unpaid','paused'] as const)('does not grant first-time %s accounts paid-module grace',async status=>{
  if(!available)return;const u=await user();await customer(u);
  await syncSubscription(admin(),{userId:u},{subscription:{stripeSubscriptionId:`sub_${randomUUID()}`,tier:'pro',billingInterval:'month',status,seatQuantity:1,currency:'usd',currentPeriodStart:prior,currentPeriodEnd:later},items:[{module:'gateway',stripeItemId:'si_test',stripePriceId:'price_test'}],fetchedAt:now});
  const state=await service().reconcile({userId:u});expect(state.effectiveTier).toBe('free');expect(state.modules[1].status).toBe('inactive');
 });
 it('handles trial and paused subscriptions, and refuses currency ambiguity',async()=>{
  if(!available)return;const u=await user();const {input}=await subscription(u);
  await syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,status:'trialing'},fetchedAt:new Date(now.getTime()+1)});
  expect((await service().reconcile({userId:u})).modules[1].status).toBe('trialing');
  await syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,status:'paused'},fetchedAt:new Date(now.getTime()+2)});
  const grace=await service().reconcile({userId:u},new Date(now.getTime()+2));expect(grace.modules[1].status).toBe('grace');
  await syncSubscription(admin(),{userId:u},{...input,subscription:{...input.subscription,currency:'eur'},fetchedAt:new Date(now.getTime()+3)});
  await expect(service().reconcile({userId:u})).rejects.toThrow('Billing currency mismatch');
 });
 it('audits admin comp grant/revocation, rejects non-admin access and immutable edits',async()=>{
  if(!available)return;const actor=await user(),u=await user();const comps=new AdminComps(admin());
  await expect(comps.grant(actor,{userId:u},{tier:'enterprise',modules:['adapters'],reason:'test'})).rejects.toThrow('administrator');
  await admin().insert(userAdminRoles).values({userId:actor,role:'admin'});
  const id=await comps.grant(actor,{userId:u},{tier:'enterprise',modules:['adapters'],reason:'private grant reason'});
  expect((await service().reconcile({userId:u})).effectiveTier).toBe('enterprise');
  await sqlCode(admin().update(b.adminComps).set({tier:'pro'}).where(eq(b.adminComps.id,id)),'PB012');
  expect(await comps.revoke(actor,id)).toBe(true);expect(await comps.revoke(actor,id)).toBe(false);
  expect((await service().reconcile({userId:u})).effectiveTier).toBe('free');
  const audit=await admin().execute(sql`SELECT event_type,metadata FROM security_audit_events WHERE target_id=${id} ORDER BY occurred_at`);
  expect(audit).toHaveLength(2);expect(JSON.stringify(audit)).not.toContain('private grant reason');
 });
});

describe('account deletion and post-transaction cleanup',()=>{
 it('purges every billing user row and children on tombstone-style purge while preserving other users',async()=>{
  if(!available)return;const u=await user(),other=await user();const {c}=await subscription(u);await subscription(other);await service().reconcile({userId:u});await service().reconcile({userId:other});
  const {code}=await promo();await new PromoService(admin(),{consume:async()=>true}).redeem({userId:u},code.code);
  await admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'llm',1)`);
  await admin().insert(b.adminComps).values({userId:u,grantedBy:other,tier:'pro',modules:['adapters'],reason:'erase me'});
  await admin().insert(userAdminRoles).values({userId:other,role:'auditor',grantedByUserId:u});
  const erased=await withSystemContext(admin(),tx=>deleteConsolePrincipalWithTx(tx,{userId:u,deletedByUserId:other,deletedAt:now}));
  expect(erased?.outcome).toBe('anonymized');
  for(const table of [b.billingCustomers,b.entitlements,b.promoRedemptions,b.adminComps,b.supervisionUsageEvents,b.supervisionUsagePeriods])expect(await admin().select().from(table).where(eq(table.userId,u))).toHaveLength(0);
  expect(await admin().select().from(b.entitlements).where(eq(b.entitlements.userId,other))).toHaveLength(1);
  const [job]=await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId,c.stripeCustomerId));expect(job.stripeSubscriptionIds).toHaveLength(1);
  expect(JSON.stringify(job)).not.toContain(u);
 });
 it('captures external cleanup before the hard-delete savepoint and retries it outside the transaction',async()=>{
  if(!available)return;const u=await user();const {c}=await subscription(u);
  const outcome=await withSystemContext(admin(),tx=>deleteConsolePrincipalWithTx(tx,{userId:u,deletedByUserId:u,deletedAt:now}));expect(outcome?.outcome).toBe('deleted');
  const jobs=await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId,c.stripeCustomerId));expect(jobs).toHaveLength(1);
  // Other tests can have queued jobs: fence only this owned fixture's jobs into the future.
  await admin().update(b.billingCleanupJobs).set({availableAt:new Date(now.getTime()+86_400_000)}).where(inArray(b.billingCleanupJobs.stripeCustomerId,ownedCustomers.filter(id=>id!==c.stripeCustomerId)));
  await admin().update(b.billingCleanupJobs).set({availableAt:now}).where(eq(b.billingCleanupJobs.stripeCustomerId,c.stripeCustomerId));
  let calls=0;let idempotency='';
  const worker=new BillingCleanup(admin(),{cancelAndDelete:async input=>{
    // A second connection can lock the claimed row NOWAIT: no DB transaction remains open.
    await withSystemContext(admin(),tx=>tx.execute(sql`SELECT id FROM billing_cleanup_jobs WHERE stripe_customer_id=${input.customerId} FOR UPDATE NOWAIT`));
    calls++;if(idempotency)expect(input.idempotencyKey).toBe(idempotency);idempotency=input.idempotencyKey;
    if(calls===1)throw new Error('do not persist remote secret');
  }});
  expect(await worker.runOne(new Date(now.getTime()+1000))).toBe('retry');
  expect(await worker.runOne(new Date(now.getTime()+2000))).toBe('empty');
  expect(await worker.runOne(new Date(now.getTime()+300_000))).toBe('completed');expect(calls).toBe(2);
  expect(await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId,c.stripeCustomerId))).toHaveLength(0);
 });
});

describe('payload-free webhook ledger',()=>{
 it('claims a Stripe delivery once and rolls back failed application for safe retry',async()=>{
  if(!available)return;const id=`evt_${randomUUID().replaceAll('-','')}`;ownedEvents.push(id);let applied=0;
  await expect(applyBillingEvent(admin(),{id,type:'customer.subscription.updated'},async()=>{throw new Error('failed');})).rejects.toThrow('failed');
  const results=await Promise.all(Array.from({length:4},()=>applyBillingEvent(admin(),{id,type:'customer.subscription.updated'},async()=>{applied++;return 'processed';})));
  expect(applied).toBe(1);expect(results.filter(r=>r==='processed')).toHaveLength(1);
  const [event]=await admin().select().from(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId,id));expect(event.status).toBe('processed');expect(event.errorMessage).toBeNull();
 });
});
