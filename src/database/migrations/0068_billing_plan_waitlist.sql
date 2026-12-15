-- Self-serve 1-click plan waitlist for upcoming hosted tiers (Team, Business, Enterprise).
CREATE TABLE IF NOT EXISTS billing_plan_waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT billing_plan_waitlist_plan_chk CHECK (plan IN ('team','business','enterprise'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_plan_waitlist_user_plan_uidx ON billing_plan_waitlist (user_id, plan);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_plan_waitlist_plan_created_at_idx ON billing_plan_waitlist (plan, created_at DESC);
--> statement-breakpoint
ALTER TABLE billing_plan_waitlist ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_plan_waitlist FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS billing_plan_waitlist_read ON billing_plan_waitlist;
--> statement-breakpoint
CREATE POLICY billing_plan_waitlist_read ON billing_plan_waitlist FOR SELECT USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
