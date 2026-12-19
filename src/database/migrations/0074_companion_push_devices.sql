CREATE TABLE "companion_push_devices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_token" text NOT NULL,
  "device_token_hash" text NOT NULL CHECK (device_token_hash ~ '^[a-f0-9]{64}$'),
  "apns_environment" text NOT NULL CHECK (apns_environment IN ('production', 'sandbox')),
  "bundle_id" text NOT NULL,
  "device_label" text,
  "app_version" text,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "last_seen_at" timestamptz NOT NULL DEFAULT NOW(),
  "revoked_at" timestamptz,
  UNIQUE (user_id, bundle_id, device_token_hash)
);
--> statement-breakpoint
ALTER TABLE "companion_push_devices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "companion_push_devices" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "companion_push_devices_owner" ON "companion_push_devices" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint
CREATE TABLE "companion_ingest_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "label" text NOT NULL,
  "source_scope" text NOT NULL,
  "token_hash" text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "last_used_at" timestamptz,
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  CHECK (expires_at > created_at)
);
--> statement-breakpoint
CREATE INDEX "companion_ingest_tokens_user_idx" ON "companion_ingest_tokens" (user_id);
--> statement-breakpoint
ALTER TABLE "companion_ingest_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "companion_ingest_tokens" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "companion_ingest_tokens_owner" ON "companion_ingest_tokens" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
