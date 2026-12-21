# PostgreSQL secret rollout

Migration 0073 is additive. It identifies old rows as format 1, enforces the
format tags, and restricts signing and audit rows to the system role. Use the
same database for the admin and app URLs. The app role must enforce owner RLS.

## Readiness and rollback after 0073

Pre-fix 2.1.2 and 2.1.3 readers check `information_schema.tables` as
`dollhouse_app`. After 0073 revokes access, both report `auth_signing_keys`
and `audit_hmac_keys` as missing on cold start, even with v1 writes.
Rolling back the image to unpatched 2.1.2 leaves this failure in place.

The fixed reader checks `pg_catalog.pg_class` and `pg_catalog.pg_namespace`
as `dollhouse_app`. Both key tables must exist in `public`, but the app
needs no table or column privileges on them.

Before cutover, cold-start both the candidate and rollback images against a
migrated test database with the revocations intact. Both must use the catalog
check and pass readiness while `dollhouse_app` cannot select from either table.
Keep 0073 applied and writes on v1 until all readers are upgraded.

After both images pass and the fixed reader is deployed and verified on beta,
revoke the temporary `SELECT (active)` grants from #3530 on both key tables
for `dollhouse_app`. Cold-start again to confirm readiness with the grants removed.

## Prepare every replica and recovery image

1. Save a trusted inventory and a restorable backup. Validate legacy OAuth
   ownership separately. Format 1 cannot detect a bundle that was already moved
   to a different owner. Reauthorize suspect accounts before backfill.
2. Inject an independent, randomly generated 32-byte key as canonical padded
   base64 in `DOLLHOUSE_DB_SECRET_KEK`. Set `DOLLHOUSE_DB_SECRET_KEK_ID` to
   its stable ID (1–128 ASCII letters, digits, dots, underscores or hyphens).
   Keep the key outside PostgreSQL. Never reuse console, signing or OAuth keys.
   Preserve the existing OAuth `DOLLHOUSE_MASTER_ENCRYPTION_KEY` and its
   `DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION` (defaults to 1).
3. Apply 0073 before starting new code. Explicitly select
   `DOLLHOUSE_DB_SECRET_WRITE_FORMAT=v1` while any old reader is still running.
   This keeps signing and audit writes in plaintext and OAuth writes in the
   legacy format. Deploy dual readers and matching key rings to all services,
   CLI installations and rollback images. The default write format is v2.
4. After the last legacy reader is gone, select `v2` on all writers and restart.
   Roll back only to a dual reader with all necessary keys. Never drop the
   format columns or replace an unavailable key to recover startup.

## Inventory and backfill

Run from the matching source checkout with dependencies installed. Supply
`DOLLHOUSE_DATABASE_ADMIN_URL` and `DOLLHOUSE_DATABASE_URL` through the
deployment secret manager. Keep key values out of shell arguments and logs.

```sh
npx tsx scripts/migrate-database-secret-formats.ts
npx tsx scripts/migrate-database-secret-formats.ts --apply
```

Inventory reports observed v1/v2 counts without decrypting. Apply validates
or authenticates each locked row, verifies the replacement, and commits one
revision at a time. It also reseals v2 rows using retired wrapping keys.
Conflicts cause a nonzero exit. On failure, check the role and key configuration
and restore any missing key material. Rerun to resume, then repeat inventory
until all v1 counts are zero. A second apply should show verified v2 rows with
zero changes and conflicts.

Cold-start a replica and the CLI. Verify historical audit hashes, deny matches,
existing sessions and token access. Removing v1 reads and tightening the
constraints is a separate, later deployment.

## Rotation

Provision the new keys to every reader before switching writers. Both retained
lists use comma-separated `id=base64` entries including base64 padding.
`DOLLHOUSE_DB_SECRET_KEKS_RETIRED` uses stable string IDs.
`DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED` uses decimal versions from 1 to
2147483647. IDs must be unique within a ring. Promote the new active ID and key
together and move the old pair to the decrypt-only list. Restart all processes
and rerun apply. Retain old keys for as long as any row, replica or backup
depends on them. No signing key, historical HMAC or deny identifier needs to
change during wrapping-key rotation.
