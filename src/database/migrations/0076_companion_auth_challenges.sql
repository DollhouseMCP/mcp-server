ALTER TABLE "companion_push_devices"
  ADD COLUMN "device_signing_key_id" text,
  ADD COLUMN "device_signing_public_key" jsonb,
  ADD CONSTRAINT companion_signing_pair CHECK (
    (device_signing_key_id IS NULL) = (device_signing_public_key IS NULL)
    AND device_signing_key_id ~ '^[A-Za-z0-9._-]{8,128}$'
  );
--> statement-breakpoint
CREATE TABLE "companion_auth_challenges" (
  "challenge_id" text PRIMARY KEY CHECK (challenge_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  "kind" text NOT NULL CHECK (kind IN ('qr_login', 'push_mfa')),
  "status" text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  "user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  "origin" text NOT NULL,
  "requester_summary" text NOT NULL,
  "approximate_location" text NOT NULL,
  "poll_token_hash" text,
  "expected_number" text,
  "number_choices" text[],
  "approved_by_device_id" uuid,
  "approved_by_key_id" text,
  "confirmation_method" text,
  "report_unrecognized" boolean NOT NULL DEFAULT false,
  "idempotency_key" text,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "expires_at" timestamptz NOT NULL,
  "resolved_at" timestamptz,
  UNIQUE (user_id, idempotency_key),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '90 seconds'),
  CHECK (user_id IS NOT NULL OR status IN ('pending', 'expired')),
  CHECK (
    (kind = 'qr_login' AND poll_token_hash IS NOT NULL AND poll_token_hash ~ '^[a-f0-9]{64}$'
      AND expected_number IS NULL AND number_choices IS NULL)
    OR (kind = 'push_mfa' AND user_id IS NOT NULL AND poll_token_hash IS NULL
      AND expected_number IS NOT NULL AND number_choices IS NOT NULL
      AND array_dims(number_choices) = '[1:3]' AND cardinality(number_choices) = 3
      AND array_to_string(number_choices, ',', '?') ~ '^[0-9]{2},[0-9]{2},[0-9]{2}$'
      AND number_choices[1] <> number_choices[2] AND number_choices[2] <> number_choices[3]
      AND number_choices[1] <> number_choices[3] AND expected_number = ANY(number_choices))
  )
);
--> statement-breakpoint
CREATE INDEX "companion_auth_challenges_expiry_idx" ON "companion_auth_challenges" (expires_at);
--> statement-breakpoint
CREATE INDEX "companion_auth_challenges_status_idx" ON "companion_auth_challenges" (status);
--> statement-breakpoint
ALTER TABLE "companion_auth_challenges" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "companion_auth_challenges" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "companion_auth_challenges_owner" ON "companion_auth_challenges" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint
-- A scanner can inspect and claim only the anonymous row named by the QR code.
CREATE POLICY "companion_qr_inspect" ON "companion_auth_challenges" FOR SELECT
  USING (kind = 'qr_login' AND user_id IS NULL AND NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND challenge_id = current_setting('app.companion_qr_id', true));
--> statement-breakpoint
CREATE POLICY "companion_qr_claim" ON "companion_auth_challenges" FOR UPDATE
  USING (kind = 'qr_login' AND user_id IS NULL AND status = 'pending'
    AND challenge_id = current_setting('app.companion_qr_id', true))
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
