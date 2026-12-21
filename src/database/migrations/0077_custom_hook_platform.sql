ALTER TABLE hook_credentials
  DROP CONSTRAINT hook_credentials_host_platform_check,
  ADD CONSTRAINT hook_credentials_host_platform_check CHECK (
    host_platform IN ('claude_code','codex','cursor','vscode','gemini','windsurf','antigravity','custom')
  );
--> statement-breakpoint
ALTER TABLE hook_device_authorizations
  DROP CONSTRAINT hook_device_authorizations_platforms_check,
  ADD CONSTRAINT hook_device_authorizations_platforms_check CHECK (
    jsonb_typeof(platforms) = 'array' AND jsonb_array_length(platforms) BETWEEN 1 AND 8
    AND platforms <@ '["claude_code","codex","cursor","vscode","gemini","windsurf","antigravity","custom"]'::jsonb
  );
