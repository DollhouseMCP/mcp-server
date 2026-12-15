-- The short code is a browser selector. Only the digest of the high-entropy
-- device code can claim the encrypted handoff.
CREATE TABLE hook_device_authorizations (
  device_hash text PRIMARY KEY CHECK (device_hash ~ '^[a-f0-9]{64}$'),
  user_code text NOT NULL CHECK (user_code ~ '^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$'),
  platforms jsonb NOT NULL CHECK (jsonb_typeof(platforms) = 'array' AND jsonb_array_length(platforms) BETWEEN 1 AND 7),
  device_label text,
  high_risk_only boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  next_poll_at timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  sealed_handoff text,
  CHECK ((status = 'pending') = (user_id IS NULL)),
  CHECK ((status = 'approved') = (sealed_handoff IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX hook_device_authorizations_code_idx ON hook_device_authorizations (user_code);
--> statement-breakpoint
CREATE INDEX hook_device_authorizations_expiry_idx ON hook_device_authorizations (expires_at);
--> statement-breakpoint
ALTER TABLE hook_device_authorizations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hook_device_authorizations FORCE ROW LEVEL SECURITY;
-- No app-role policy. Only the device protocol's system store may access
-- pending codes and encrypted handoffs. Console handlers return a projection.
