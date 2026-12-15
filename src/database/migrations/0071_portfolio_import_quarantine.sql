-- Quarantine is deliberately outside the element and memory tables.
CREATE TABLE portfolio_import_quarantine (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  bytes integer NOT NULL CHECK (bytes > 0 AND bytes <= 2097152),
  rule_ids jsonb NOT NULL CHECK (jsonb_typeof(rule_ids) = 'array'),
  trust text NOT NULL DEFAULT 'untrusted' CHECK (trust = 'untrusted'),
  status text NOT NULL DEFAULT 'user-acknowledged' CHECK (status = 'user-acknowledged'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, digest)
);
--> statement-breakpoint
ALTER TABLE portfolio_import_quarantine ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE portfolio_import_quarantine FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY portfolio_import_quarantine_owner ON portfolio_import_quarantine
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
