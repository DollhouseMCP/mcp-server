-- Proof-only self re-authentication for irreversible self-serve actions (account deletion).
-- `auth_time` is the authorization server's primary-authentication timestamp captured at login;
-- `reauth_proof_*` records a fresh OTP / forced-login proof WITHOUT touching granted or elevated
-- capabilities, so a re-auth can never carry administrative authority.
ALTER TABLE "console_sessions"
  ADD COLUMN IF NOT EXISTS "auth_time" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "reauth_proof_acr" TEXT,
  ADD COLUMN IF NOT EXISTS "reauth_proof_amr" TEXT[],
  ADD COLUMN IF NOT EXISTS "reauth_proof_auth_time" TIMESTAMPTZ;
--> statement-breakpoint
ALTER TABLE "console_sessions" DROP CONSTRAINT IF EXISTS "console_sessions_reauth_proof_check";
--> statement-breakpoint
ALTER TABLE "console_sessions" ADD CONSTRAINT "console_sessions_reauth_proof_check"
  CHECK (
    ("reauth_proof_acr" IS NULL AND "reauth_proof_amr" IS NULL AND "reauth_proof_auth_time" IS NULL)
    OR ("reauth_proof_acr" IS NOT NULL AND "reauth_proof_amr" IS NOT NULL
      AND "reauth_proof_auth_time" IS NOT NULL)
  );
--> statement-breakpoint
-- A `reauth` login transaction is bound to a principal and console session and requests NO capability.
ALTER TABLE "console_login_transactions" DROP CONSTRAINT IF EXISTS "console_login_transactions_flow_kind_check";
--> statement-breakpoint
ALTER TABLE "console_login_transactions" ADD CONSTRAINT "console_login_transactions_flow_kind_check"
  CHECK ("flow_kind" IN ('login', 'step_up', 'integration_link', 'reauth'));
--> statement-breakpoint
ALTER TABLE "console_login_transactions" DROP CONSTRAINT IF EXISTS "console_login_transactions_flow_binding_check";
--> statement-breakpoint
ALTER TABLE "console_login_transactions" ADD CONSTRAINT "console_login_transactions_flow_binding_check"
  CHECK (
    ("flow_kind" = 'login' AND "user_id" IS NULL AND "console_session_id_hash" IS NULL
      AND "requested_capability" IS NULL)
    OR
    ("flow_kind" = 'step_up' AND "user_id" IS NOT NULL AND "console_session_id_hash" IS NOT NULL
      AND "requested_capability" IN (
        'console:admin:accounts', 'console:admin:operate',
        'console:admin:audit', 'console:admin:security'
      ))
    OR
    ("flow_kind" = 'integration_link' AND "user_id" IS NOT NULL AND "console_session_id_hash" IS NOT NULL
      AND "requested_capability" IS NULL)
    OR
    ("flow_kind" = 'reauth' AND "user_id" IS NOT NULL AND "console_session_id_hash" IS NOT NULL
      AND "requested_capability" IS NULL)
  );
