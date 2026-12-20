-- Nullable for existing decisions and non-mobile activity.
ALTER TABLE "approval_audit_events"
  ADD COLUMN "confirmation_method" text,
  ADD COLUMN "idempotency_key_hash" text;
--> statement-breakpoint
ALTER TABLE "session_activity_events"
  ADD COLUMN "decision_source" text,
  ADD COLUMN "confirmation_method" text;
