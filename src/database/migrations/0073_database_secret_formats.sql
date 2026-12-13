ALTER TABLE auth_signing_keys
  ADD COLUMN format_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT auth_signing_keys_format CHECK (format_version IN (1, 2)),
  ADD CONSTRAINT auth_signing_keys_envelope CHECK ((format_version = 1 AND NOT (payload ? 'envelopeV2')) OR
    (format_version = 2 AND jsonb_typeof(payload) = 'object' AND payload ? 'envelopeV2'
      AND jsonb_typeof(payload->'envelopeV2') = 'string' AND payload - 'envelopeV2' = '{}'::jsonb
      AND length(payload->>'envelopeV2') BETWEEN 1 AND 88064));
--> statement-breakpoint
ALTER TABLE audit_hmac_keys
  ADD COLUMN format_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT audit_hmac_keys_format CHECK (format_version IN (1, 2)),
  ADD CONSTRAINT audit_hmac_keys_envelope CHECK ((format_version = 1 AND secret NOT LIKE 'v2:%') OR
    (format_version = 2 AND secret LIKE 'v2:%' AND length(secret) BETWEEN 4 AND 1024)),
  ADD CONSTRAINT audit_hmac_keys_deny_inactive CHECK (kid <> 'allowlist-deny-v1' OR NOT active);
--> statement-breakpoint
ALTER TABLE user_oauth_tokens
  ADD COLUMN format_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT user_oauth_tokens_format CHECK (format_version IN (1, 2));
--> statement-breakpoint
-- A later blanket grant must not expose signing rows. Only system roles bypass RLS.
ALTER TABLE auth_signing_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE auth_signing_keys FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON auth_signing_keys, audit_hmac_keys FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dollhouse_app') THEN
    REVOKE ALL ON auth_signing_keys, audit_hmac_keys FROM dollhouse_app;
  END IF;
END $$;
