ALTER TABLE "companion_alert_replies"
  DROP CONSTRAINT "companion_alert_replies_source_check",
  ADD CONSTRAINT "companion_alert_replies_source_check"
    CHECK ("source" IN ('zulip', 'agent', 'webhook', 'dollhouse', 'generic'));
