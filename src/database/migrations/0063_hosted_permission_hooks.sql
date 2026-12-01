-- Hook credentials are independent of OAuth/MCP and grant evaluation only.
CREATE TABLE "hook_credentials" (
  "id" uuid PRIMARY KEY,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "installation_id" uuid NOT NULL,
  "host_platform" text NOT NULL CHECK (host_platform IN ('claude_code','codex','cursor','vscode','gemini','windsurf','antigravity')),
  "token_hash" text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  "scope" text NOT NULL DEFAULT 'permission:evaluate' CHECK (scope = 'permission:evaluate'),
  "authz_version" integer NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "pinned_session_id" text,
  "binding_mode" text NOT NULL DEFAULT 'host-strictest-union' CHECK (binding_mode IN ('pinned','host-strictest-union','strict-single')),
  "zero_session_policy" text NOT NULL DEFAULT 'unavailable' CHECK (zero_session_policy IN ('unavailable','baseline')),
  "baseline_elements" jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(baseline_elements) = 'array'),
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  "last_used_at" timestamptz,
  UNIQUE (id, user_id),
  CHECK (binding_mode <> 'pinned' OR pinned_session_id IS NOT NULL),
  CHECK (expires_at > created_at)
);
--> statement-breakpoint
CREATE INDEX "hook_credentials_user_idx" ON "hook_credentials" (user_id);
--> statement-breakpoint
ALTER TABLE "hook_credentials" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hook_credentials" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hook_credentials_owner" ON "hook_credentials" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint
-- No raw input, free-form reason or response is persisted by this schema.
CREATE TABLE "hook_decisions" (
  "id" uuid PRIMARY KEY,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "credential_id" uuid NOT NULL,
  "installation_id" uuid NOT NULL,
  "tool_name" text NOT NULL CHECK (char_length(tool_name) BETWEEN 1 AND 200),
  "input_hash" text NOT NULL,
  "decision" text NOT NULL CHECK (decision IN ('allow','deny','ask','outage')),
  "reason_code" text NOT NULL CHECK (reason_code IN ('policy','session_unavailable','approval_required','rate_limited','evaluation_unavailable')),
  "session_ids" jsonb NOT NULL DEFAULT '[]',
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  FOREIGN KEY (credential_id, user_id) REFERENCES hook_credentials (id, user_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "hook_decisions_user_created_idx" ON "hook_decisions" (user_id, created_at);
--> statement-breakpoint
ALTER TABLE "hook_decisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hook_decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hook_decisions_read" ON "hook_decisions" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hook_decisions_insert" ON "hook_decisions" FOR INSERT
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint
CREATE TABLE "hook_approval_consumptions" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "approval_id" text NOT NULL,
  "credential_id" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, approval_id),
  FOREIGN KEY (credential_id, user_id) REFERENCES hook_credentials (id, user_id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "hook_approval_consumptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hook_approval_consumptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hook_approval_consumptions_owner" ON "hook_approval_consumptions" FOR ALL
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
