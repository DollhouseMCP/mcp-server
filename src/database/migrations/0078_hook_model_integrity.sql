-- Optional, enum-only telemetry. Existing rows, tenant policies and grants are unchanged.
ALTER TABLE hook_decisions ADD COLUMN model_integrity jsonb
  CHECK (jsonb_typeof(model_integrity) = 'object' AND octet_length(model_integrity::text) <= 512);
