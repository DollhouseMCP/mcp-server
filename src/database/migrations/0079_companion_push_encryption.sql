-- A single nullable object keeps enrollment and rotation atomic on existing devices.
ALTER TABLE "companion_push_devices" ADD COLUMN IF NOT EXISTS "push_encryption_key" jsonb
  CHECK (jsonb_typeof(push_encryption_key) = 'object' AND octet_length(push_encryption_key::text) <= 256);
