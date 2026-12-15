-- Definer owners must bypass FORCE RLS. No mutation function is granted to tenants.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'billing migrations require a BYPASSRLS owner';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.billing_owns_customer(customer uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM public.billing_customers WHERE id=customer
   AND user_id=NULLIF(current_setting('app.current_user_id',true),'')::uuid)
$$;
--> statement-breakpoint
-- Read-only boolean helper: it reveals neither Stripe IDs nor cross-tenant records.
REVOKE ALL ON FUNCTION public.billing_owns_customer(uuid) FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dollhouse_app') THEN
 GRANT EXECUTE ON FUNCTION public.billing_owns_customer(uuid) TO dollhouse_app;
END IF; END $$;
--> statement-breakpoint
DROP POLICY IF EXISTS billing_subscription_read ON subscriptions;
CREATE POLICY billing_subscription_read ON subscriptions FOR SELECT USING (public.billing_owns_customer(billing_customer_id));
--> statement-breakpoint
DROP POLICY IF EXISTS billing_entitlement_read ON entitlements;
CREATE POLICY billing_entitlement_read ON entitlements FOR SELECT USING (user_id=NULLIF(current_setting('app.current_user_id',true),'')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS billing_module_read ON module_entitlements;
CREATE POLICY billing_module_read ON module_entitlements FOR SELECT USING (EXISTS (
 SELECT 1 FROM entitlements e WHERE e.id=entitlement_id AND e.user_id=NULLIF(current_setting('app.current_user_id',true),'')::uuid));
--> statement-breakpoint
DROP POLICY IF EXISTS billing_redemption_read ON promo_redemptions;
CREATE POLICY billing_redemption_read ON promo_redemptions FOR SELECT USING (user_id=NULLIF(current_setting('app.current_user_id',true),'')::uuid);
--> statement-breakpoint
DROP POLICY IF EXISTS billing_usage_read ON supervision_usage_periods;
CREATE POLICY billing_usage_read ON supervision_usage_periods FOR SELECT USING (user_id=NULLIF(current_setting('app.current_user_id',true),'')::uuid);
--> statement-breakpoint
-- Lock all source writers in the same principal order as the reconciler. Usage does NOT
-- use this trigger and never updates the entitlement snapshot on its hot path.
CREATE OR REPLACE FUNCTION public.billing_invalidate_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r jsonb; u uuid; o uuid; BEGIN
 r:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 IF TG_TABLE_NAME='subscriptions' THEN
   SELECT user_id,org_id INTO u,o FROM public.billing_customers WHERE id=(r->>'billing_customer_id')::uuid;
 ELSIF TG_TABLE_NAME='subscription_items' THEN
   SELECT c.user_id,c.org_id INTO u,o FROM public.subscriptions s JOIN public.billing_customers c ON c.id=s.billing_customer_id WHERE s.id=(r->>'subscription_id')::uuid;
 ELSE u:=(r->>'user_id')::uuid; o:=(r->>'org_id')::uuid; END IF;
 IF u IS NOT NULL OR o IS NOT NULL THEN
   PERFORM pg_advisory_xact_lock(hashtextextended(CASE WHEN u IS NOT NULL THEN 'billing:user:'||u ELSE 'billing:org:'||o END,0));
   IF TG_OP='UPDATE' AND (to_jsonb(OLD)-'last_synced_at')=(to_jsonb(NEW)-'last_synced_at') THEN RETURN NEW; END IF;
   UPDATE public.entitlements SET dirty=true,authz_version=authz_version+1 WHERE (u IS NOT NULL AND user_id=u) OR (o IS NOT NULL AND org_id=o);
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_invalidate_source() FROM PUBLIC;
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['billing_customers','subscriptions','subscription_items','promo_redemptions','admin_comps'] LOOP
 EXECUTE format('DROP TRIGGER IF EXISTS billing_source_changed ON public.%I',t);
 EXECUTE format('CREATE TRIGGER billing_source_changed BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.billing_invalidate_source()',t);
END LOOP; END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.billing_source_identity_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF (TG_TABLE_NAME='billing_customers' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id)) THEN
  RAISE EXCEPTION USING ERRCODE='PB010',MESSAGE='billing identity is immutable';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_source_identity_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_customer_identity ON billing_customers;
CREATE TRIGGER billing_customer_identity BEFORE UPDATE ON billing_customers FOR EACH ROW EXECUTE FUNCTION public.billing_source_identity_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.billing_subscription_identity_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF NEW.billing_customer_id IS DISTINCT FROM OLD.billing_customer_id OR NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id THEN
  RAISE EXCEPTION USING ERRCODE='PB010',MESSAGE='subscription identity is immutable';
 END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.billing_subscription_identity_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_subscription_identity ON subscriptions;
CREATE TRIGGER billing_subscription_identity BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION public.billing_subscription_identity_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.billing_redeem_promo(code_digest text,u uuid,o uuid,card_verified boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p public.promo_codes%ROWTYPE; redemption uuid; BEGIN
 IF (u IS NULL)=(o IS NULL) THEN RAISE EXCEPTION USING ERRCODE='PB007',MESSAGE='principal required'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(CASE WHEN u IS NOT NULL THEN 'billing:user:'||u ELSE 'billing:org:'||o END,0));
 SELECT * INTO p FROM public.promo_codes WHERE code_hash=code_digest FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='PB001',MESSAGE='promo unavailable'; END IF;
 IF EXISTS (SELECT 1 FROM public.promo_redemptions WHERE promo_code_id=p.id AND (user_id=u OR org_id=o)) THEN
  RAISE EXCEPTION USING ERRCODE='PB002',MESSAGE='promo already redeemed'; END IF;
 IF NOT p.active THEN RAISE EXCEPTION USING ERRCODE='PB003',MESSAGE='promo inactive'; END IF;
 IF p.expires_at IS NOT NULL AND p.expires_at<=clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='PB004',MESSAGE='promo expired'; END IF;
 IF p.max_redemptions IS NOT NULL AND p.redemptions_count>=p.max_redemptions THEN RAISE EXCEPTION USING ERRCODE='PB005',MESSAGE='promo exhausted'; END IF;
 IF p.requires_card AND card_verified IS DISTINCT FROM true THEN RAISE EXCEPTION USING ERRCODE='PB006',MESSAGE='verified card required'; END IF;
 INSERT INTO public.promo_redemptions (promo_code_id,user_id,org_id,granted_tier,granted_modules,grant_expires_at)
 VALUES (p.id,u,o,p.tier,p.modules,CASE WHEN p.duration_days IS NULL THEN NULL ELSE CURRENT_TIMESTAMP+make_interval(days=>p.duration_days) END) RETURNING id INTO redemption;
 UPDATE public.promo_codes SET redemptions_count=redemptions_count+1 WHERE id=p.id;
 RETURN redemption;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_redeem_promo(text,uuid,uuid,boolean) FROM PUBLIC;
--> statement-breakpoint
-- Enforce non-overlapping half-open [period_start, period_end) usage buckets per principal
-- without requiring optional PostgreSQL extensions such as btree_gist. Runs AFTER INSERT OR
-- UPDATE so INSERT ... ON CONFLICT (principal, period_start) DO UPDATE updates the existing
-- row in place while any overlapping distinct window is rejected with PB013.
CREATE OR REPLACE FUNCTION public.billing_usage_period_no_overlap() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal_key text; BEGIN
 principal_key := CASE WHEN NEW.user_id IS NOT NULL THEN 'billing:usage-period:user:'||NEW.user_id ELSE 'billing:usage-period:org:'||NEW.org_id END;
 PERFORM pg_advisory_xact_lock(hashtextextended(principal_key,0));
 IF EXISTS (
   SELECT 1 FROM public.supervision_usage_periods p
   WHERE p.id <> NEW.id
     AND ((NEW.user_id IS NOT NULL AND p.user_id = NEW.user_id)
       OR (NEW.org_id IS NOT NULL AND p.org_id = NEW.org_id))
     AND p.period_start < NEW.period_end
     AND NEW.period_start < p.period_end
 ) THEN
   RAISE EXCEPTION USING ERRCODE='PB013',MESSAGE='overlapping usage period';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_usage_period_no_overlap() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_usage_period_no_overlap ON supervision_usage_periods;
CREATE TRIGGER billing_usage_period_no_overlap AFTER INSERT OR UPDATE ON supervision_usage_periods FOR EACH ROW EXECUTE FUNCTION public.billing_usage_period_no_overlap();
--> statement-breakpoint
-- Only the privileged billing service supplies a cap derived from the configured catalog
-- and locked entitlement snapshot. No tenant EXECUTE grant, no caller-controlled HTTP cap.
-- Idempotency keys are scoped per principal so one principal cannot block another's key.
CREATE OR REPLACE FUNCTION public.billing_spend_credits(u uuid,o uuid,k text,starts timestamptz,ends timestamptz,n integer,kind text,cap integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e public.supervision_usage_events%ROWTYPE; used integer; principal_scope text; BEGIN
 IF (u IS NULL)=(o IS NULL) OR n IS NULL OR cap IS NULL OR starts IS NULL OR ends IS NULL OR n<=0 OR cap<0 OR ends<=starts THEN RAISE EXCEPTION USING ERRCODE='PB007',MESSAGE='invalid credit request'; END IF;
 principal_scope := CASE WHEN u IS NOT NULL THEN 'user:'||u ELSE 'org:'||o END;
 PERFORM pg_advisory_xact_lock(hashtextextended('billing:usage-period:'||principal_scope,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('billing:usage:'||principal_scope||':'||k,0));
 SELECT * INTO e FROM public.supervision_usage_events
   WHERE idempotency_key=k AND ((u IS NOT NULL AND user_id=u) OR (o IS NOT NULL AND org_id=o));
 IF FOUND THEN
   IF e.period_start<>starts OR e.credits_delta<>n OR e.event_kind<>kind THEN
     RAISE EXCEPTION USING ERRCODE='PB009',MESSAGE='idempotency conflict'; END IF;
   SELECT credits_used INTO used FROM public.supervision_usage_periods WHERE period_start=starts AND period_end=ends AND ((u IS NOT NULL AND user_id=u) OR (o IS NOT NULL AND org_id=o));
   IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='PB009',MESSAGE='idempotency period conflict'; END IF;
   RETURN used;
 END IF;
 IF n>cap THEN RAISE EXCEPTION USING ERRCODE='PB008',MESSAGE='credit cap reached'; END IF;
 IF u IS NOT NULL THEN
   INSERT INTO public.supervision_usage_periods(user_id,period_start,period_end,credits_used) VALUES(u,starts,ends,n)
   ON CONFLICT(user_id,period_start) WHERE user_id IS NOT NULL DO UPDATE SET credits_used=public.supervision_usage_periods.credits_used+n
   WHERE public.supervision_usage_periods.period_end=ends AND public.supervision_usage_periods.credits_used::bigint+n<=cap RETURNING credits_used INTO used;
 ELSE
   INSERT INTO public.supervision_usage_periods(org_id,period_start,period_end,credits_used) VALUES(o,starts,ends,n)
   ON CONFLICT(org_id,period_start) WHERE org_id IS NOT NULL DO UPDATE SET credits_used=public.supervision_usage_periods.credits_used+n
   WHERE public.supervision_usage_periods.period_end=ends AND public.supervision_usage_periods.credits_used::bigint+n<=cap RETURNING credits_used INTO used;
 END IF;
 IF used IS NULL THEN RAISE EXCEPTION USING ERRCODE='PB008',MESSAGE='credit cap reached or period mismatch'; END IF;
 INSERT INTO public.supervision_usage_events(user_id,org_id,idempotency_key,period_start,credits_delta,event_kind) VALUES(u,o,k,starts,n,kind);
 RETURN used;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_spend_credits(uuid,uuid,text,timestamptz,timestamptz,integer,text,integer) FROM PUBLIC;
--> statement-breakpoint
-- Tenant protection for supervision_usage_events comes from FORCE RLS with no tenant DELETE
-- policy; this trigger is defense-in-depth against accidental privileged mutations/deletes.
-- The app.billing_user_purge escape hatch requires a SUPERUSER/BYPASSRLS role so an
-- unprivileged session cannot unlock deletes even by calling set_config.
CREATE OR REPLACE FUNCTION public.billing_usage_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF TG_OP='DELETE' AND (
   (current_setting('app.billing_user_purge',true)=OLD.user_id::text
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)))
   OR (OLD.user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.users WHERE id=OLD.user_id))
   OR (OLD.org_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.organizations WHERE id=OLD.org_id))) THEN RETURN OLD; END IF;
 RAISE EXCEPTION USING ERRCODE='PB011',MESSAGE='usage events are append-only';
END $$;
REVOKE ALL ON FUNCTION public.billing_usage_immutable() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_usage_immutable ON supervision_usage_events;
CREATE TRIGGER billing_usage_immutable BEFORE UPDATE OR DELETE ON supervision_usage_events FOR EACH ROW EXECUTE FUNCTION public.billing_usage_immutable();
--> statement-breakpoint
-- Grant immutability and one-way revocation guard. Tamper-evident HMAC audit entries are
-- recorded in admin_audit_events by AdminComps via PostgresAdminAuditWriter in the same tx.
CREATE OR REPLACE FUNCTION public.billing_comp_immutability_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF (TG_OP='INSERT' AND NEW.revoked_at IS NOT NULL AND NEW.revoked_by IS NOT NULL) OR (TG_OP='UPDATE' AND (to_jsonb(NEW)-'revoked_at'-'revoked_by' IS DISTINCT FROM to_jsonb(OLD)-'revoked_at'-'revoked_by' OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL)) THEN
   RAISE EXCEPTION USING ERRCODE='PB012',MESSAGE='comp grant immutable; revoke once'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.billing_comp_immutability_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_comp_immutable ON admin_comps;
CREATE TRIGGER billing_comp_immutable BEFORE INSERT OR UPDATE ON admin_comps FOR EACH ROW EXECUTE FUNCTION public.billing_comp_immutability_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.billing_item_identity_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF NEW.subscription_id IS DISTINCT FROM OLD.subscription_id OR NEW.module IS DISTINCT FROM OLD.module THEN
  RAISE EXCEPTION USING ERRCODE='PB010',MESSAGE='module ownership immutable';
 END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.billing_item_identity_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS billing_item_identity ON subscription_items;
CREATE TRIGGER billing_item_identity BEFORE UPDATE ON subscription_items FOR EACH ROW EXECUTE FUNCTION public.billing_item_identity_guard();
