import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { getErrorCode } from '../../../src/database/db-utils.js';
import { closeTestDb, getTestAdminDb, getTestDb, isDatabaseAvailable } from './test-db-helpers.js';

let available=false;
const userId=randomUUID(),otherId=randomUUID(),orgId=randomUUID(),customerId=randomUUID(),subId=randomUUID(),entitlementId=randomUUID(),promoId=randomUUID();
const t0='2030-01-01T00:00:00Z',t1='2030-02-01T00:00:00Z';
type Row=Record<string,string|number|boolean|null|string[]>;
const seeds:Record<string,Row>={
 organizations:{id:orgId},
 billing_customers:{id:customerId,user_id:userId,stripe_customer_id:`cus_${customerId}`},
 subscriptions:{id:subId,billing_customer_id:customerId,stripe_subscription_id:`sub_${subId}`,tier:'pro',billing_interval:'month',status:'active',seat_quantity:1,currency:'usd'},
 subscription_items:{subscription_id:subId,module:'gateway',stripe_item_id:'si_test',stripe_price_id:'price_test'},
 entitlements:{id:entitlementId,user_id:userId,effective_tier:'free',max_elements:1,max_storage_bytes:1,max_sessions:1,retention_days:1,supervision_credits_monthly:0,over_limit_policy:'human_confirm_fallback',policy_digest:'a'.repeat(64)},
 module_entitlements:{entitlement_id:entitlementId,module:'gateway',status:'inactive',source_type:'free',granted_tier:'free'},
 admin_comps:{user_id:userId,tier:'pro',modules:['gateway'],granted_by:userId,reason:'fixture'},
 promo_codes:{id:promoId,code_hash:'b'.repeat(64),code_prefix:'ABCDEF',tier:'pro',modules:['gateway']},
 promo_redemptions:{promo_code_id:promoId,user_id:userId,granted_tier:'pro',granted_modules:['gateway']},
 supervision_usage_events:{user_id:userId,idempotency_key:randomUUID(),period_start:t0,credits_delta:1,event_kind:'llm'},
 supervision_usage_periods:{user_id:userId,period_start:t0,period_end:t1},
 billing_webhook_events:{stripe_event_id:`evt_${randomUUID()}`,event_type:'test',status:'received'},
 billing_cleanup_jobs:{stripe_customer_id:`cus_cleanup_${randomUUID()}`,stripe_subscription_ids:[]},
};
function insertStatement(name:string,row:Row){
 const keys=Object.keys(row);const values=keys.map(key=>Array.isArray(row[key])?sql`ARRAY[${sql.join((row[key] as string[]).map(v=>sql`${v}`),sql`, `)}]::text[]`:sql`${row[key]}`);
 return sql`INSERT INTO ${sql.identifier(name)} (${sql.join(keys.map(k=>sql.identifier(k)),sql`, `)}) VALUES (${sql.join(values,sql`, `)})`;
}
function insert(name:string,row:Row){return getTestAdminDb().execute(insertStatement(name,row));}
beforeAll(async()=>{
 available=await isDatabaseAvailable();if(!available&&process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE==='1')throw new Error('PostgreSQL billing CHECK proof required');if(!available)return;
 await getTestAdminDb().execute(sql`INSERT INTO users(id,username) VALUES(${userId}::uuid,${`checks-${userId}`}),(${otherId}::uuid,${`checks-${otherId}`})`);
 for(const name of ['organizations','billing_customers','subscriptions','entitlements','promo_codes'])await insert(name,seeds[name]);
});
afterAll(async()=>{
 if(!available)return;
 // Delete the parent first so append-only usage cascade can distinguish erasure.
 await getTestAdminDb().execute(sql`DELETE FROM users WHERE id IN (${userId}::uuid,${otherId}::uuid)`);
 await getTestAdminDb().execute(sql`DELETE FROM organizations WHERE id=${orgId}::uuid`);
 await getTestAdminDb().execute(sql`DELETE FROM promo_codes WHERE id=${promoId}::uuid`);
 await closeTestDb();
});
const invalid: [string,Row][]=[
 ['billing_customers',{stripe_customer_id:''}],['billing_customers',{over_limit_policy:'allow'}],['billing_customers',{monthly_spend_cap_cents:-1}],
 ['subscriptions',{tier:'superuser'}],['subscriptions',{billing_interval:'week'}],['subscriptions',{status:'paid'}],['subscriptions',{seat_quantity:0}],['subscriptions',{currency:'USD'}],['subscriptions',{current_period_start:t1,current_period_end:t0}],['subscriptions',{source_digest:'bad'}],
 ['subscription_items',{module:'unknown'}],
 ['entitlements',{effective_tier:'paid'}],['entitlements',{over_limit_policy:'allow'}],['entitlements',{currency:'dollars'}],['entitlements',{authz_version:0}],['entitlements',{policy_digest:'bad'}],
 ...['max_elements','max_storage_bytes','max_sessions','retention_days','supervision_credits_monthly','monthly_spend_cap_cents'].map(column=>['entitlements',{[column]:-1}] as [string,Row]),
 ['module_entitlements',{module:'unknown'}],['module_entitlements',{status:'enabled'}],['module_entitlements',{source_type:'manual'}],['module_entitlements',{granted_tier:'paid'}],
 ['admin_comps',{tier:'paid'}],['admin_comps',{modules:['unknown']}],['admin_comps',{modules:[]}],['admin_comps',{reason:''}],['admin_comps',{revoked_at:t0}],
 ['promo_codes',{code_hash:'raw-code'}],['promo_codes',{code_prefix:'abc'}],['promo_codes',{tier:'paid'}],['promo_codes',{modules:['unknown']}],['promo_codes',{duration_days:0}],['promo_codes',{max_redemptions:0}],['promo_codes',{redemptions_count:-1}],
 ['promo_redemptions',{granted_tier:'paid'}],['promo_redemptions',{granted_modules:['unknown']}],
 ['billing_webhook_events',{status:'done'}],
 ['supervision_usage_events',{credits_delta:0}],['supervision_usage_events',{idempotency_key:''}],['supervision_usage_events',{event_kind:''}],
 ['supervision_usage_periods',{period_end:t0}],['supervision_usage_periods',{credits_used:-1}],['supervision_usage_periods',{overage_credits_reported:-1}],['supervision_usage_periods',{credits_used:1,overage_credits_reported:2}],
 ['billing_cleanup_jobs',{attempts:-1}],
];
const principals=['billing_customers','entitlements','admin_comps','promo_redemptions','supervision_usage_events','supervision_usage_periods'];
for(const name of principals){invalid.push([name,{user_id:null,org_id:null}],[name,{user_id:userId,org_id:orgId}]);}
describe('billing CHECK matrix',()=>{
 it.each(invalid)('%s refuses %j',async(name,patch)=>{
  if(!available)return;
  try{await insert(name,{...seeds[name],...patch,...(name==='billing_webhook_events'?{}:{id:randomUUID()})});throw new Error('Invalid row accepted');}
  catch(error){expect(getErrorCode(error)).toBe('23514');}
 });
 it.each(Object.keys(seeds))('%s rejects tenant INSERT and UPDATE',async name=>{
  if(!available)return;
  try{await withUserContext(getTestDb(),userId,tx=>tx.execute(insertStatement(name,seeds[name])));throw new Error('Tenant insert accepted');}
  catch(error){expect(getErrorCode(error)).toBe('42501');}
  const key=name==='billing_webhook_events'?'stripe_event_id':'id';
  const rows=await withUserContext(getTestDb(),userId,tx=>tx.execute(sql`UPDATE ${sql.identifier(name)} SET ${sql.identifier(key)}=${sql.identifier(key)} RETURNING ${sql.identifier(key)}`));expect(rows).toHaveLength(0);
 });
 it('enforces per-principal uniqueness, module uniqueness and immutable source ownership',async()=>{
  if(!available)return;
  for(const name of ['billing_customers','entitlements']){
   try{await insert(name,{...seeds[name],id:randomUUID(),...(name==='billing_customers'?{stripe_customer_id:`cus_${randomUUID()}`}:{})});throw new Error('Duplicate principal accepted');}
   catch(error){expect(getErrorCode(error)).toBe('23505');}
  }
  for(const name of ['module_entitlements','subscription_items','promo_redemptions','supervision_usage_periods']){
   await insert(name,seeds[name]);
   try{await insert(name,seeds[name]);throw new Error('Duplicate accepted');}catch(error){expect(getErrorCode(error)).toBe('23505');}
  }
  try{await getTestAdminDb().execute(sql`UPDATE billing_customers SET user_id=${otherId}::uuid WHERE id=${customerId}::uuid`);throw new Error('Ownership mutated');}catch(error){expect(getErrorCode(error)).toBe('PB010');}
  try{await getTestAdminDb().execute(sql`UPDATE subscriptions SET stripe_subscription_id='sub_other' WHERE id=${subId}::uuid`);throw new Error('Identity mutated');}catch(error){expect(getErrorCode(error)).toBe('PB010');}
 });
});
