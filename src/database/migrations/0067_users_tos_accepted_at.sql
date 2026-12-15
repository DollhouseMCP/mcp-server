-- Timestamp recording explicit user consent to the Terms of Service and Privacy Policy
-- during self-serve public signup. NULL for accounts created outside self-serve signup.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tos_accepted_at TIMESTAMPTZ;
