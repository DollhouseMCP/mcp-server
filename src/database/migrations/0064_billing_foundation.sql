-- Billing foundation: no tenant mutation authority. Org access stays denied until Phase 4.
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing_customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL,
  over_limit_policy text NOT NULL DEFAULT 'human_confirm_fallback',
  monthly_spend_cap_cents integer NOT NULL DEFAULT 0,
  monthly_spend_cap_currency text NOT NULL DEFAULT 'usd',
  CONSTRAINT billing_customers_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT billing_customers_stripe_id_len_chk CHECK (char_length(stripe_customer_id) BETWEEN 1 AND 255),
  CONSTRAINT billing_customers_over_limit_policy_chk CHECK (over_limit_policy IN ('metered_cap','human_confirm_fallback')),
  CONSTRAINT billing_customers_spend_cap_cents_chk CHECK (monthly_spend_cap_cents >= 0),
  CONSTRAINT billing_customers_spend_cap_currency_chk CHECK (monthly_spend_cap_currency ~ '^[a-z]{3}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_customers_stripe_customer_id_uidx ON billing_customers (stripe_customer_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_customers_user_id_uidx ON billing_customers (user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_customers_org_id_uidx ON billing_customers (org_id) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE billing_customers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_customers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_customer_id uuid NOT NULL REFERENCES billing_customers(id) ON DELETE CASCADE,
  stripe_subscription_id text NOT NULL,
  tier text NOT NULL,
  billing_interval text NOT NULL,
  status text NOT NULL,
  seat_quantity integer NOT NULL,
  currency text NOT NULL,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT FALSE,
  stripe_updated_at timestamptz,
  last_synced_at timestamptz,
  inactive_since timestamptz,
  source_digest text,
  CONSTRAINT subscriptions_tier_chk CHECK (tier IN ('free','pro','team','business','enterprise')),
  CONSTRAINT subscriptions_billing_interval_chk CHECK (billing_interval IN ('month','year')),
  CONSTRAINT subscriptions_status_chk CHECK (status IN ('incomplete','incomplete_expired','trialing','active','past_due','canceled','unpaid','paused')),
  CONSTRAINT subscriptions_seat_quantity_chk CHECK (seat_quantity >= 1),
  CONSTRAINT subscriptions_currency_chk CHECK (currency ~ '^[a-z]{3}$'),
  CONSTRAINT subscriptions_period_order_chk CHECK (current_period_end IS NULL OR current_period_start IS NULL OR current_period_end > current_period_start),
  CONSTRAINT subscriptions_source_digest_chk CHECK (source_digest IS NULL OR source_digest ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_stripe_subscription_id_uidx ON subscriptions (stripe_subscription_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS subscriptions_billing_customer_id_idx ON subscriptions (billing_customer_id);
--> statement-breakpoint
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS subscription_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  module text NOT NULL,
  stripe_item_id text NOT NULL,
  stripe_price_id text NOT NULL,
  ended_at timestamptz,
  CONSTRAINT subscription_items_module_chk CHECK (module IN ('dollhouse','gateway','adapters'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS subscription_items_subscription_module_uidx ON subscription_items (subscription_id,module);
--> statement-breakpoint
ALTER TABLE subscription_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE subscription_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS entitlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  effective_tier text NOT NULL,
  max_elements integer NOT NULL,
  max_storage_bytes bigint NOT NULL,
  max_sessions integer NOT NULL,
  retention_days integer NOT NULL,
  supervision_credits_monthly integer NOT NULL,
  over_limit_policy text NOT NULL,
  monthly_spend_cap_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'usd',
  authz_version bigint NOT NULL DEFAULT 1,
  reconciled_at timestamptz,
  dirty boolean NOT NULL DEFAULT FALSE,
  policy_digest text NOT NULL,
  CONSTRAINT entitlements_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT entitlements_effective_tier_chk CHECK (effective_tier IN ('free','pro','team','business','enterprise')),
  CONSTRAINT entitlements_over_limit_policy_chk CHECK (over_limit_policy IN ('metered_cap','human_confirm_fallback')),
  CONSTRAINT entitlements_currency_chk CHECK (currency ~ '^[a-z]{3}$'),
  CONSTRAINT entitlements_authz_version_chk CHECK (authz_version >= 1),
  CONSTRAINT entitlements_policy_digest_chk CHECK (policy_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT entitlements_max_elements_chk CHECK (max_elements >= 0),
  CONSTRAINT entitlements_max_storage_bytes_chk CHECK (max_storage_bytes >= 0),
  CONSTRAINT entitlements_max_sessions_chk CHECK (max_sessions >= 0),
  CONSTRAINT entitlements_retention_days_chk CHECK (retention_days >= 0),
  CONSTRAINT entitlements_supervision_credits_chk CHECK (supervision_credits_monthly >= 0),
  CONSTRAINT entitlements_spend_cap_cents_chk CHECK (monthly_spend_cap_cents >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS entitlements_user_id_uidx ON entitlements (user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS entitlements_org_id_uidx ON entitlements (org_id) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE entitlements ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE entitlements FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS module_entitlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entitlement_id uuid NOT NULL REFERENCES entitlements(id) ON DELETE CASCADE,
  module text NOT NULL,
  status text NOT NULL,
  source_type text NOT NULL,
  source_ref text,
  granted_tier text NOT NULL,
  active_until timestamptz,
  grace_until timestamptz,
  CONSTRAINT module_entitlements_module_chk CHECK (module IN ('dollhouse','gateway','adapters')),
  CONSTRAINT module_entitlements_status_chk CHECK (status IN ('inactive','trialing','active','grace','expired')),
  CONSTRAINT module_entitlements_source_type_chk CHECK (source_type IN ('free','trial','subscription','promo','admin_comp')),
  CONSTRAINT module_entitlements_granted_tier_chk CHECK (granted_tier IN ('free','pro','team','business','enterprise'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS module_entitlements_entitlement_module_uidx ON module_entitlements (entitlement_id,module);
--> statement-breakpoint
ALTER TABLE module_entitlements ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE module_entitlements FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS admin_comps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  tier text NOT NULL,
  modules text[] NOT NULL,
  granted_by uuid NOT NULL,
  reason text NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT admin_comps_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT admin_comps_tier_chk CHECK (tier IN ('free','pro','team','business','enterprise')),
  CONSTRAINT admin_comps_modules_chk CHECK (cardinality(modules) BETWEEN 1 AND 3 AND modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(modules,NULL) IS NULL),
  CONSTRAINT admin_comps_reason_len_chk CHECK (char_length(reason) BETWEEN 1 AND 2000),
  CONSTRAINT admin_comps_revocation_pair_chk CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS admin_comps_user_id_idx ON admin_comps (user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS admin_comps_org_id_idx ON admin_comps (org_id) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE admin_comps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE admin_comps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL,
  code_prefix text NOT NULL,
  tier text NOT NULL,
  modules text[] NOT NULL,
  duration_days integer,
  requires_card boolean NOT NULL DEFAULT FALSE,
  max_redemptions integer,
  redemptions_count integer NOT NULL DEFAULT 0,
  campaign_tag text,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT TRUE,
  CONSTRAINT promo_codes_code_hash_chk CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT promo_codes_code_prefix_chk CHECK (code_prefix ~ '^[A-Z0-9]{6}$'),
  CONSTRAINT promo_codes_tier_chk CHECK (tier IN ('free','pro','team','business','enterprise')),
  CONSTRAINT promo_codes_modules_chk CHECK (cardinality(modules) BETWEEN 1 AND 3 AND modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(modules,NULL) IS NULL),
  CONSTRAINT promo_codes_duration_days_chk CHECK (duration_days IS NULL OR duration_days > 0),
  CONSTRAINT promo_codes_max_redemptions_chk CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  CONSTRAINT promo_codes_redemptions_count_chk CHECK (redemptions_count >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS promo_codes_code_hash_uidx ON promo_codes (code_hash);
--> statement-breakpoint
ALTER TABLE promo_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE promo_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS promo_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  promo_code_id uuid NOT NULL REFERENCES promo_codes(id),
  redeemed_at timestamptz NOT NULL DEFAULT NOW(),
  grant_expires_at timestamptz,
  granted_tier text NOT NULL,
  granted_modules text[] NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT promo_redemptions_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT promo_redemptions_granted_tier_chk CHECK (granted_tier IN ('free','pro','team','business','enterprise')),
  CONSTRAINT promo_redemptions_granted_modules_chk CHECK (cardinality(granted_modules) BETWEEN 1 AND 3 AND granted_modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(granted_modules,NULL) IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS promo_redemptions_code_user_uidx ON promo_redemptions (promo_code_id,user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS promo_redemptions_code_org_uidx ON promo_redemptions (promo_code_id,org_id) WHERE org_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS promo_redemptions_user_id_idx ON promo_redemptions (user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS promo_redemptions_org_id_idx ON promo_redemptions (org_id) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE promo_redemptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE promo_redemptions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing_webhook_events (
  stripe_event_id text PRIMARY KEY,
  event_type text NOT NULL,
  status text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT NOW(),
  processed_at timestamptz,
  error_message text,
  CONSTRAINT billing_webhook_events_status_chk CHECK (status IN ('received','processed','ignored','failed'))
);
--> statement-breakpoint
ALTER TABLE billing_webhook_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_webhook_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supervision_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  period_start timestamptz NOT NULL,
  credits_delta integer NOT NULL,
  event_kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT supervision_usage_events_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT supervision_usage_events_credits_delta_chk CHECK (credits_delta > 0),
  CONSTRAINT supervision_usage_events_idempotency_key_len_chk CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  CONSTRAINT supervision_usage_events_event_kind_len_chk CHECK (char_length(event_kind) BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS supervision_usage_events_user_idempotency_key_uidx ON supervision_usage_events (user_id,idempotency_key) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS supervision_usage_events_org_idempotency_key_uidx ON supervision_usage_events (org_id,idempotency_key) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE supervision_usage_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE supervision_usage_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supervision_usage_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  credits_used integer NOT NULL DEFAULT 0,
  overage_credits_reported integer NOT NULL DEFAULT 0,
  stripe_meter_idempotency_key text,
  CONSTRAINT supervision_usage_periods_principal_xor_chk CHECK ((user_id IS NOT NULL) <> (org_id IS NOT NULL)),
  CONSTRAINT supervision_usage_periods_period_order_chk CHECK (period_end > period_start),
  CONSTRAINT supervision_usage_periods_credits_used_chk CHECK (credits_used >= 0),
  CONSTRAINT supervision_usage_periods_overage_reported_chk CHECK (overage_credits_reported >= 0),
  CONSTRAINT supervision_usage_periods_overage_le_used_chk CHECK (overage_credits_reported <= credits_used)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS supervision_usage_periods_user_period_start_uidx ON supervision_usage_periods (user_id,period_start) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS supervision_usage_periods_org_period_start_uidx ON supervision_usage_periods (org_id,period_start) WHERE org_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE supervision_usage_periods ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE supervision_usage_periods FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS billing_cleanup_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_customer_id text NOT NULL,
  stripe_subscription_ids text[] NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT NOW(),
  lease_until timestamptz,
  lease_id uuid,
  expires_at timestamptz NOT NULL DEFAULT NOW() + INTERVAL '30 days',
  CONSTRAINT billing_cleanup_jobs_attempts_chk CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_cleanup_jobs_stripe_customer_id_uidx ON billing_cleanup_jobs (stripe_customer_id);
--> statement-breakpoint
ALTER TABLE billing_cleanup_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_cleanup_jobs FORCE ROW LEVEL SECURITY;
