CREATE TABLE "companion_alert_replies" (
  "reply_id" uuid NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "alert_id" uuid NOT NULL,
  "source" text NOT NULL CHECK (source IN ('zulip', 'agent', 'webhook', 'generic')),
  "key_id" text NOT NULL,
  "alg" text NOT NULL,
  "epk" text,
  "nonce" text,
  "ct" text,
  "status" text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'acked')),
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "expires_at" timestamptz NOT NULL,
  "acked_at" timestamptz,
  PRIMARY KEY ("user_id", "reply_id"),
  CONSTRAINT companion_alert_replies_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT companion_alert_replies_envelope_check CHECK (
    (status = 'queued' AND epk IS NOT NULL AND nonce IS NOT NULL AND ct IS NOT NULL AND acked_at IS NULL)
    OR (status = 'acked' AND epk IS NULL AND nonce IS NULL AND ct IS NULL AND acked_at IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE INDEX "companion_alert_replies_poll_idx" ON "companion_alert_replies" (user_id, status, created_at);
--> statement-breakpoint
CREATE INDEX "companion_alert_replies_alert_idx" ON "companion_alert_replies" (user_id, alert_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX "companion_alert_replies_expiry_idx" ON "companion_alert_replies" (expires_at);
--> statement-breakpoint
ALTER TABLE "companion_alert_replies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "companion_alert_replies" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "companion_alert_replies_owner" ON "companion_alert_replies" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
