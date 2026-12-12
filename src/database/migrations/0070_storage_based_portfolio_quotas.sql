-- A null element limit leaves the storage-byte limit as the portfolio quota.
-- Existing snapshots are reconciled on read when their catalog digest changes.
ALTER TABLE entitlements ALTER COLUMN max_elements DROP NOT NULL;
