-- A detached login must not be treated as first sign-in by the legacy
-- username fallback. Explicit re-linking clears the marker.
ALTER TABLE "auth_accounts" ADD COLUMN "unlinked_at" timestamptz;
